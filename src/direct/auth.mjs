// Direct-listener auth/token/listen parsing: token generation and validation, cookie/Bearer/query
// verification, listen spec parsing and advertised-host selection.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import {
  COOKIE,
  DEFAULT_PORT,
  HOST_INVALID,
  MAX_HOSTS,
  MAX_TOKEN_LENGTH,
  MIN_TOKEN_LENGTH,
  WILDCARD_BIND_HOSTS,
} from './constants.mjs';

export function safeEqual(a, b) {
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

export function bearerToken(headers) {
  const raw = headers.authorization;
  if (typeof raw !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : '';
}

// Remove only the direct `token` query parameter while keeping the raw encoding of every other
// parameter. DSH plugin URLs use `plugins/??a/client.js,b/client.js&rev=...`; rebuilding them
// through URLSearchParams would percent-encode the leading `??` and make DSH answer 404.
export function queryWithoutToken(rawSearch) {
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

export function requestAuthorized(state, headers, url) {
  const query = url.searchParams.get('token') ?? '';
  const cookie = parseCookies(headers.cookie)[COOKIE] ?? '';
  const bearer = bearerToken(headers);
  return {
    query: safeEqual(query, state.token),
    cookie: safeEqual(cookie, state.token),
    bearer: safeEqual(bearer, state.token),
  };
}

export function parseListen(raw) {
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

export function directCookie(token, canonicalPrefix) {
  return `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; ` +
    `Path=${canonicalPrefix}/; Max-Age=43200`;
}

export function directUri(host, port) {
  const shown = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${shown}:${port}`;
}

export function resolveDirectToken(args) {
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
  return explicitToken || randomBytes(24).toString('base64url');
}
