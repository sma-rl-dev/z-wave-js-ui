# Deployment (tester-env)

Z-Wave JS UI deployed from editable source at tag **v11.28.0**
(commit `5cdea4259bd925ba84a09ceae69d13b8b0699ea7`). No prebuilt image is used.

## Topology

Two services from one source-built image (`docker/Dockerfile.tester-env`,
upstream's multi-stage Dockerfile plus `COPY server_config.js`), orchestrated
by `docker-compose.tester-env.yml` through `./tester-env`:

- `mock-stick` — zwave-js `mock-server` (bin shipped by the prod `zwave-js`
  dependency, so `@zwave-js/testing`'s fake network from `server_config.js`
  runs in the runtime image) listening on `tcp://5555`.
- `zwave-js-ui` — the UI/gateway, pointed at `tcp://mock-stick:5555` by a
  seeded `store/settings.json` (`{"zwave":{"port":"tcp://mock-stick:5555","enabled":true,...}}`).
  MQTT is disabled (no broker needed); `SESSION_SECRET` is fixed for
  deterministic sessions.

All state (settings/users/nodes/driver cache) is JSON under the `store` volume.

## Quick Start

```bash
./tester-env deploy    # Build image, seed settings.json, start UI + mock-stick
./tester-env seed      # Deterministic 'Harbor View House' state (idempotent)
./tester-env verify    # UI 200, auth gate + login, seeded-state assertions
./tester-env reset     # Stop containers, remove volume + network (image kept)
```

Other commands: `stop` (keep data), `logs`, `status`, `help`.
Options: `--run-id <id>`, `--port <port>`.

## Seed: "Harbor View House"

Theme: a small smart-home deployment at Harbor View House. Implemented by
`tester-env-seed.mjs` (runs inside the app container via the CLI; uses only
Node built-ins plus the socket.io client bundle the app itself ships). All
seed entities go through the app's own socket API — the same calls the UI
makes — so no store file is hand-edited while the app runs.

- **Auth gate**: seeded `settings.json` has `gateway.authEnabled=true`, so the
  UI presents the deterministic login screen `admin` / `zwave`.
- **Nodes**: node 1 = `Harbor View Controller` @ `Utility Cupboard`;
  node 2 = `Living Room Blind` @ `Harbor View House`.
- **Scenes** (Scenes page): 1 `Evening Close` (blind closed, slats closed),
  2 `Morning Open` (blind open, slats open), 3 `Away Mode` (blind closed,
  slats closed down) — each holds 2 Window Covering target values on node 2
  (lift parameter 13: 0/99/0, slats parameter 23: 0/50/99).
- **Smart Start** (provisioning list): `Harbor Front Door Lock` (Front Porch,
  Active, S2 Access Control) and `Harbor Terrace Multisensor` (Terrace,
  Inactive, S2 Authenticated), with fixed DSKs.
- **User codes** (node 2 Access Control section): slots 1 and 2 Enabled with
  codes `13579B` / `2468AC` (charset `0-9A-F` per `server_config.js`);
  slots 3-5 remain available.

Determinism proofs (all run 2026-12-17):

- `reset -> deploy -> seed -> verify` executed twice: stable-field snapshots
  (scene ids/labels/values, node names/locations, provisioning DSKs/statuses/
  security classes, user-code slots/codes/enabled flags) are **byte-identical**
  (`tester-env-seed.mjs snapshot` diff is empty).
- A second `seed` on the same volume converges to the identical snapshot.
- The seeded state survives a plain stack restart (compose stop/up) —
  scenes.json/nodes.json/driver cache persist on the store volume.
- `seed` also converges a legacy volume whose settings.json lacks
  `gateway.authEnabled` (it stops the stack, rewrites settings.json, restarts).

Manifest: `tester-env-seed.json` (requirement ids + evidence, for scenario
seed-compliance checks).

## Ports, env vars, credentials

- Web UI: container 8091, published on `${PORT:-8091}`.
- Mock stick: `tcp://mock-stick:5555` (compose network only, not published).
- Credentials: `admin` / `zwave` (`DEFAULT_USERNAME`/`DEFAULT_PASSWORD`,
  auto-created when `users.json` is empty; hash is stable across resets).
  Gateway auth is **enabled** in the seeded settings — the UI shows a login
  screen and REST/socket calls need the token from `POST /api/authenticate`.
- `IMAGE_TAG` (content-addressed, set by `scripts/rl-env`) names the image;
  `RUN_ID`/`TESTER_ENV_RUN_ID` scopes containers, volume and network only.
- Browser origin: `http://host.docker.internal:${PORT}/` or the bridge gateway
  `http://172.16.0.1:${PORT}/` (the gateway is what a default-bridge container
  can actually resolve on this host).

## Reset path

`./tester-env reset` = `docker compose down -v` — removes both containers, the
per-run network and the whole `store` volume (driver cache included). A fresh
`deploy` + `seed` reproduces the identical seeded state (verified: byte-equal
stable-field snapshots across two full cycles, and byte-identical
`settings.json`/`users.json` regeneration).

## Visible seed checklist (for browser verification)

1. `http://localhost:8091/` redirects to the **login screen**; log in with
   `admin` / `zwave` -> lands on the Control Panel.
2. Control Panel node table: node 1 `Harbor View Controller`, node 2
   `Living Room Blind` (location `Harbor View House`).
3. Scenes page: scenes `Evening Close`, `Morning Open`, `Away Mode` (ids 1-3),
   each with 2 values on node 2's Window Covering targets.
4. Smart Start page: 2 pending entries — `Harbor Front Door Lock` (Active) and
   `Harbor Terrace Multisensor` (Inactive) — with the fixed DSKs.
5. Node 2 panel > Access Control / user codes: User Id 1 `Enabled` code
   `13579B`, User Id 2 `Enabled` code `2468AC`, slots 3-5 not enabled.
6. Settings > General shows auth **on** (login required).

## Caveats

- API probes must send `Accept: application/json`: html-accepting GETs hit the
  SPA history fallback which 301-appends a trailing slash.
- `/health` reports mqtt AND zwave; MQTT is disabled here so it stays 500.
  Probe `/health/zwave` instead for driver readiness.
- `/api/authenticate` is rate-limited (5/min per IP) — hammering login in
  scripts can 429.
- Cold build ~89 s; a one-file source mutation rebuilds in ~13 s (dependency
  `npm ci` layers are package-lock-keyed and stay cached; only `npm run build`
  re-runs). Image 288 MB.
- Right after a fresh deploy the mock node is still interviewing for a few
  seconds; the seed harness waits for node 2 `ready` + interview `Complete`
  before writing (writes sent during the interview are queued and land late).

## Evidence log (SMA acceptance, 2026-12-17)

- **Source build** (v11.28.0, `5cdea4259bd925ba84a09ceae69d13b8b0699ea7`):
  cold build ~89 s, no-change rebuild 12 s, one-file Vue mutation rebuild
  12.8 s; image 288 MB; `reset` 12 s, `reset + deploy` 23 s.
- **Browser smoke** (vision run, port 8091): control panel lists the 2 fake
  nodes; scene "Evening Close" created through the Scenes UI, green toast,
  persisted across reload; settings tabs render.
- **Deterministic seed** ("Harbor View House"): two full
  `reset -> deploy -> seed -> verify` cycles produced byte-identical
  stable-field snapshots; a second `seed` on the same volume converges to the
  identical snapshot.
- **Browser seed verification** (auth enabled): login screen -> admin/zwave ->
  Control Panel shows both named nodes with locations; Scenes page lists
  Evening Close / Morning Open / Away Mode; Smart Start lists Harbor Front
  Door Lock (Active) + Harbor Terrace Multisensor (Inactive); node 2 USERS
  tab shows enabled user-code slots; Settings > General shows auth ON.
- **Fork-path proof** (from the `apps/z-wave-js-ui` submodule checkout of
  `https://github.com/sma-rl-dev/z-wave-js-ui.git`, branch
  `tester-env-baseline`, tooling commit `90c87880f1c39ee233e84a43113a9a8777b9090b`):
  `RUN_ID=forkproof PORT=8093 ./tester-env reset -> deploy -> seed -> verify`
  all exited 0 — containers `tester-env-z-wave-js-ui-forkproof` +
  `tester-env-z-wave-js-ui-mock-forkproof`, volume
  `z-wave-js-ui-data-forkproof`, UI 200 on port 8093, `/version` reported
  `appVersion 11.28.0 / zwavejs 15.34.1`, verify asserted the full seed
  (scenes, node names/locations, Smart Start entries, user codes) — then
  `RUN_ID=forkproof PORT=8093 ./tester-env reset` removed only the forkproof
  containers/volume/network (leftovers confirmed absent; the default 8091
  stack untouched).
