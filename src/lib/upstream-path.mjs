// P3 upstream-path invariant: every path handed to DshAuth and the direct HTTP/WebSocket proxy
// must be an absolute path on the configured DSH origin. Rejecting paths without a leading `/`
// blocks the `${origin}${path}` -> `http://host:port@evil` userinfo escape; rejecting `//...`,
// `/@...`, backslashes and control characters blocks protocol-relative / authority confusion and
// header injection at a single choke point.
export function isUnsafeUpstreamPath(path) {
  return path.startsWith('//') || path.startsWith('/@') || path.includes('\\');
}

export function normalizeUpstreamPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new Error('invalid DSH upstream path');
  }
  if (isUnsafeUpstreamPath(path)) {
    throw new Error('invalid DSH upstream path');
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error('invalid DSH upstream path');
  }
  return path;
}
