# RustDevice Agent Bridge

`rustdevice-agent-bridge` (renamed from `rustdevice-dsh-bridge` in 0.5.3) is a dependency-free Node
project that lets a controller open the **DeepSeek Harness web UI** and a minimal **Codex** task page
of another device through the RustDevice 2120 hub. It is the agent leg of the delegated-control
architecture requested for RustDevice. Current version: **0.4.0** (ships with RustDevice 0.5.0-beta);
the multi-agent/Codex work targets 0.5.3 and keeps the 0.4.x CLI and relay wire format compatible.

- `rustdevice-server` builds the `rustdevice-agent-server` binary, which listens on port **2120** and acts as the device hub;
- this bridge runs next to the target device's local DSH, registers as `role=dsh` (role name unchanged
  for wire compatibility), and carries the web UI over the hub connection;
- from 0.5.3 it also serves a bridge-owned **Codex** agent under the same relay prefix:
  `/dsh/<device-id>/codex/` is a small offline HTML page plus `api/run`, `api/stop`, `api/status` and
  a direct-listener `api/stream` SSE endpoint. Every other path under `/dsh/<device-id>/` remains the
  legacy DSH UI, so old 0.5.2 clients are unaffected;
- it advertises the agents it hosts in the hub `register` message (`agents: [...]`), and the hub
  exposes that list on `GET /api/dsh` / `GET /api/agents` for the multi-agent picker;
- optionally, it also serves a token-protected **direct listener** on the LAN/Tailscale
  (`--direct-listen`, default `0.0.0.0:2121`) and advertises it to the hub, which publishes the
  candidate URLs and token through `GET /api/dsh`;
- from 0.4.3, an optional **managed agent host** (`src/agent-host.mjs`) can supervise a local
  `dsh web` and this bridge, so controllers no longer need a manually copied `--dsh-url`/token
  (managed same-profile DSH, token passed only over stdin, status reported to `/api/dsh`);
- the RustDevice client (or any authenticated browser) opens
  `http://<hub>:2120/dsh/<device-id>/` to see the remote DSH UI, `.../codex/` for Codex, or talks
  to the direct listener when the controller can reach the host directly.

`rustdevice-agent-bridge/` is its own git repository with a `.gitignore` for Node/runtime output; release files, if any, are collected in the workspace-level `dist/`.

It is intentionally a new project/folder rather than a DSH plugin: DSH's host plugin API does not
export the per-process launch-token/auth object, while a bridge that owns the DSH process (or is given
its launch URL) can obtain the browser cookie itself without modifying the DSH profile.

## How it works

1. The bridge obtains a DSH browser cookie: either from `--dsh-url`/`--dsh-token` (the
   `?token=...` URL printed by `dsh web`) or by starting a dedicated
   `dsh web --no-open --host 127.0.0.1 --port 0` with `--spawn-dsh` and reading its startup line.
2. It connects outbound to `<hub>/ws/agent?device_id=<id>&role=dsh&token=<hub-token>`.
3. The hub exposes `/dsh/<device-id>/...` and forwards HTTP requests and the `/api/remote.mux`
   WebSocket over that agent connection. The bridge injects its private DSH cookie and the local
   DSH origin/referer, so DSH's browser-trust fence accepts the requests.
4. Browser authentication is handled by the hub: the first request includes `?token=<hub-token>`,
   which the hub exchanges for an HttpOnly `rustdevice_dsh` relay cookie scoped to `/dsh`, then
   redirects to the clean `/dsh/<id>/` URL. Browser cookies and the DSH launch token are never
   forwarded to each other.
5. If the direct listener is enabled, the bridge sends
   `{"type":"register","direct":{"hosts":["..."],"port":2121,"token":"..."},"agents":[...]}` immediately
   after every hub WebSocket open (including reconnects); when the direct listener is disabled or
   could not bind, it sends `"direct":null` instead so the hub clears any stale advertisement. The
   `agents` array is described in [Multi-agent routing and `agents`](#multi-agent-routing-and-agents);
   it is recomputed on every connection from the live DSH host state and the Codex probe. The hub
   stores `direct` only on the device's `role=dsh` entry and returns it from `GET /api/dsh` as
   `direct: {urls: ["http://host:port", ...], token}` (Bearer-protected; IPv6 hosts are bracketed in
   URLs). `/api/devices` and `/health` never include the direct data or token.
6. Requests to the direct listener mirror the hub relay (`/dsh/<id>/...` and
   `/dsh/<id>/api/remote.mux`). The direct token may be supplied as `?token=...` on a GET/HEAD
   navigation: the listener sets an HttpOnly `rustdevice_dsh_direct` cookie scoped to
   `/dsh/<id>/`, strips `token` from the URL/query, and redirects (302) to the clean path. Without a
   valid token, cookie or Bearer credential the listener answers 401. The bridge still injects the
   private DSH cookie and origin, so the direct path never exposes DSH's own credential either.

The DSH UI is served under a trailing-slash path (`/dsh/<id>/`). DSH's index uses `<base href="./">`
and relative API/WebSocket URLs, which the hub relays by stripping the `/dsh/<id>` prefix. The hub
does not rewrite HTML or JavaScript.

## Multi-agent routing and `agents`

The relay prefix is still `/dsh/<device-id>/` and the hub role is still `role=dsh`, so old 0.5.2
clients and old bridges keep working. Routing inside the bridge (hub relay and direct listener alike):

| Path under `/dsh/<device-id>/` | Handled by |
| --- | --- |
| `/` (and every path not listed below) | local DeepSeek Harness UI (legacy proxy, unchanged) |
| `/codex` | 302 to `/codex/` (query preserved except the direct/hub token) |
| `/codex/` | bridge-owned Codex page (inline HTML/CSS/JS, Chinese UI, no external assets) |
| `/codex/api/run` | `POST` JSON `{prompt}` or form `prompt=...`: start one `codex exec` job (202) |
| `/codex/api/stop` | `POST`: request stop of the running job (`SIGTERM`, then `SIGKILL` after 3s) |
| `/codex/api/status` | `GET` (`?offset=N`): job state, exit code, error, incremental chunks after byte `N` |
| `/codex/api/stream` | `GET` (`?offset=N`): SSE chunks + `done` (direct listener only; 501 via hub) |
| `/codex/api/status` polling through the hub | works (hub relay is one request/response, 30s timeout) |

The Codex namespace never reaches DSH. Other paths (including `/api/*`, `/assets/*`, `/api/remote.mux`)
are proxied exactly as before, on the hub relay and on the direct listener.

**`register.agents`**: on every hub connection the bridge sends `agents` next to the unchanged
`direct` field:

```json
[
  {"id":"dsh","name":"DeepSeek Harness","kind":"dsh","state":"managed","path":""},
  {"id":"codex","name":"Codex","kind":"codex","state":"available","path":"codex/"}
]
```

- `dsh.state`: `managed` (managed DSH, or `starting`), `external` (`external_detected` / external
  attach), `offline` (`dsh_missing`/`error`). Derived from `--agent-status-file`, or from
  `--spawn-dsh`/manual mode when no state file exists.
- `codex.state`: `available` when `codex --version` succeeds, else `unavailable`. Codex stays in the
  list when the binary is missing (page still renders and says unavailable; `/api/run` → 503) and is
  **only** removed by `--agents dsh` / `--no-codex`.
- Contract limits: at most 8 agents, unique ids, `id`/`kind`/`state` match `[a-z0-9_-]{1,16}`, name
  1..32 chars without control chars or `/`/`\`, path `""` or `[a-z0-9_-]{1,24}/`. The bridge validates
  its own list before sending; invalid lists are omitted as a whole.
- `--agents-json` is the agent-host → bridge handoff (catalog ids/order + initial states). The bridge
  recomputes DSH state live from the state file and Codex state from its own probe; catalog ids decide
  which agents are advertised. Standalone `bridge.mjs` without `--agents-json` advertises DSH + Codex
  (unless `--no-codex`).
- Hub side (`/api/dsh` and `GET /api/agents`) is implemented in `rustdevice-server`; see
  [`rustdevice-server/docs/agent-server.md`](../rustdevice-server/docs/agent-server.md).

### Codex backend (minimal, real `codex exec`)

- Command: `codex exec --skip-git-repo-check -C <codex-cwd> --color never -`; the prompt is written to
  stdin (never argv), the child inherits the sanitized environment, and the default Codex safety
  policy is used — **no** `--dangerously-bypass-approvals-and-sandbox`.
- `--codex-cwd` defaults to `/home/qunikin` (falls back to `$HOME` only when that default path is
  absent; an explicit non-directory value is a startup error). `--codex-bin` defaults to `codex`.
- Single job at a time: a second `POST /api/run` while one is running returns `409 {"error":"busy"}`
  (the page shows a notice); no queue. Retain the last job after it ends until the next run.
- Timeout `--codex-timeout` seconds (default 180, 1..600): timeout sends `SIGTERM`, then `SIGKILL`
  after 3s, and marks the job `timeout`. `POST /api/stop` marks it `stopped`.
- Output: stdout and stderr are captured as ordered chunks (stdout = normal output, stderr = progress
  and errors), capped at 1 MiB with `truncated: true`; the page renders both verbatim and always
  shows the exit code/error. A non-zero exit (e.g. real Codex not logged in: `Error: Not logged in.
  Run 'codex login' or set CODEX_API_KEY.`, exit 1) is shown as `失败` with its stderr and exit code —
  errors are not hidden.
- Streaming: on the direct listener the page consumes `GET api/stream?offset=N` (SSE: `chunk`,
  `done`, heartbeat); through the hub it polls `GET api/status?offset=N` every ~400ms because the hub
  relay is a single request/response with a 30s timeout (it cannot stream). `POST /api/run` returns
  immediately in both cases, so a long Codex run never hits the 30s hub relay timeout.
- Availability: bridge probes `codex --version` before connecting to the hub (so the first `register`
  has the right state) and re-probes every 10s; missing/unexecutable Codex ⇒ page 200 with an
  unavailable banner, `/api/run` 503 `codex_unavailable`; `--no-codex`/`--agents dsh` ⇒ `/codex/...`
  answers 404 `codex_disabled` and Codex is absent from `agents`.
- **Real Codex needs a login** (`codex login`, `CODEX_API_KEY`, or an existing authenticated
  `CODEX_HOME`). On a host where Codex is installed but not logged in, the agent stays listed as
  `available` (the binary exists); runs fail visibly with Codex's stderr and exit code.

```bash
# Codex through the hub (cookie from the /dsh/<id>/ relay, or Bearer)
curl -s -X POST 'http://127.0.0.1:2120/dsh/<device-id>/codex/api/run' \
  -H 'content-type: application/json' -d '{"prompt":"只回复数字：1+1 等于几？"}'
curl -s 'http://127.0.0.1:2120/dsh/<device-id>/codex/api/status?offset=0'
# Codex on the direct listener: http://<host>:2121/dsh/<device-id>/codex/
```

## Source layout

Entry points are unchanged (`node src/bridge.mjs ...`, `node src/agent-host.mjs ...`); internal modules
are grouped by responsibility (no third-party dependencies, pure Node ESM):

- `src/agent-host.mjs` — agent-host CLI entry; `src/agent/`: `args.mjs` (CLI/usage), `config.mjs` +
  `fs.mjs` (config/0600 writes), `log.mjs` (redaction), `probe.mjs` (read-only external-DSH probe),
  `process.mjs` (executable probe, exit wait, bridge path), `supervisor.mjs` (managed DSH/bridge
  lifecycle and state), `once.mjs` (`--once`).
- `src/bridge.mjs` — bridge CLI entry and compatibility exports (`DshAuth`, `DshSpawner`,
  `normalizeUpstreamPath`, `redactDiagnostic`); `src/bridge/`: `args.mjs` (CLI/usage),
  `constants.mjs`, `auth.mjs` (DSH cookie/upstream auth), `spawner.mjs` (legacy `--spawn-dsh`),
  `hub.mjs` (hub relay/reconnect), `agent-status.mjs` (`agent_status` mapping), `secrets.mjs` (stdin
  secrets), `main.mjs` (lifecycle).
- `src/direct.mjs` — direct-listener facade (`directHosts`, `startDirectServer`); `src/direct/`:
  `constants.mjs`, `auth.mjs` (token/cookie/query/listen), `http.mjs` (HTTP proxy), `ws.mjs`
  (WebSocket relay), `server.mjs` (bind/close/health state).
- `src/agents/` — multi-agent support: `catalog.mjs` (agent definitions, `--agents` parsing, DSH
  state mapping, strict `agents` validation and `register` payload), `route.mjs`
  (`/dsh/<id>/codex...` path matching), `codex-probe.mjs` (`codex --version`), `codex-runner.mjs`
  (single-job `codex exec` runner, streamed chunks, stop/timeout), `codex-service.mjs`
  (availability + cwd + runner), `codex-http.mjs` (direct-listener page/API/SSE and buffered hub
  relay adapter), `codex-page.mjs` (inline HTML/CSS/JS page).
- `src/lib/` — shared helpers: `env.mjs` (child env hygiene), `timeout.mjs` (`withTimeout`),
  `upstream-path.mjs` (`normalizeUpstreamPath`/unsafe-path predicate).
- `scripts/relay-smoke.mjs` — relay smoke; `test/` — dependency-free `node --test` module checks
  (`bridge-modules.test.mjs` plus `agents.test.mjs` for catalog/routing/runner/page/API).

## Run

The hub first (built with `cargo build --release --bin rustdevice-agent-server` from `rustdevice-server`; see [`rustdevice-server/docs/agent-server.md`](../rustdevice-server/docs/agent-server.md)), then the bridge on the DSH host:

```bash
# Option A: attach to an existing DSH process using the startup URL it printed
node src/bridge.mjs \
  --hub http://192.168.1.10:2120 --token 'hub-secret' \
  --device-id '100100100' --name 'Studio Mac' \
  --dsh-url 'http://127.0.0.1:3080/?token=...'

# Option B: let the bridge own DSH (it prints and captures the URL itself)
node src/bridge.mjs \
  --hub http://192.168.1.10:2120 --token 'hub-secret' \
  --device-id '100100100' --name 'Studio Mac' --spawn-dsh

# Option C: DSH launch token separately
node src/bridge.mjs --hub http://127.0.0.1:2120 --token 'hub-secret' \
  --device-id 100100100 --dsh-token '<launch-token>'
```

`--device-id` should match the device's RustDesk/RustDevice ID when the RustDevice client needs to
associate the bridge with a bubble. The optional hub token can be omitted only when the hub itself
runs without a token. Put the hub behind TLS/WireGuard or a TLS proxy on untrusted networks.

## Managed agent host (0.4.3+, `src/agent-host.mjs`)

The bridge above still supports the manual `--dsh-url`/`--dsh-token`/`--spawn-dsh` paths. For a
zero-argument setup, run the Node supervisor instead of `bridge.mjs` directly:

```bash
# write a 0600 config template (hubToken empty; then fill it in or pass --hub-token-stdin)
node src/agent-host.mjs --init-config --hub-url http://127.0.0.1:2120 --device-id 169497156 --name 'Ubuntu'

# manage a local `dsh web` + bridge (default: real ~/.dsh, same profile as an existing 3080)
node src/agent-host.mjs --hub-token-stdin < /run/secrets/dsh-agent-hub-token

# inspect state without secrets; or probe an existing external DSH once
node src/agent-host.mjs --status
node src/agent-host.mjs --once --external-port 3080

# generate/refresh the config from the RustDevice client's own server + key options
# (ID/relay server on port 2120; RustDesk server public key as the automatic hub credential)
node src/agent-host.mjs --auto-config
```

- **Modes**: `managed` (default) spawns `dsh web --no-open --host 127.0.0.1 --port 0` and this bridge,
  supervising both; `external` only probes an existing DSH read-only (`GET /` every 2s, 200/302/303/401/403
  = present) and never kills/restarts/attaches to it. The managed path defaults to the real `~/.dsh`
  (same profile/sessions/workspaces as an already running 3080 — see the 0.4.3 concurrency spike);
  `--dsh-home <dir>` (or `DSH_HOME`) is for tests/sandbox copies only and affects only the managed child.
- **Config/state**: config `--config <path>` (default `~/.config/rustdevice/dsh-agent.json`, `0600`,
  `--init-config [--force]`; `--hub-url`, `--device-id`, `--name`, `--dsh-command`, `--dsh-home`,
  `--mode`, `--external-port` override). State `--state-file <path>` (default
  `~/.local/state/rustdevice/dsh-agent-state.json`, `0600`, atomic write) with `state`
  (`starting|managed|external_detected|dsh_missing|error`), `mode`, `pid` (bridge), `dshPid`, `port`,
  `since`, `lastError`, `version` (`0.5.0-agent`; 0.4.3 reported `0.4.3-agent`), `externalDetected`, `externalPort`, `updated_at`.
  `--status` prints that state (no secrets); `--once` does a single external probe.
- **Supervision**: DSH exit/start timeout (60s) restarts after 1s, then 2s; the third consecutive
  failure becomes terminal `state=error` (bridge stopped; process kept for status/probe/SIGTERM;
  restart agent-host after fixing DSH). A stable 30s resets the failure count. DSH stdout is captured
  for the startup URL only and not forwarded; bridge logs are redacted again before printing.
- **Secrets**: the hub token and the DSH launch URL are passed to the bridge only over **stdin**
  (`--hub-token-stdin`, `--dsh-url-stdin`; agent-host writes hub token, then DSH URL as two lines and
  closes the pipe). They never appear in argv, logs, state, `/api/dsh`, or child environments: DSH
  and bridge children get a minimal environment with `RUSTDEVICE_HUB_TOKEN`, `RUSTDEVICE_DSH_URL`
  and other token-bearing variables removed (`childEnv()`; 0.4.3 P1-1 fix). `--hub-token-stdin` on
  agent-host itself is not separately tested yet (the bridge stdin path and the 95-check agent e2e
  cover the handoff).
- **Hub fields**: the bridge reads the agent state (`--agent-status-file`) and host capability state
  (`--capabilities-file`, default `$XDG_STATE_HOME/rustdevice/host-capabilities.json`) and reports
  them over `agent_status`; the hub exposes them on `GET /api/dsh` as `agent` (frozen 7 keys) and
  `host_capabilities` (object or null), while `capabilities: ["dsh"]` remains unchanged. Old hubs
  ignore `agent_status`; old bridges simply omit `agent` and send `host_capabilities: null`.
- **0.5.0 (0.4.0) changes**: `AGENT_VERSION` is `0.5.0-agent`; P2-1: any spawn `error` (not only
  ENOENT/EACCES) now clears/backs off or enters a terminal state; P2-2: SIGINT/SIGTERM handlers are
  registered before managed children start; P2-3: `dsh_missing` is no longer terminal—`dshRetryMs`
  (default 10000 ms; `--dsh-retry-ms 100..60000`) re-checks `executableAvailable` and resumes managed
  startup once the binary appears; P2-6: `package.json` declares bins `rustdevice-agent-bridge`
  (`src/bridge.mjs`) and `rustdevice-agent` (`src/agent-host.mjs`), with `npm run agent`; P2-7:
  legacy `--spawn-dsh` stderr/child diagnostics are redacted like the managed path; `MAX_ERROR_CHARS
  = 512` caps diagnostic strings; P3: `normalizeUpstreamPath`/direct/hub reject leading-`/` paths
  containing `//`, `@`, or `\` with 404 (current DSH does not use Vite-style `/@` assets); hub-side
  `host_capabilities` strict schema-1 + `lastError`/`version` sanitization/whitelist (see
  `rustdevice-server/docs/agent-server.md`).
- **Multi-agent (0.5.3)**: `--agents auto|dsh,codex|dsh` (default `auto`: DSH + Codex; Codex is
  listed even when missing, with state `unavailable`; `dsh`/`--no-codex` removes it),
  `--codex-bin <cmd>` (default `codex`), `--codex-cwd <dir>` (default `/home/qunikin`); config keys
  `agents`, `codexBin`, `codexCwd` (the `--init-config` template includes them). agent-host probes
  Codex once (`codex --version`) and logs availability, then passes the catalog and
  `--agents-json` / `--codex-bin` / `--codex-cwd` (or `--no-codex`) to the bridge; the bridge
  re-probes Codex live and recomputes DSH state from the state file. DSH state mapping stays
  managed/external/offline. The old bin names `rustdevice-dsh-bridge` / `rustdevice-dsh-agent`
  remain as aliases of the renamed `rustdevice-agent-bridge` / `rustdevice-agent` bins.
- **Automatic host configuration (`--auto-config`)**: reads the RustDevice client's own options and
  writes `~/.config/rustdevice/dsh-agent.json` (0600) when it is missing, so a host needs no manual
  hub address or token:
  - hub URL: the RustDevice ID/relay server option (`rustdevice-server-base`, else
    `custom-rendezvous-server`) on port **2120**; the legacy `rustdevice-dsh-hub` is only a fallback
    (21122 is migrated to 2120);
  - hub credential: explicit `rustdevice-dsh-token` when present, otherwise the RustDesk server
    `key` option (the deployment public key, which the hub accepts as an alternate Bearer; no
    secret is hardcoded and nothing is printed);
  - device id: `rustdevice --get-id` when available, else the hostname; display name: hostname (or
    `RUSTDEVICE_AGENT_NAME`);
  - defaults: `mode=managed`, `agents=auto`, `directListen=auto`, plus `autoGenerated: true`.
  Configs created this way are refreshed on each launcher start when the server host/key/device id
  changes (unknown/extra fields are preserved). A config without `autoGenerated: true` is never
  touched, so host-specific manual configuration stays authoritative. The RustDesk server public
  key is shared by every client, so key-based hub auth is a deployment credential like the shared
  hub token; see `rustdevice-server/docs/agent-server.md` for the security tradeoff and
  `--no-key-auth`.
- **Packaged startup**: the DEB stages `src/`, `package.json` and this README under
  `/usr/share/rustdevice/agent-bridge/`, the launcher
  `/usr/share/rustdevice/scripts/rustdevice-agent-host.sh`, and the user unit
  `/usr/lib/systemd/user/rustdevice-agent-host.service`. The launcher locates Node.js >= 22
  (system, nvm, fnm, volta; override with `RUSTDEVICE_NODE`), runs `--auto-config`, then executes
  the agent host from `$HOME`; the unit restarts on failure. Node.js and the `dsh` command are
  runtime prerequisites and are not bundled. Install/enable the user unit (postinst integration)
  with `systemctl --global enable rustdevice-agent-host.service`, then start it in the desktop
  session (`systemctl --user start rustdevice-agent-host.service`).
- **Not provided**: no process takeover of an existing 3080 (use `external` detection or restart
  with managed mode after confirming); no automatic DSH or Node.js installation; the agent bridge
  never installs Sunshine. `package.json` declares `rustdevice-agent-bridge` and `rustdevice-agent`
  bins (`node src/agent-host.mjs` / `npm run agent`) plus the legacy aliases.
- **Platform note**: `host_capabilities` probing is real on Linux (Sunshine presence/systemd-user
  state, GNOME ScreenCast portal capabilities); Windows is an interface placeholder and macOS/Android
  report `unsupported` in 0.5.0. `virtual_display.available` is always false in 0.5.0 (no VDD
  creation; only probe/guidance). `executableAvailable` for `dsh_missing` re-checks is POSIX-only
  (`PATH` split on `:`, `X_OK`), so Windows/macOS behavior is unverified (P2-4).
- See `design/11-0.4.3-update-record.md` for the 0.4.3 contract/spikes and
  `design/12-0.5.0-update-record.md` for the 0.5.0 bridge/agent-host changes and P2/P3 backlog.

## Direct listener (LAN/Tailscale P2P)

The direct listener is **on by default** (`--direct-listen auto`): it binds `0.0.0.0:2121`, and if
2121 is already in use it retries on an ephemeral port and logs the port and URLs it ended up with.
An explicit `host:port` is always honored, including the former default `21123`. Use the options
below to restrict or disable it:

```bash
# Disable the direct listener entirely (the hub relay keeps working; hub discovery is cleared)
node src/bridge.mjs ... --direct-listen off

# Bind only a specific interface; only that bind host is auto-advertised (plus any --direct-advertise)
node src/bridge.mjs ... --direct-listen 127.0.0.1:2121

# Advertise explicit hosts instead of relying on auto-detection (repeatable or comma-separated;
# raw IPv6 addresses are fine and are bracketed by the hub when it builds URLs)
node src/bridge.mjs ... --direct-advertise 192.168.1.20,tailscale-host --direct-advertise 100.64.1.5

# Use a fixed direct token instead of the random per-run token
# (16..256 characters / Unicode code points, no whitespace)
node src/bridge.mjs ... --direct-token '<direct-secret>'
```

How the pieces fit:

- **Hosts**: when the listener binds a wildcard address (`--direct-listen auto`, `0.0.0.0:<port>`
  or `[::]:<port>`), the advertised list starts with any `--direct-advertise` entries and then adds
  non-internal IPv4 interfaces (Tailscale/CGNAT `100.64.0.0/10` first, then RFC 1918 LAN, then
  public) plus `127.0.0.1`, capped at the hub's limit of 8 hosts. When `--direct-listen` names a
  specific host (for example `127.0.0.1:<port>` or `[::1]:<port>`), that bind host is the only
  auto-advertised host (in addition to any `--direct-advertise` entries), so the hub never offers
  candidates the listener is not bound to. Link-local `169.254.0.0/16` and unspecified addresses
  are skipped. Raw IPv6 hosts are bracketed in URLs. Use `--direct-advertise` to add a DNS name or
  another address that auto-detection does not collect.
- **Token**: random 24 bytes (base64url) per run unless `--direct-token` is given. The explicit
  token is validated by Unicode code points (16..256, matching the hub) and must not contain
  whitespace. It is never printed by the bridge or written to logs; the shared hub token and the
  DSH launch token are separate secrets. Note that `--direct-token`, like `--token`, is visible in
  the local process list.
- **Discovery**: the hub's `GET /api/dsh` (Bearer auth) returns, for each DSH device, an optional
  `direct` object with `urls` (candidate `http://host:port` base URLs, ready to append `/dsh/<id>/`)
  and `token`. The direct token is only exposed through this authenticated API; `/api/devices` and
  `/health` do not contain it. On a dsh disconnect the hub drops the stored direct advertisement.
- **Client selection semantics (Flutter/controller side)**: try the `direct.urls` first when the
  controller is on a network where the host is reachable (same LAN or Tailscale), and fall back to
  the hub relay `<hub>/dsh/<id>/...` when none of the direct URLs answer. `/health` on the direct
  listener is unauthenticated (`{"ok":true,"service":"rustdevice-dsh-direct",...}`), so it can be
  used as a quick reachability probe. A direct URL that returns 401 means the token is stale/wrong
  (e.g. the bridge restarted and rotated its random token) — refresh `/api/dsh` and retry. The direct
  token is a bearer credential for the whole DSH UI: treat it like the hub token.
- **Independence**: the direct listener is started before the hub connection and stays up while the
  bridge reconnects; if the direct listener cannot bind (or its arguments are invalid), the bridge
  logs the error, continues relaying through the hub, and advertises `direct:null`. If the hub is
  unreachable, the direct listener is still available on the local network.

Security model for the direct listener:

- It is **plain HTTP/WebSocket** (no TLS). Use it only on a trusted LAN, Tailscale/WireGuard, or a
  TLS-terminating tunnel; do not expose port 2121 to the public internet.
- Binding `0.0.0.0` means every interface is reachable; `/health` is public and the DSH relay paths
  require the per-run token (as query token, HttpOnly cookie, or `Bearer`). Use
  `--direct-listen 127.0.0.1:<port>` or a private-interface IP to narrow exposure (only that bind
  host is then advertised automatically), or `--direct-listen off` to disable the listener
  completely.
- The token is compared in constant time; token length (Unicode code points, matching the hub) and
  whitespace are validated on startup. A browser
  that opens `?token=...` gets a 302 to a URL without the token and an HttpOnly, SameSite=Lax cookie
  scoped to `/dsh/<id>/`; the token is stripped from the query before it reaches DSH. Browser
  `Cookie`, `Origin`, `Referer` and a matching direct `Authorization` header are not forwarded to
  DSH; the bridge injects DSH's own cookie and origin. No request/response logs include tokens.
- There is no rate limiting or TLS on the direct listener; the 192-bit random token is intended to
  make guessing infeasible. Request bodies are capped at 32 MiB, HTTP upstream requests time out
  after 30 s, and WebSocket open/relay buffers are bounded.
- The direct token itself is sent to the hub inside the `register` message over the hub WebSocket.
  Use `wss://` for the hub connection when that link crosses an untrusted network, since the hub
  token already travels there too.

## Verify

```bash
node scripts/relay-smoke.mjs http://127.0.0.1:2120 <hub-token> <device-id>  # DSH page/asset/WS
# module checks for the split bridge/agent-host/direct/agents modules (no dependencies; uses a
# fake codex script, no login or network needed):
node --test test/
# agent registration + delegated-control smoke test lives with the hub:
(cd ../rustdevice-server && node scripts/agent-server-smoke.mjs ws://127.0.0.1:2120 <hub-token>)
```

Codex checks (with a fake `codex` on PATH or `--codex-bin`; real Codex requires `codex login` /
`CODEX_API_KEY`):

```bash
# page (with the relay cookie or Bearer), API run + incremental status, SSE on the direct listener
curl -s -b 'rustdevice_dsh=<relay-cookie>' http://127.0.0.1:2120/dsh/<device-id>/codex/
curl -s -X POST http://127.0.0.1:2121/dsh/<device-id>/codex/api/run \
  -H 'content-type: application/json' -H 'authorization: Bearer <direct-token>' \
  -d '{"prompt":"只回复数字：1+1 等于几？"}'
curl -s 'http://127.0.0.1:2121/dsh/<device-id>/codex/api/status?offset=0'
curl -sN 'http://127.0.0.1:2121/dsh/<device-id>/codex/api/stream?offset=0'
```

Direct listener checks (use the direct token from `GET /api/dsh`, never a real token in docs):

```bash
curl -s http://127.0.0.1:2121/health                                             # 200 JSON, no auth
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:2121/dsh/<device-id>/  # 401 without auth
curl -si 'http://127.0.0.1:2121/dsh/<device-id>/?token=<direct-token>'            # 302 + Set-Cookie, clean Location
# With the issued rustdevice_dsh_direct cookie:
curl -s -b 'rustdevice_dsh_direct=<direct-token>' http://127.0.0.1:2121/dsh/<device-id>/  # page
# WebSocket: ws://127.0.0.1:2121/dsh/<device-id>/api/remote.mux with ?token= or the cookie
```

`GET http://127.0.0.1:2120/api/dsh` (Bearer hub token) lists each DSH bridge's optional `direct`
object; that is where a controller discovers the direct URLs and token. A local end-to-end check can
use a stub DSH origin (cookie exchange on `?token=...`) plus the hub and bridge to exercise
registration, `?token=`→cookie redirect, HTTP proxying and WebSocket relaying without touching a real
DSH.

For full UI rendering, load `http://127.0.0.1:2120/dsh/<device-id>/?token=<hub-token>` in a
browser; the hub redirects to the clean `/dsh/<device-id>/` path. In this workspace a headless
Chrome check loaded the real DSH app (title
`DeepSeek Harness`, visible composer and model selection, 200s on assets and `/api/*`, and an open
`/api/remote.mux` WebSocket with DSH stream traffic) and reported no console errors. Browsers fetch
`manifest.webmanifest` without credentials, so the hub explicitly allows that public metadata (and
favicon/apple-touch icons) through without a relay cookie.

## Limits and next steps

- The bridge is a **DSH presence + web relay**. Delegated RustDesk control is also wired: the
  RustDevice client consumes `control_request` (desktop target) and sends delegated requests from
  bubble drags. The hub tracks `started`/`ended`/`failed`/`unsupported` results, exposes
  `/api/delegated` for coordinator reconnect recovery, and ends sessions when the target disconnects.
- The RustDevice client now polls `/api/dsh`, shows agent bubbles for registered devices, and opens
  the relay URL from the bubble in the default browser. Hub URL and auth are derived automatically
  from the client's server options (explicit `rustdevice-dsh-token`, else the RustDesk server key);
  there is no manual DSH relay settings card. The host bridge runs `--auto-config` from the same
  options, so a fresh desktop and controller connect without per-device DSH configuration.
- The hub relay is HTTP + the single DSH `/api/remote.mux` WebSocket; other DSH WebSocket endpoints
  outside that path are not relayed through the hub yet. The direct listener accepts WebSocket
  upgrades on any path under `/dsh/<id>/`, so a direct-capable client can reach additional DSH
  WebSocket endpoints when it uses the direct URL.
- Direct traffic is plain HTTP/WebSocket and the direct listener is **enabled by default** on
  `0.0.0.0:2121`. Disable it with `--direct-listen off`, bind it to a private interface, or keep
  the network on trusted LAN/Tailscale/WireGuard. The direct token is only as private as `/api/dsh`
  and the hub link; run the hub with a token and put untrusted hub links behind TLS/VPN.
- In-flight request bodies are buffered and base64-encoded over the agent socket; on the direct
  listener they are buffered up to 32 MiB. This is fine for typical UI/API traffic but not optimized
  for large uploads.
- The mobile in-app DSH sheet opens from the agent bubble with the top-left back button and a
  transport selector (`自动`/`直连`/`中继`; status `自动（直连）` etc.); the 0.4.2+ top bar has no
  duplicate right-side close and no bottom swipe bar. Android is configured for cleartext HTTP hubs;
  iOS ATS exceptions and real-device verification remain outstanding.
- Codex (0.5.3) is intentionally minimal: one job at a time (409 while busy, no queue), no
  app-server protocol, no file/image attachments, one fixed `--codex-cwd`, 180s default timeout, 1 MiB
  captured output, no history beyond the last job. The hub relay cannot stream, so the page polls
  `api/status` there and SSE is direct-listener-only; `POST /api/run` returns immediately so the 30s
  hub relay timeout is never hit. Real Codex runs require a logged-in Codex CLI (`codex login` /
  `CODEX_API_KEY`); an unauthenticated host shows the Codex stderr/exit code as a failed run and the
  bridge does not hide it. `--codex-cwd` defaults to `/home/qunikin` (configurable); Codex runs with
  its default sandbox/approval policy (no danger bypass). A Codex binary that appears/disappears is
  picked up by the 10s probe for the page/API; the `agents` list is refreshed on the next hub
  connection.
- 0.5.3 rename: the project directory, package name, README, logs and `package.json` name are now
  `rustdevice-agent-bridge` (old `rustdevice-dsh-bridge` directory removed). Entry points
  (`src/bridge.mjs`, `src/agent-host.mjs`), CLI flags, `role=dsh`, `/dsh/<id>/...` routing and the
  legacy bin aliases are unchanged; only the project name and the new `/codex/...` + `agents`
  additions differ.
- 0.5.0 (bridge 0.4.0) fixes the 0.4.3 agent-host P2-1/P2-2/P2-3/P2-6/P2-7 items: spawn errors no
  longer leave the state at `starting`, signal handlers are installed before children start,
  `dsh_missing` auto-retries (`dshRetryMs`/`--dsh-retry-ms`), package bins exist, and legacy
  `--spawn-dsh` stderr is redacted. Remaining known limits: `executableAvailable` is POSIX-only
  (Windows/macOS unverified); `dsh_missing` `lastError` still includes the configured `dshCommand` in
  local state (0600; hub redacts paths); legacy manual `--token`/`--dsh-url`/`--dsh-token` argv remains
  visible in process lists (use agent-host/stdin); `--hub-token-stdin` on agent-host itself is not
  separately tested; L4 WebView 401 handling is unit-tested only (on-device per r75); host
  capabilities are real on Linux only; no systemd unit/installer. See
  `design/12-0.5.0-update-record.md`.
