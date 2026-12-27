// Optional LAN/Tailscale direct transport for the RustDevice DSH bridge.
//
// The controller normally reaches a bridge through the 21122 hub (`/dsh/<device-id>/`). With
// `--direct-listen` this module exposes the same DSH web UI on a second, direct origin. The hub
// only advertises the candidate list and a per-run token; all direct traffic goes browser <->
// bridge, and the bridge still owns the DSH browser cookie so that cookie never leaves the host.
//
// Public entry points are re-exported here; implementation lives in direct/{auth,http,ws,server}.
export { directHosts } from './direct/auth.mjs';
export { startDirectServer } from './direct/server.mjs';
