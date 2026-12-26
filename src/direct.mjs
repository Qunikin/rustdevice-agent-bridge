// Optional LAN/Tailscale direct transport for the RustDevice DSH bridge.
//
// The controller normally reaches a bridge through the 21122 hub (`/dsh/<device-id>/`). With
// `--direct-listen` this module exposes the same DSH web UI on a second, direct origin. The hub
// only advertises the candidate list and a per-run token; all direct traffic goes browser <->
// bridge, and the bridge still owns the DSH browser cookie so that cookie never leaves the host.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';

const COOKIE = 'rustdevice_dsh_direct';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_PORT = 21123;
const MAX_BODY = 32 * 1024 * 1024;
const MAX_WS_MESSAGE = 8 * 1024 * 1024;
const MAX_SOCKET_BUFFER = 16 * 1024 * 1024;
const MAX_HOSTS = 8;
const MIN_TOKEN_LENGTH = 16;
const MAX_TOKEN_LENGTH = 256;
const OPEN_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 30000;
const HOST_INVALID = /[\s/\\?#@\[\]\x00-\x1f\x7f]/;
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::']);

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      error.code = 'E_TIMEOUT';
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseCookies(value) {
  const out = {};
  for (const part of String(value ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim());
    } catch (_) {
      out[key] = part.slice(index + 1).trim();
    }
  }
  return out;
}

function bearerToken(headers) {
  const raw = headers.authorization;
  if (typeof raw !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : '';
}

// Remove only the direct `token` query parameter while keeping the raw encoding of every other
// parameter. DSH plugin URLs use `plugins/??a/client.js,b/client.js&rev=...`; rebuilding them
// through URLSearchParams would percent-encode the leading `??` and make DSH answer 404.
function queryWithoutToken(rawSearch) {
  if (!rawSearch || rawSearch === '?') return '';
  const raw = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  const kept = raw.split('&').filter((part) => {
    const rawKey = part.split('=', 1)[0];
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey);
    } catch (_) {}
    return key !== 'token';
  });
  return kept.length ? `?${kept.join('&')}` : '';
}

function requestAuthorized(state, headers, url) {
  const query = url.searchParams.get('token') ?? '';
  const cookie = parseCookies(headers.cookie)[COOKIE] ?? '';
  const bearer = bearerToken(headers);
  return {
    query: safeEqual(query, state.token),
    cookie: safeEqual(cookie, state.token),
    bearer: safeEqual(bearer, state.token),
  };
}

function sendText(res, status, text) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function rejectUpgrade(socket, status, text) {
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

function parseListen(raw) {
  const value = raw === undefined || raw === null ? 'auto' : String(raw).trim();
  if (!value) throw new Error('invalid --direct-listen: expected auto, off or host:port');
  if (value === 'off' || value === 'false' || value === '0') return null;
  if (value === 'auto') return { host: '0.0.0.0', port: DEFAULT_PORT, fallbackPort: true };
  if (/[\s/\\]/.test(value)) {
    throw new Error('invalid --direct-listen: host must not contain whitespace or slashes');
  }
  let host = '0.0.0.0';
  let portText = value;
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(value);
  if (bracketed) {
    host = bracketed[1];
    portText = bracketed[2];
  } else {
    const index = value.lastIndexOf(':');
    if (index > 0 && value.indexOf(':') === index) {
      host = value.slice(0, index);
      portText = value.slice(index + 1);
    }
  }
  if (!/^\d+$/.test(portText)) {
    throw new Error('invalid --direct-listen: expected auto, off or host:port');
  }
  const port = Number(portText);
  if (port > 65535) throw new Error('invalid --direct-listen: port must be 0..65535');
  if (!host) throw new Error('invalid --direct-listen: host must not be empty');
  return { host, port, fallbackPort: false };
}

function ipPriority(address) {
  if (address === '127.0.0.1') return 99;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 10;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return 0; // Tailscale/CGNAT
  if (
    parts[0] === 10 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168)
  ) {
    return 1;
  }
  return 2;
}

function normalizeHost(raw) {
  let host = String(raw ?? '').trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1).trim();
  if (!host || host.length > 255 || HOST_INVALID.test(host)) return null;
  return host;
}

function normalizeAdvertise(list) {
  const result = [];
  for (const item of list ?? []) {
    for (const piece of String(item).split(',')) {
      const host = normalizeHost(piece);
      if (!host || result.includes(host)) continue;
      result.push(host);
    }
  }
  return result;
}

export function directHosts(advertise = [], bindHost = null) {
  const hosts = normalizeAdvertise(advertise);
  const bound = normalizeHost(bindHost);
  if (bound && !WILDCARD_BIND_HOSTS.has(bound)) {
    // A listener bound to one specific address is only reachable there, so auto-advertise that
    // bind host instead of every interface; explicit --direct-advertise entries are still kept.
    if (!hosts.includes(bound)) hosts.push(bound);
    if (hosts.length > MAX_HOSTS) hosts.length = MAX_HOSTS;
    return hosts;
  }
  const interfaces = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const address = addr.address;
      // Link-local and unspecified addresses are not useful as direct targets.
      if (!address || address === '0.0.0.0' || address.startsWith('169.254.')) continue;
      if (!interfaces.includes(address)) interfaces.push(address);
    }
  }
  interfaces.sort((a, b) => ipPriority(a) - ipPriority(b));
  for (const host of interfaces) {
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (!hosts.includes('127.0.0.1')) hosts.push('127.0.0.1');
  // The hub accepts at most 8 advertised hosts; keep the prioritized prefix.
  if (hosts.length > MAX_HOSTS) hosts.length = MAX_HOSTS;
  return hosts;
}

function directUri(host, port) {
  const shown = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${shown}:${port}`;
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

async function handleHttp(state, req, res) {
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
  if (rest.startsWith('//') || rest.includes('\\') || rest.startsWith('/@')) {
    sendText(res, 404, 'Not found');
    return;
  }
  if (isNavigation && (auth.query || (!rest && url.pathname !== `${canonicalPrefix}/`))) {
    // Exchange the direct token for an HttpOnly cookie scoped to this device's path and redirect
    // to the clean URL, mirroring the hub's token-to-cookie handoff.
    const headers = {
      location: `${canonicalPrefix}${rest || '/'}${search}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-length': 0,
    };
    if (auth.query) {
      headers['set-cookie'] =
        `${COOKIE}=${encodeURIComponent(state.token)}; HttpOnly; SameSite=Lax; ` +
        `Path=${canonicalPrefix}/; Max-Age=43200`;
    }
    res.writeHead(302, headers);
    res.end();
    return;
  }
  // Non-GET requests (or a head request to the root path) authenticated by query keep their method
  // and receive the cookie on the proxied response instead of a redirect.
  const setCookie = auth.query
    ? `${COOKIE}=${encodeURIComponent(state.token)}; HttpOnly; SameSite=Lax; ` +
      `Path=${canonicalPrefix}/; Max-Age=43200`
    : null;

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

function sendableCloseCode(code) {
  if (
    code === 1000 ||
    code === 1001 ||
    code === 1002 ||
    code === 1003 ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  // 1005/1006 and other reserved or out-of-range codes must never appear on the wire.
  return 1011;
}

function truncateUtf8(value, limit) {
  const buffer = Buffer.from(String(value ?? ''), 'utf8');
  if (buffer.length <= limit) return buffer;
  let end = limit;
  // Step back over the tail of a multi-byte character cut by the limit.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end);
}

class WsPeer {
  constructor(socket, onMessage) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.fragmentSize = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('close', () => {
      this.closed = true;
    });
    socket.on('error', () => {
      this.closed = true;
    });
  }

  feed(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      while (this.parseFrame()) {
        if (this.closed) break;
      }
    } catch (_) {
      this.close(1002, 'protocol error');
    }
  }

  buildFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, payload]);
  }

  sendFrame(opcode, payload) {
    if (this.closed) return;
    if (this.socket.writableLength > MAX_SOCKET_BUFFER) {
      // A peer that stops reading must not make the bridge buffer without bound.
      this.close(1008, 'too much buffered data');
      return;
    }
    try {
      this.socket.write(this.buildFrame(opcode, payload));
    } catch (_) {
      this.closed = true;
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    const text = truncateUtf8(reason, 123);
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(sendableCloseCode(code), 0);
    text.copy(payload, 2);
    try {
      this.socket.write(this.buildFrame(0x8, payload));
      this.socket.end();
    } catch (_) {}
  }

  parseFrame() {
    const buffer = this.buffer;
    if (buffer.length < 2) return false;
    const first = buffer[0];
    const second = buffer[1];
    if (first & 0x70) throw new Error('reserved bits set');
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) return false;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return false;
      const big = buffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_WS_MESSAGE)) throw new Error('frame too large');
      length = Number(big);
      offset = 10;
    }
    if (!masked) throw new Error('client frame must be masked');
    if (buffer.length < offset + 4 + length) return false;
    const mask = buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) {
      payload[i] = buffer[offset + i] ^ mask[i & 3];
    }
    this.buffer = buffer.subarray(offset + length);
    if (opcode >= 0x8) {
      if (!fin || length > 125) throw new Error('invalid control frame');
      if (opcode === 0x8) {
        if (length === 1) throw new Error('invalid close frame payload');
        const code = length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
      } else if (opcode === 0x9) {
        this.sendFrame(0xa, payload);
      } else if (opcode !== 0xa) {
        throw new Error('unknown control frame');
      }
      return true;
    }
    if (opcode === 0x0) {
      if (this.fragmentOpcode === null) throw new Error('unexpected continuation');
      this.fragmentSize += payload.length;
      if (this.fragmentSize > MAX_WS_MESSAGE) throw new Error('message too large');
      this.fragments.push(payload);
      if (fin) {
        const message = Buffer.concat(this.fragments);
        const originalOpcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = null;
        this.fragmentSize = 0;
        this.onMessage(originalOpcode, message);
      }
      return true;
    }
    if (opcode !== 0x1 && opcode !== 0x2) throw new Error('unsupported data frame');
    if (this.fragmentOpcode !== null) throw new Error('data frame during fragmented message');
    if (fin) {
      this.onMessage(opcode, payload);
    } else {
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      this.fragmentSize = payload.length;
      if (this.fragmentSize > MAX_WS_MESSAGE) throw new Error('message too large');
    }
    return true;
  }
}

function waitForOpen(ws, timeoutMs = OPEN_TIMEOUT_MS) {
  if (ws.readyState === 1) return Promise.resolve();
  if (ws.readyState !== 0) return Promise.reject(new Error('upstream websocket closed'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onOpen = () => finish(resolve);
    const onError = () => finish(reject, new Error('upstream websocket error'));
    const onClose = () => finish(reject, new Error('upstream websocket closed'));
    const timer = setTimeout(() => {
      finish(reject, new Error('upstream websocket timeout'));
      try {
        ws.close();
      } catch (_) {}
    }, timeoutMs);
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
    ws.addEventListener('close', onClose, { once: true });
  });
}

async function handleUpgrade(state, req, socket, head) {
  socket.on('error', () => {});
  state.sockets.add(socket);
  let ws = null;
  let peer = null;
  let clientClosed = false;
  let handshakeSent = false;
  let rejected = false;
  const pending = [];
  const closeUpstream = () => {
    if (ws && ws.readyState < 2) {
      try {
        ws.close();
      } catch (_) {}
    }
  };
  socket.on('close', () => {
    clientClosed = true;
    state.sockets.delete(socket);
    closeUpstream();
  });
  const failUpgrade = (status, text) => {
    if (handshakeSent || rejected) return;
    rejected = true;
    closeUpstream();
    rejectUpgrade(socket, status, text);
  };

  let url;
  try {
    url = new URL(req.url ?? '/', 'http://direct.local');
  } catch (_) {
    failUpgrade(400, 'Bad request');
    return;
  }
  if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    failUpgrade(400, 'Expected websocket upgrade');
    return;
  }
  const match = /^\/dsh\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!match) {
    failUpgrade(404, 'Not found');
    return;
  }
  let segment;
  try {
    segment = decodeURIComponent(match[1]);
  } catch (_) {
    failUpgrade(400, 'Bad request');
    return;
  }
  const auth = requestAuthorized(state, req.headers, url);
  if (!(auth.query || auth.cookie || auth.bearer)) {
    failUpgrade(401, 'RustDevice DSH direct: unauthorized');
    return;
  }
  if (segment !== state.deviceId) {
    failUpgrade(404, 'Unknown device');
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !key) {
    failUpgrade(400, 'Missing websocket key');
    return;
  }
  const upstreamPath = `${match[2] || '/'}${queryWithoutToken(url.search)}`;
  // P3: never hand protocol-relative / `@`-authority / backslash paths to the upstream opener.
  if (upstreamPath.startsWith('//') || upstreamPath.includes('\\') || upstreamPath.startsWith('/@')) {
    failUpgrade(404, 'Not found');
    return;
  }

  // Bound the whole open (cookie exchange included); close a socket that resolves after a timeout
  // instead of leaving it orphaned.
  const startedAt = Date.now();
  const opening = state.auth.openWebSocket(upstreamPath);
  try {
    ws = await withTimeout(opening, OPEN_TIMEOUT_MS, 'DSH websocket open timed out');
  } catch (error) {
    opening.then(
      (late) => {
        try {
          late.close();
        } catch (_) {}
      },
      () => {},
    );
    if (error && error.code === 'E_TIMEOUT') {
      failUpgrade(504, 'DSH host timed out');
    } else {
      failUpgrade(503, 'DSH host is not ready');
    }
    return;
  }
  if (clientClosed || socket.destroyed || rejected) {
    closeUpstream();
    return;
  }
  if (ws.readyState > 1) {
    failUpgrade(503, 'DSH websocket unavailable');
    return;
  }
  ws.binaryType = 'arraybuffer';

  ws.addEventListener('message', (event) => {
    let opcode = 0x1;
    let payload;
    const data = event.data;
    if (typeof data === 'string') {
      payload = Buffer.from(data, 'utf8');
    } else if (data instanceof ArrayBuffer) {
      opcode = 0x2;
      payload = Buffer.from(data);
    } else if (ArrayBuffer.isView(data)) {
      opcode = 0x2;
      payload = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    } else if (data && typeof data.arrayBuffer === 'function') {
      // Fallback for runtimes that ignore binaryType and deliver a Blob.
      data.arrayBuffer().then(
        (buffer) => {
          const binary = Buffer.from(buffer);
          if (peer) peer.sendFrame(0x2, binary);
          else if (!handshakeSent) pending.push([0x2, binary]);
        },
        () => {},
      );
      return;
    } else {
      return;
    }
    if (peer) peer.sendFrame(opcode, payload);
    else if (!handshakeSent) pending.push([opcode, payload]);
  });
  ws.addEventListener('close', (event) => {
    if (peer) {
      peer.close(event.code || 1000, event.reason || '');
    } else {
      failUpgrade(503, 'DSH websocket closed');
    }
  });
  ws.addEventListener('error', () => {
    if (peer) {
      peer.close(1011, 'DSH websocket error');
    } else {
      failUpgrade(503, 'DSH websocket unavailable');
    }
  });
  const remaining = Math.max(1, OPEN_TIMEOUT_MS - (Date.now() - startedAt));
  try {
    await waitForOpen(ws, remaining);
  } catch (_) {
    failUpgrade(503, 'DSH websocket unavailable');
    return;
  }
  if (clientClosed || socket.destroyed || !socket.writable || rejected) {
    closeUpstream();
    return;
  }
  if (ws.readyState !== 1) {
    failUpgrade(503, 'DSH websocket unavailable');
    return;
  }

  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  handshakeSent = true;
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  peer = new WsPeer(socket, (opcode, payload) => {
    if (ws.readyState !== 1) {
      peer.close(1001, 'DSH websocket closed');
      return;
    }
    try {
      if (opcode === 0x1) {
        ws.send(payload.toString('utf8'));
      } else if (opcode === 0x2) {
        ws.send(payload);
      }
    } catch (_) {
      peer.close(1011, 'DSH websocket send failed');
    }
  });
  for (const [opcode, payload] of pending) {
    peer.sendFrame(opcode, payload);
  }
  pending.length = 0;
  if (head && head.length) peer.feed(head);
}

export async function startDirectServer(args, auth) {
  const spec = parseListen(args.directListen);
  if (!spec) return null;
  const explicitToken =
    args.directToken === undefined || args.directToken === null
      ? ''
      : String(args.directToken).trim();
  if (explicitToken) {
    // Count Unicode code points, matching the hub's Rust `chars().count()` validation; JS `.length`
    // counts UTF-16 code units and would accept an 8-emoji token the hub then rejects.
    const tokenLength = [...explicitToken].length;
    if (tokenLength < MIN_TOKEN_LENGTH || tokenLength > MAX_TOKEN_LENGTH) {
      throw new Error(
        `--direct-token must be ${MIN_TOKEN_LENGTH}..${MAX_TOKEN_LENGTH} characters`,
      );
    }
    if (/\s/.test(explicitToken)) {
      throw new Error('--direct-token must not contain whitespace');
    }
  }
  const token = explicitToken || randomBytes(24).toString('base64url');
  const state = {
    version: args.version ?? '0.2.0',
    deviceId: args.deviceId,
    token,
    auth,
    sockets: new Set(),
  };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    handleHttp(state, req, res).catch(() => {
      if (!res.headersSent) sendText(res, 500, 'Direct relay error');
      try {
        res.end();
      } catch (_) {}
    });
  });
  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(state, req, socket, head).catch(() => {
      rejectUpgrade(socket, 502, 'Direct relay error');
    });
  });
  const listen = (host, port) => new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  let port;
  try {
    port = await listen(spec.host, spec.port);
  } catch (error) {
    if (spec.fallbackPort && error && error.code === 'EADDRINUSE') {
      port = await listen(spec.host, 0);
    } else {
      throw error;
    }
  }
  server.on('error', (error) => {
    console.error(`[direct] listener error: ${error instanceof Error ? error.message : String(error)}`);
  });
  const hosts = directHosts(args.directAdvertise, spec.host);
  const close = () => {
    for (const socket of state.sockets) {
      try {
        socket.destroy();
      } catch (_) {}
    }
    state.sockets.clear();
    try {
      server.closeAllConnections?.();
      server.close();
    } catch (_) {}
  };
  return {
    server,
    port,
    hosts,
    token,
    urls: hosts.map((host) => directUri(host, port)),
    close,
  };
}
