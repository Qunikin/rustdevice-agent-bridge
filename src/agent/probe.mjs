// Read-only external DSH probe shared by the supervisor (every 2s) and `--once`.
// Only GET / is issued: no secrets, no attaching, no killing.
import { EXTERNAL_PORTS } from './constants.mjs';

export async function probeExternalPorts(ports) {
  for (const port of ports) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(800),
      });
      if (EXTERNAL_PORTS.has(response.status)) {
        return { found: true, port };
      }
    } catch (_) {}
  }
  return { found: false, port: null };
}
