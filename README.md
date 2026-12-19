# RustDevice DSH Bridge

`rustdevice-dsh-bridge` is a dependency-free Node project that lets a controller open the
**DeepSeek Harness web UI** of another device through the RustDevice 21122 hub. It is the DSH leg of
the delegated-control architecture requested for RustDevice:

- `rustdevice-server/agent-server` listens on port **21122** and acts as the device hub;
- this bridge runs next to the target device's local DSH, registers as `role=dsh`, and carries the
  web UI over the hub connection;
- the RustDevice client (or any authenticated browser) opens
  `http://<hub>:21122/dsh/<device-id>/` to see the remote DSH UI.

`rustdevice-dsh-bridge/` is its own git repository with a `.gitignore` for Node/runtime output; release files, if any, are collected in the workspace-level `dist/`.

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

The DSH UI is served under a trailing-slash path (`/dsh/<id>/`). DSH's index uses `<base href="./">`
and relative API/WebSocket URLs, which the hub relays by stripping the `/dsh/<id>` prefix. The hub
does not rewrite HTML or JavaScript.

## Run

The hub first (see `rustdevice-server/agent-server`), then the bridge on the DSH host:

```bash
# Option A: attach to an existing DSH process using the startup URL it printed
node src/bridge.mjs \
  --hub http://192.168.1.10:21122 --token 'hub-secret' \
  --device-id '100100100' --name 'Studio Mac' \
  --dsh-url 'http://127.0.0.1:3080/?token=...'

# Option B: let the bridge own DSH (it prints and captures the URL itself)
node src/bridge.mjs \
  --hub http://192.168.1.10:21122 --token 'hub-secret' \
  --device-id '100100100' --name 'Studio Mac' --spawn-dsh

# Option C: DSH launch token separately
node src/bridge.mjs --hub http://127.0.0.1:21122 --token 'hub-secret' \
  --device-id 100100100 --dsh-token '<launch-token>'
```

`--device-id` should match the device's RustDesk/RustDevice ID when the RustDevice client needs to
associate the bridge with a bubble. The optional hub token can be omitted only when the hub itself
runs without a token. Put the hub behind TLS/WireGuard or a TLS proxy on untrusted networks.

## Verify

```bash
node scripts/relay-smoke.mjs http://127.0.0.1:21122 <hub-token> <device-id>  # DSH page/asset/WS
# agent registration + delegated-control smoke test lives with the hub:
(cd ../rustdevice-server/agent-server && node scripts/smoke.mjs ws://127.0.0.1:21122 <hub-token>)
```

For full UI rendering, load `http://127.0.0.1:21122/dsh/<device-id>/?token=<hub-token>` in a
browser; the hub redirects to the clean `/dsh/<device-id>/` path. In this workspace a headless
Chrome check loaded the real DSH app (title
`DeepSeek Harness`, visible composer and model selection, 200s on assets and `/api/*`, and an open
`/api/remote.mux` WebSocket with DSH stream traffic) and reported no console errors. Browsers fetch
`manifest.webmanifest` without credentials, so the hub explicitly allows that public metadata (and
favicon/apple-touch icons) through without a relay cookie.

## Limits and next steps

- The bridge is a **DSH presence + web relay**. Delegated RustDesk control is also wired: the
  RustDevice client consumes `control_request` (desktop target) and sends delegated requests from
  bubble drags; delegated links are optimistic because the hub does not track session lifetimes.
- The RustDevice client now polls `/api/dsh`, shows agent bubbles for registered devices, and opens
  the relay URL from the bubble in the default browser. The desktop **Settings > General** page has a
  **RustDevice DSH relay** card for the hub URL and token. That wiring still needs end-to-end
  verification on a built desktop client (the current environment cannot compile the full app).
- The relay is HTTP + the single DSH `/api/remote.mux` WebSocket. DSH terminal or future WebSocket
  endpoints outside that path are not proxied yet.
- In-flight request bodies are buffered and base64-encoded over the agent socket; this is fine for
  typical UI/API traffic but not optimized for large uploads.
- The mobile in-app DSH sheet ("slide down from top / swipe up from the bottom to return") is now
  implemented with `webview_flutter`; Android is configured for cleartext HTTP hubs, while iOS ATS
  exceptions and real-device verification remain outstanding.
