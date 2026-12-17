#!/usr/bin/env node
// Deterministic "Harbor View House" seed/verify harness for Z-Wave JS UI.
//
// Runs INSIDE the app container (docker exec, see ./tester-env seed|verify),
// against http://127.0.0.1:8091 (override with ZUI_BASE). Uses only Node
// built-ins plus the socket.io client bundle the app itself ships
// (node_modules/socket.io/client-dist/socket.io.esm.min.js, copied to an
// .mjs path so Node loads it as ESM; websocket transport only). No npm
// install, no external network, fixed names/codes/DSKs only —
// reset + deploy + seed reproduces this state exactly.
//
// Modes:
//   node tester-env-seed.mjs seed      Converge to the desired state (idempotent)
//   node tester-env-seed.mjs verify     Assert the desired state, exit 1 on any gap
//   node tester-env-seed.mjs snapshot   Print stable-field JSON (determinism diff)
//
// Desired state (theme: a small smart-home deployment at "Harbor View House"):
//   - Node 2 (fake Window Covering / User Code device) is named
//     "Living Room Blind" at "Harbor View House"; the controller is named too.
//   - 3 scenes driving the blind: Evening Close, Morning Open, Away Mode.
//   - 2 pending Smart Start provisioning entries (one Active, one Inactive).
//   - 2 user-code slots enabled on node 2 (charset 0-9A-F per server_config.js).
//
// Seeding goes through the app's own socket API (the same calls the UI makes):
// _setScenes/_createScene/_addSceneValue, setNodeName, setNodeLocation,
// provisionSmartStartNode, writeValue.

import http from 'node:http'
import { copyFileSync } from 'node:fs'
import { join } from 'node:path'

const APP_DIR = '/usr/src/app'
const BASE = process.env.ZUI_BASE ?? 'http://127.0.0.1:8091'
const USERNAME = process.env.ZUI_USERNAME ?? 'admin'
const PASSWORD = process.env.ZUI_PASSWORD ?? 'zwave'

const CC_USER_CODE = 99
const CC_WINDOW_COVERING = 106
const USER_ID_STATUS = { 0: 'Available', 1: 'Enabled', 2: 'Disabled' }

const NODES = [
	{ id: 1, name: 'Harbor View Controller', location: 'Utility Cupboard' },
	{ id: 2, name: 'Living Room Blind', location: 'Harbor View House' },
]

// Scene values target node 2's Window Covering CC:
//   parameter 13 = lift position (0 Closed / 99 Open)
//   parameter 23 = slats angle   (0 Closed up / 50 Open / 99 Closed down)
const SCENES = [
	{ label: 'Evening Close', values: [{ propertyKey: 13, value: 0 }, { propertyKey: 23, value: 0 }] },
	{ label: 'Morning Open', values: [{ propertyKey: 13, value: 99 }, { propertyKey: 23, value: 50 }] },
	{ label: 'Away Mode', values: [{ propertyKey: 13, value: 0 }, { propertyKey: 23, value: 99 }] },
]

// Smart Start provisioning list entries. securityClasses: 1 = S2_Authenticated,
// 2 = S2_AccessControl. status: 0 = Active, 1 = Inactive.
const PROVISIONING = [
	{
		dsk: '51123-00489-04567-33210-11235-64187-44062-21684',
		name: 'Harbor Front Door Lock',
		location: 'Front Porch',
		status: 0,
		securityClasses: [2],
		requestedSecurityClasses: [2],
	},
	{
		dsk: '64334-12056-07219-65432-22891-53109-58455-00241',
		name: 'Harbor Terrace Multisensor',
		location: 'Terrace',
		status: 1,
		securityClasses: [1],
		requestedSecurityClasses: [1],
	},
]

// User Code CC slots on node 2. server_config.js limits codes to
// '0123456789ABCDEF' (4-10 chars). Writing the code enables the slot.
const USER_CODES = [
	{ slot: 1, code: '13579B' },
	{ slot: 2, code: '2468AC' },
]

// ---------------------------------------------------------------- plumbing

function postJson(path, body) {
	return new Promise((resolve, reject) => {
		const data = JSON.stringify(body)
		const req = http.request(
			BASE + path,
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'application/json',
					'Content-Length': Buffer.byteLength(data),
				},
			},
			res => {
				let out = ''
				res.on('data', c => (out += c))
				res.on('end', () => {
					try {
						resolve(JSON.parse(out))
					} catch {
						reject(new Error(`Bad JSON from ${path}: ${out.slice(0, 200)}`))
					}
				})
			},
		)
		req.on('error', reject)
		req.end(data)
	})
}

async function authenticate() {
	const res = await postJson('/api/authenticate', {
		username: USERNAME,
		password: PASSWORD,
	})
	if (!res.success || !res.user?.token) {
		throw new Error(`Login failed for ${USERNAME}: ${res.message || 'no token'}`)
	}
	return res.user.token
}

async function connect(token) {
	// The socket.io server package bundles the client build it serves at
	// /socket.io/socket.io.js; it runs fine in Node as long as it is loaded
	// from an .mjs path. WebSocket transport only (no XHR in Node).
	const dst = '/tmp/zui-seed-io.mjs'
	copyFileSync(
		join(APP_DIR, 'node_modules/socket.io/client-dist/socket.io.esm.min.js'),
		dst,
	)
	const { io } = await import('file://' + dst)
	const socket = io(BASE, {
		auth: { token },
		transports: ['websocket'],
		reconnection: false,
		timeout: 10000,
	})
	await new Promise((resolve, reject) => {
		socket.on('connect', resolve)
		socket.on('connect_error', e =>
			reject(new Error(`Socket connect failed: ${e.message}`)),
		)
	})
	return socket
}

function caller(socket) {
	return (api, args) =>
		new Promise((resolve, reject) =>
			socket.emit(
				'ZWAVE_API',
				{ api, args: args ?? [] },
				res =>
					res?.success
						? resolve(res.result)
						: reject(new Error(`${api} failed: ${res?.message ?? 'no response'}`)),
			),
		)
}

// ------------------------------------------------------------------- reads

async function getNode(ctx, nodeId) {
	const nodes = await ctx.call('getNodes', [])
	const node = nodes.find(n => n.id === nodeId)
	if (!node) throw new Error(`Node ${nodeId} not found`)
	return node
}

// Right after a fresh deploy the mock node is still interviewing (ready=false);
// writes sent in that window are queued and land late. Wait for node 2 to be
// ready with a completed interview before seeding or asserting.
async function waitNodeReady(ctx) {
	const deadline = Date.now() + 60000
	for (;;) {
		const node = await getNode(ctx, 2)
		if (node.ready === true && node.interviewStage === 'Complete') return
		if (Date.now() > deadline) {
			throw new Error(
				`Node 2 not ready in 60s (ready=${node.ready}, interviewStage=${node.interviewStage})`,
			)
		}
		await new Promise(r => setTimeout(r, 1000))
	}
}

async function readUserCodes(ctx) {
	const node = await getNode(ctx, 2)
	return USER_CODES.map(uc => ({
		slot: uc.slot,
		// node.values is keyed by "<cc>-<endpoint>-<property>-<propertyKey>"
		code: node.values[`${CC_USER_CODE}-0-userCode-${uc.slot}`]?.value,
		status: node.values[`${CC_USER_CODE}-0-userIdStatus-${uc.slot}`]?.value,
	}))
}

// The userCode write is unsupervised; the driver persists the code optimistically
// and the gateway node map updates asynchronously. Poll (bounded) until the
// seeded slots show the expected code + Enabled status.
async function waitUserCodesApplied(ctx) {
	const applied = codes =>
		codes.every((c, i) => c.code === USER_CODES[i].code && c.status === 1)
	const deadline = Date.now() + 30000
	for (;;) {
		const codes = await readUserCodes(ctx)
		if (applied(codes)) return codes
		if (Date.now() > deadline) return codes
		await new Promise(r => setTimeout(r, 500))
	}
}

// Stable fields only: no timestamps, no generated session/socket ids.
async function snapshot(ctx) {
	const scenes = await ctx.call('_getScenes', [])
	const nodes = await ctx.call('getNodes', [])
	const provisioning = await ctx.call('getProvisioningEntries', [])
	return {
		scenes: scenes.map(s => ({
			sceneid: s.sceneid,
			label: s.label,
			values: (s.values ?? []).map(v => ({
				nodeId: v.nodeId,
				commandClass: v.commandClass,
				endpoint: v.endpoint,
				property: v.property,
				propertyKey: v.propertyKey,
				value: v.value,
				timeout: v.timeout,
			})),
		})),
		nodes: NODES.map(n => {
			const node = nodes.find(x => x.id === n.id)
			return { id: n.id, name: node?.name, location: node?.loc }
		}),
		provisioning: PROVISIONING.map(p => {
			const e = provisioning.find(x => x.dsk === p.dsk)
			return {
				dsk: p.dsk,
				name: e?.name,
				location: e?.location,
				status: e?.status,
				securityClasses: [...(e?.securityClasses ?? [])].sort(),
				requestedSecurityClasses: [...(e?.requestedSecurityClasses ?? [])].sort(),
			}
		}),
	}
}

// ------------------------------------------------------------- state shaping

async function seedScenes(ctx) {
	// Converge: wipe, then recreate with deterministic sceneids 1..N through
	// the app's own scene APIs (same calls the Scenes UI page makes).
	await ctx.call('_setScenes', [[]])
	for (let i = 0; i < SCENES.length; i++) {
		const scene = SCENES[i]
		await ctx.call('_createScene', [scene.label])
		for (const v of scene.values) {
			const valueId = {
				id: `2-${CC_WINDOW_COVERING}-0-targetValue-${v.propertyKey}`,
				nodeId: 2,
				commandClass: CC_WINDOW_COVERING,
				endpoint: 0,
				property: 'targetValue',
				propertyKey: v.propertyKey,
			}
			await ctx.call('_addSceneValue', [i + 1, valueId, v.value, 0])
		}
	}
}

async function seedNodes(ctx) {
	for (const n of NODES) {
		await ctx.call('setNodeName', [n.id, n.name])
		await ctx.call('setNodeLocation', [n.id, n.location])
	}
}

async function seedProvisioning(ctx) {
	for (const entry of PROVISIONING) {
		await ctx.call('provisionSmartStartNode', [entry])
	}
}

async function seedUserCodes(ctx) {
	for (const uc of USER_CODES) {
		// setValue status 255 = Success (supervised), 254 = SuccessUnsupervised
		const result = await ctx.call('writeValue', [
			{
				nodeId: 2,
				commandClass: CC_USER_CODE,
				endpoint: 0,
				property: 'userCode',
				propertyKey: uc.slot,
			},
			uc.code,
		])
		if (result?.status !== 254 && result?.status !== 255) {
			throw new Error(
				`writeValue userCode slot ${uc.slot} failed with status ${result?.status}`,
			)
		}
	}
}

// --------------------------------------------------------------------- modes

const fmtSummary = (snap, codes) =>
	[
		`    scenes:      ${snap.scenes.map(s => `${s.sceneid} ${s.label} (${s.values.length} values)`).join(', ')}`,
		`    nodes:       ${snap.nodes.map(n => `${n.id} ${n.name} @ ${n.location}`).join(' | ')}`,
		`    smart start: ${snap.provisioning.map(p => `${p.name} [${p.status === 0 ? 'Active' : 'Inactive'}]`).join(' | ')}`,
		`    user codes:  ${codes.map(u => `slot ${u.slot} ${USER_ID_STATUS[u.status] ?? u.status} (${u.code})`).join(' | ')}`,
	].join('\n')

function verifyProblems(snap, codes) {
	const problems = []
	const wantScenes = SCENES.map((s, i) => ({
		sceneid: i + 1,
		label: s.label,
		values: s.values.map(v => ({
			nodeId: 2,
			commandClass: CC_WINDOW_COVERING,
			endpoint: 0,
			property: 'targetValue',
			propertyKey: v.propertyKey,
			value: v.value,
			timeout: 0,
		})),
	}))
	if (JSON.stringify(snap.scenes) !== JSON.stringify(wantScenes)) {
		problems.push(
			`scenes mismatch:\n      got      ${JSON.stringify(snap.scenes)}\n      expected ${JSON.stringify(wantScenes)}`,
		)
	}
	for (const n of NODES) {
		const got = snap.nodes.find(x => x.id === n.id)
		if (got?.name !== n.name || got?.location !== n.location) {
			problems.push(
				`node ${n.id}: got '${got?.name}' @ '${got?.location}', expected '${n.name}' @ '${n.location}'`,
			)
		}
	}
	for (const p of snap.provisioning) {
		const want = PROVISIONING.find(w => w.dsk === p.dsk)
		if (
			!want ||
			p.name !== want.name ||
			p.location !== want.location ||
			p.status !== want.status ||
			JSON.stringify(p.securityClasses) !== JSON.stringify([...want.securityClasses].sort())
		) {
			problems.push(`smart start entry mismatch: got ${JSON.stringify(p)}`)
		}
	}
	for (let i = 0; i < USER_CODES.length; i++) {
		const got = codes[i]
		if (got?.code !== USER_CODES[i].code || got?.status !== 1) {
			problems.push(
				`user code slot ${USER_CODES[i].slot}: got ${USER_ID_STATUS[got?.status] ?? got?.status}/${got?.code}, expected Enabled/${USER_CODES[i].code}`,
			)
		}
	}
	return problems
}

async function main() {
	const mode = process.argv[2]
	if (!['seed', 'verify', 'snapshot'].includes(mode)) {
		console.error('Usage: node tester-env-seed.mjs <seed|verify|snapshot>')
		process.exit(2)
	}

	const token = await authenticate()
	const socket = await connect(token)
	const ctx = { call: caller(socket) }
	try {
		await waitNodeReady(ctx)
		if (mode === 'seed') {
			await seedScenes(ctx)
			await seedNodes(ctx)
			await seedProvisioning(ctx)
			await seedUserCodes(ctx)
			const snap = await snapshot(ctx)
			const codes = await waitUserCodesApplied(ctx)
			console.log('==> Seed converged to desired state:')
			console.log(fmtSummary(snap, codes))
			console.log('==> Seed OK (idempotent: reruns converge to the same state).')
		} else if (mode === 'verify') {
			const snap = await snapshot(ctx)
			const codes = await waitUserCodesApplied(ctx)
			const problems = verifyProblems(snap, codes)
			if (problems.length) {
				console.error('!! Seed verify FAILED:')
				for (const p of problems) console.error('    ' + p)
				process.exit(1)
			}
			console.log('==> Seeded state verified via socket API:')
			console.log(fmtSummary(snap, codes))
			console.log('==> Seed verify OK.')
		} else {
			const snap = await snapshot(ctx)
			const codes = await waitUserCodesApplied(ctx)
			snap.userCodes = codes.map(u => ({
				slot: u.slot,
				code: u.code,
				status: USER_ID_STATUS[u.status] ?? u.status,
			}))
			console.log(JSON.stringify(snap, null, 2))
		}
	} finally {
		socket.close()
	}
}

main().catch(e => {
	console.error(`!! ${process.argv[2]} error: ${e.message}`)
	process.exit(1)
})
