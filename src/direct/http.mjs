// Direct HTTP proxy: health endpoint, token-to-cookie redirect, header/body forwarding and
// upstream response mapping. Browser cookies/direct tokens never reach DSH.
import { withTimeout } from '../lib/timeout.mjs';
import { isUnsafeUpstreamPath } from '../lib/upstream-path.mjs';
import { matchCodexPath } from '../agents/route.mjs';
import { handleCodexDirect } from '../agents/codex-http.mjs';
import { MAX_BODY, REQUEST_TIMEOUT_MS } from './constants.mjs';
import {
  bearerToken,
  directCookie,
  queryWithoutToken,
  requestAuthorized,
  safeEqual,
} from './auth.mjs';

export function sendText(res, status, text) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

export function rejectUpgrade(socket, status, text) {
  const body = Buffer.from(text, 'utf8');
  const reason = status === 401 ? 'Unauthorized'
    : status === 404 ? 'Not Found'
      : status === 400 ? 'Bad Request'
        : status === 503 ? 'Service Unavailable'
          : 'Bad Gateway';
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\n` +
      `Cache-Control: no-store\r\n\r\n`,
    );
    socket.end(body);
  } catch (_) {}
  setTimeout(() => {
    try {
      socket.destroy();
    } catch (_) {}
  }, 100).unref();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error = new Error('body too large');
        error.code = 'E_TOO_LARGE';
        reject(error);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
  });
}

function forwardHeaders(req, state) {
  const out = [];
  const raw = req.rawHeaders ?? [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i];
    const lower = name.toLowerCase();
    let value = raw[i + 1];
    if (['host', 'connection', 'upgrade', 'cookie', 'origin', 'referer',
      'accept-encoding', 'content-length', 'transfer-encoding'].includes(lower)) continue;
    // The direct token is accepted as a Bearer credential; never forward it to DSH.
    if (lower === 'authorization' && safeEqual(bearerToken(req.headers), state.token)) continue;
    out.push([name, value]);
  }
  return out;
}

export async function handleHttp(state, req, res) {
  const method = req.method ?? 'GET';
  let url;
  try {
    url = new URL(req.url ?? '/', 'http://direct.local');
  } catch (_) {
    sendText(res, 400, 'Bad request');
    return;
  }
  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/health') {
    const body = JSON.stringify({
      ok: true,
      service: 'rustdevice-dsh-direct',
      version: state.version,
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }
  const match = /^\/dsh\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!match) {
    sendText(res, 404, 'Not found');
    return;
  }
  let segment;
  try {
    segment = decodeURIComponent(match[1]);
  } catch (_) {
    sendText(res, 400, 'Bad request');
    return;
  }
  // Authenticate before revealing whether this listener serves the requested device id.
  const auth = requestAuthorized(state, req.headers, url);
  if (!(auth.query || auth.cookie || auth.bearer)) {
    sendText(res, 401, 'RustDevice DSH direct: unauthorized');
    return;
  }
  if (segment !== state.deviceId) {
    sendText(res, 404, 'Unknown device');
    return;
  }
  const canonicalPrefix = `/dsh/${encodeURIComponent(state.deviceId)}`;
  const rest = match[2] ?? '';
  const search = queryWithoutToken(url.search);
  const isNavigation = method === 'GET' || method === 'HEAD';
  // P3: reject `//host`, `/@host` and backslash upstream paths before any redirect/proxy. The
  // DshAuth layer enforces the same invariant (defense in depth); old clients still see a plain 404.
  if (isUnsafeUpstreamPath(rest)) {
    sendText(res, 404, 'Not found');
    return;
  }
  // Multi-agent routing: `/dsh/<id>/codex[/...]` is bridge-served (page + API); every other path
  // stays on the legacy DSH proxy. The Codex namespace never reaches DSH.
  const codexRoute = matchCodexPath(`${rest}${search}`);
  const setCookie = auth.query ? directCookie(state.token, canonicalPrefix) : null;
  if (
    isNavigation &&
    (auth.query || (!rest && url.pathname !== `${canonicalPrefix}/`) || (codexRoute && codexRoute.bare))
  ) {
    // Exchange the direct token for an HttpOnly cookie scoped to this device's path and redirect
    // to the clean URL, mirroring the hub's token-to-cookie handoff. `/codex` is canonicalised to
    // `/codex/` so the page's relative API URLs resolve correctly.
    const target = codexRoute && codexRoute.bare
      ? `${canonicalPrefix}/codex/${search}`
      : `${canonicalPrefix}${rest || '/'}${search}`;
    const headers = {
      location: target,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-length': 0,
    };
    if (setCookie) headers['set-cookie'] = setCookie;
    res.writeHead(302, headers);
    res.end();
    return;
  }
  if (codexRoute) {
    try {
      await handleCodexDirect(state.codex, {
        req,
        res,
        method,
        route: codexRoute,
        basePath: canonicalPrefix,
        search,
        setCookie,
      });
    } catch (_) {
      if (!res.headersSent) sendText(res, 500, 'Codex handler error');
      try {
        res.end();
      } catch (__) {}
    }
    return;
  }
  // Non-GET requests (or a head request to the root path) authenticated by query keep their method
  // and receive the cookie on the proxied response instead of a redirect.

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    if (error && error.code === 'E_TOO_LARGE') {
      sendText(res, 413, 'Request body too large');
    } else {
      sendText(res, 400, 'Request body failed');
    }
    return;
  }
  const upstreamPath = `${rest || '/'}${search}`;
  let result;
  try {
    result = await withTimeout(
      state.auth.request(
        method,
        upstreamPath,
        forwardHeaders(req, state),
        body.length ? body : undefined,
      ),
      REQUEST_TIMEOUT_MS,
      'DSH host timed out',
    );
  } catch (error) {
    if (error && error.code === 'E_TIMEOUT') {
      sendText(res, 504, 'DSH host timed out');
    } else {
      sendText(res, 502, 'DSH host is not reachable');
    }
    return;
  }
  const headers = [];
  let hasCacheControl = false;
  for (const [name, value] of result.headers ?? []) {
    const lower = String(name).toLowerCase();
    if (lower === 'content-length' || lower === 'transfer-encoding' || lower === 'connection') continue;
    if (lower === 'cache-control') hasCacheControl = true;
    headers.push([name, value]);
  }
  if (!hasCacheControl) headers.push(['cache-control', 'no-store']);
  if (setCookie) headers.push(['set-cookie', setCookie]);
  const out = Buffer.from(result.body ?? '', 'base64');
  headers.push(['content-length', String(out.length)]);
  try {
    res.writeHead(result.status, headers);
    res.end(method === 'HEAD' ? undefined : out);
  } catch (_) {
    if (!res.headersSent) {
      sendText(res, 502, 'DSH response failed');
    } else {
      try {
        res.end();
      } catch (_) {}
    }
  }
}
