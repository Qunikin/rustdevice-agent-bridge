// Relay path → agent routing. The hub and direct listener forward everything under
// `/dsh/<device>/...` unchanged, so the bridge itself splits the namespace:
//   /dsh/<id>/...                  → DSH (legacy behaviour, unchanged)
//   /dsh/<id>/<agent>[/...]        → bridge-served headless CLI agent session API
//                                    (profiles in cli-profiles.mjs; Codex today)
// Returns null for non-agent paths. `raw` may include a query string (hub relay form).
import { cliAgentPaths } from './cli-profiles.mjs';

export const CODEX_PREFIX = '/codex';

function splitPath(raw) {
  const value = typeof raw === 'string' ? raw : '';
  const queryAt = value.indexOf('?');
  return {
    pathname: queryAt >= 0 ? value.slice(0, queryAt) : value,
    search: queryAt >= 0 ? value.slice(queryAt) : '',
  };
}

// Generic matcher: the first segment must be a registered CLI agent path; the rest is the
// handler subpath. `agentId` is the profile id (e.g. `codex`).
export function matchCliAgentPath(raw) {
  const { pathname, search } = splitPath(raw);
  for (const prefix of cliAgentPaths()) {
    const segment = prefix.replace(/^\/+|\/+$/g, '');
    if (!segment) continue;
    const base = `/${segment}`;
    if (pathname === base) return { agentId: segment, bare: true, sub: '/', search };
    if (pathname.startsWith(`${base}/`)) {
      return { agentId: segment, bare: false, sub: pathname.slice(base.length), search };
    }
  }
  return null;
}

// Legacy Codex-only matcher kept for the direct listener's route check; identical shape to
// before (no `agentId`), so existing callers/tests stay valid.
export function matchCodexPath(raw) {
  const { pathname, search } = splitPath(raw);
  if (pathname === CODEX_PREFIX) return { bare: true, sub: '/', search };
  if (pathname.startsWith(`${CODEX_PREFIX}/`)) {
    return { bare: false, sub: pathname.slice(CODEX_PREFIX.length), search };
  }
  return null;
}
