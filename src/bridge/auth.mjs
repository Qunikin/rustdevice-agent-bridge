// DSH authentication: exchanges the launch URL/token for a host/port-bound DSH browser cookie,
// keeps that cookie private, and opens authenticated upstream WebSockets. Upstream paths are
// validated by lib/upstream-path.mjs before any cookie exchange or network/WebSocket call.
import { HOP_BY_HOP } from './constants.mjs';
import { normalizeUpstreamPath } from '../lib/upstream-path.mjs';

export function normalizeOrigin(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    // Never echo `raw`: a DSH launch URL may contain the per-process token.
    throw new Error('DSH origin must be http(s)');
  }
  return `${url.protocol}//${url.host}`;
}

export class DshAuth {
  constructor(args, spawner) {
    this.args = args;
    this.spawner = spawner;
    this.origin = (args.dshOrigin || '').replace(/\/+$/, '');
    this.launchUrl = args.dshUrl ?? null;
    this.cookie = null;
    this.authGeneration = 0;
  }

  async launchInfo() {
    if (this.spawner) {
      const started = await this.spawner.ensureStarted();
      return started;
    }
    if (this.args.dshUrl) {
      return { launchUrl: this.args.dshUrl, origin: normalizeOrigin(this.args.dshUrl) };
    }
    if (this.args.dshToken) {
      const origin = normalizeOrigin(this.args.dshOrigin);
      return {
        launchUrl: `${origin}/?token=${encodeURIComponent(this.args.dshToken)}`,
        origin,
      };
    }
    throw new Error('no DSH launch URL is available; pass --dsh-url, --dsh-token or --spawn-dsh');
  }

  async ensureCookie(force = false) {
    if (this.cookie && !force) return this.cookie;
    const info = await this.launchInfo();
    if (this.origin !== info.origin || this.launchUrl !== info.launchUrl) {
      this.origin = info.origin;
      this.launchUrl = info.launchUrl;
      this.cookie = null;
    }
    const generation = ++this.authGeneration;
    const response = await fetch(info.launchUrl, {
      redirect: 'manual',
      headers: { accept: 'text/html' },
    });
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
    const raw = setCookies.find((value) => value.startsWith('dsh-auth-'));
    if (!raw) {
      throw new Error(
        `DSH did not issue a browser cookie (HTTP ${response.status}); check the launch URL/token`,
      );
    }
    if (generation !== this.authGeneration) return this.cookie ?? raw.split(';')[0];
    this.cookie = raw.split(';')[0];
    console.log(`[bridge] DSH browser session established at ${this.origin}`);
    return this.cookie;
  }

  async request(method, path, headers, body) {
    let cookie = await this.ensureCookie();
    let response = await this._fetch(method, path, headers, body, cookie);
    if (response.status === 401) {
      // The DSH process may have restarted; mint a fresh cookie once.
      this.cookie = null;
      cookie = await this.ensureCookie(true);
      response = await this._fetch(method, path, headers, body, cookie);
    }
    const responseHeaders = [];
    for (const [name, value] of response.headers) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === 'content-length' || lower === 'content-encoding' || lower === 'set-cookie') continue;
      responseHeaders.push([name, value]);
    }
    const responseBody = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      headers: responseHeaders,
      body: responseBody.toString('base64'),
    };
  }

  async _fetch(method, path, headers, body, cookie) {
    const safePath = normalizeUpstreamPath(path);
    const outgoing = new Headers();
    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === 'host' || lower === 'cookie' || lower === 'origin' || lower === 'referer' || lower === 'accept-encoding') continue;
      outgoing.set(lower, value);
    }
    outgoing.set('cookie', cookie);
    outgoing.set('origin', this.origin);
    outgoing.set('referer', `${this.origin}/`);
    outgoing.set('accept-encoding', 'identity');
    return fetch(`${this.origin}${safePath}`, {
      method,
      headers: outgoing,
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      redirect: 'manual',
    });
  }

  async openWebSocket(path) {
    // Validate before any cookie/network work; `new URL(...)` would treat `//host` as another host.
    const rawPath = normalizeUpstreamPath(
      typeof path === 'string' && path.length ? path : '/',
    );
    const cookie = await this.ensureCookie();
    // Anchor the upstream URL at the configured DSH origin; the validated path is always absolute.
    const url = new URL(`${this.origin}${rawPath}`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return new WebSocket(url.href, {
      headers: {
        cookie,
        origin: this.origin,
      },
    });
  }
}
