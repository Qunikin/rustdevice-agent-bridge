// Relay path → agent routing. The hub and direct listener forward everything under
// `/dsh/<device>/...` unchanged, so the bridge itself splits the namespace:
//   /dsh/<id>/...          → DSH (legacy behaviour, unchanged)
//   /dsh/<id>/codex        → Codex page (redirects to /codex/)
//   /dsh/<id>/codex/...    → Codex page/API handled by this bridge (never proxied to DSH)
// Returns null for non-Codex paths. `raw` may include a query string (hub relay form).
export const CODEX_PREFIX = '/codex';

export function matchCodexPath(raw) {
  const value = typeof raw === 'string' ? raw : '';
  const queryAt = value.indexOf('?');
  const pathname = queryAt >= 0 ? value.slice(0, queryAt) : value;
  const search = queryAt >= 0 ? value.slice(queryAt) : '';
  if (pathname === CODEX_PREFIX) return { bare: true, sub: '/', search };
  if (pathname.startsWith(`${CODEX_PREFIX}/`)) {
    return { bare: false, sub: pathname.slice(CODEX_PREFIX.length), search };
  }
  return null;
}
