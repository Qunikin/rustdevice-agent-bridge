#!/usr/bin/env node
// RustDevice agent bridge (entry point; modules live in bridge/, direct/ and agents/).
//
// Connects outbound to the RustDevice 21122 hub as a `dsh` agent and relays the local DeepSeek
// Harness web UI over that connection. Under the same `/dsh/<device-id>/` relay namespace it also
// serves a small Codex task page at `/dsh/<device-id>/codex/` (`codex exec`, single job, streamed
// output); every other path stays on the legacy DSH proxy. It is deliberately dependency-free so an
// agent host only needs the Node runtime that DSH itself already requires.
//
// Auth model:
// - DSH web requires a per-process launch token (printed by `dsh web` as `?token=...`). The launch
//   URL is exchanged for a host/port-bound signed DSH cookie by this bridge.
// - The bridge keeps that DSH cookie private and never forwards browser cookies to DSH.
// - The controller reaches the UI through `<hub>/dsh/<device-id>/`; the hub protects that path with
//   the shared hub token and its own relay cookie. Remote browser requests are then proxy-authenticated
//   by the bridge, so the DSH launch token is not exposed to controllers.
// - Optionally (`--direct-listen`, default `auto`) the bridge also serves the same `/dsh/<id>/...`
//   proxy on a direct listener for controllers on the LAN/Tailscale network, protected by a separate
//   per-run token (wrapped in an HttpOnly cookie after `?token=`). The hub is told about it via a
//   `register` message on every hub connection.
// - Secrets can be passed on stdin (`--hub-token-stdin`, `--dsh-url-stdin`) or in the environment
//   (`RUSTDEVICE_HUB_TOKEN`, `RUSTDEVICE_DSH_URL`) so they never appear in argv; the legacy
//   `--token`/`--dsh-url` flags remain for manual use. An optional agent-host state file
//   (`--agent-status-file`) and host-capabilities file (`--capabilities-file`) are forwarded to the
//   hub as non-sensitive `agent_status` messages.
import { realpathSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main } from './bridge/main.mjs';

// Compatibility exports for tests/tools that import the bridge entry module directly.
export { DshAuth } from './bridge/auth.mjs';
export { DshSpawner, redactDiagnostic } from './bridge/spawner.mjs';
export { normalizeUpstreamPath } from './lib/upstream-path.mjs';
export { CodexService } from './agents/codex-service.mjs';
export { CodexRunner } from './agents/codex-runner.mjs';

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch (_) {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(`rustdevice-agent-bridge: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    process.exit(1);
  });
}
