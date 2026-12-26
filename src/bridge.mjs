#!/usr/bin/env node
// RustDevice DSH bridge
//
// Connects outbound to the RustDevice 21122 hub as a `dsh` agent and relays the local DeepSeek
// Harness web UI over that connection. It is deliberately dependency-free so a DSH host only needs
// the Node runtime that DSH itself already requires.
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

import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startDirectServer } from './direct.mjs';

const VERSION = '0.4.0';
const WS_OPEN_TIMEOUT_MS = 10000;
const AGENT_POLL_MS = 1000;
const AGENT_STATES = new Set(['managed', 'starting', 'external_detected', 'dsh_missing', 'error']);
const AGENT_MODES = new Set(['managed', 'external']);
const SENSITIVE_TEXT = /token[=:]|bearer\s|:\/\//i;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function usage() {
  console.log(`rustdevice-dsh-bridge ${VERSION}

Expose a local DeepSeek Harness web UI through a RustDevice 21122 hub, optionally with an additional
direct listener for controllers on the same LAN/Tailscale network.

USAGE:
  node src/bridge.mjs --hub <url> --token <hub-token> --device-id <id> [options]

OPTIONS:
  --hub <url>          Hub URL, e.g. http://192.168.1.10:21122 (required)
  --token <secret>     Hub shared token (required unless the hub runs without a token)
  --device-id <id>     Device ID registered on the hub (default: local hostname or DSH device)
  --name <name>        Display name registered on the hub
  --dsh-url <url>      Full DSH startup URL including ?token=... (printed by \`dsh web\`)
  --dsh-token <token>  DSH launch token (with --dsh-origin, default http://127.0.0.1:3080)
  --dsh-origin <url>   Local DSH origin when using --dsh-token (default http://127.0.0.1:3080)
  --spawn-dsh          Start \`dsh web --no-open --host 127.0.0.1 --port 0\` and use its launch URL
  --dsh-command <cmd>  DSH executable for --spawn-dsh (default: dsh)
  --hub-token-stdin    Read the hub token from stdin instead of --token (keeps argv clean)
  --dsh-url-stdin      Read the DSH launch URL from stdin (after the hub token line when both
                       --hub-token-stdin and --dsh-url-stdin are given)
  --agent-status-file <path>
                       Agent-host state file forwarded to the hub as agent_status (non-sensitive)
  --capabilities-file <path>
                       Host capabilities JSON forwarded to the hub (default
                       $XDG_STATE_HOME/rustdevice/host-capabilities.json)
  --direct-listen <spec>
                       Direct listener: "auto" (default; 0.0.0.0:21123, ephemeral fallback when
                       busy), "off", or host:port
  --direct-advertise <hosts>
                       Additional host/IP(s) to advertise for direct access; repeatable or
                       comma-separated (auto-detected LAN/Tailscale IPv4 interfaces and 127.0.0.1
                       are always included)
  --direct-token <token>
                       Direct listener token, 16..256 characters (default: random per run)
  -h, --help           Show this help

The local DSH must be reachable by the bridge. With --spawn-dsh the bridge owns the DSH process and
recreates it when the launch token is no longer valid. Without it, pass --dsh-url/--dsh-token; a
DSH restart changes the token and requires restarting the bridge.

The direct listener is plain HTTP/WebSocket protected by its token (a query token is exchanged for
an HttpOnly cookie; Bearer is also accepted). Use it only on trusted LAN/Tailscale links, bind it to
a private interface when possible, and pass --direct-listen off to disable it. Tokens are never
printed.

Secrets without argv exposure: --hub-token-stdin reads the hub token from the first stdin line;
--dsh-url-stdin reads the DSH launch URL from the next stdin line (order: hub token, then DSH URL
when both are given). RUSTDEVICE_HUB_TOKEN and RUSTDEVICE_DSH_URL are accepted as environment
fallbacks. --token/--dsh-url/--dsh-token remain for manual use but are visible in the process list.
`);
}

function defaultCapabilitiesPath() {
  if (process.env.RUSTDEVICE_HOST_CAPABILITIES_FILE) {
    return process.env.RUSTDEVICE_HOST_CAPABILITIES_FILE;
  }
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(stateHome, 'rustdevice', 'host-capabilities.json');
}

function readJsonFile(path) {
  if (!path) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (_) {
    return null;
  }
}

// Maps the agent-host state file to the frozen `/api/dsh` `agent` shape. Never forwards tokens,
// URLs or paths; unknown/invalid values become null so the hub ignores them instead of guessing.
function mapAgentStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!AGENT_STATES.has(raw.state) || !AGENT_MODES.has(raw.mode)) return null;
  const since = Number.isInteger(raw.since) && raw.since >= 0 ? raw.since : null;
  if (since === null) return null;
  let lastError =
    typeof raw.lastError === 'string'
      ? raw.lastError.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
      : '';
  if (!lastError || lastError.length > 512 || SENSITIVE_TEXT.test(lastError)) lastError = '';
  const version =
    typeof raw.version === 'string' && raw.version.trim()
      ? raw.version.trim().slice(0, 64)
      : VERSION;
  const externalDetected = raw.externalDetected === true;
  const rawPort = raw.port ?? raw.dshPort;
  const dshPort =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : null;
  return {
    state: raw.state,
    mode: raw.mode,
    since,
    lastError: lastError || null,
    version,
    externalDetected,
    dshPort,
  };
}

function buildAgentStatusPayload(args) {
  const payload = { type: 'agent_status' };
  let has = false;
  if (args.agentStatusFile) {
    payload.agent = mapAgentStatus(readJsonFile(args.agentStatusFile));
    has = true;
  }
  if (args.capabilitiesFile) {
    const document = readJsonFile(args.capabilitiesFile);
    payload.hostCapabilities =
      document && typeof document === 'object' && !Array.isArray(document) ? document : null;
    has = true;
  }
  return has ? JSON.stringify(payload) : null;
}

async function readSecretStdin(needHubToken, needDshUrl) {
  const count = (needHubToken ? 1 : 0) + (needDshUrl ? 1 : 0);
  if (!count) return [];
  if (process.stdin.isTTY) {
    throw new Error('--hub-token-stdin/--dsh-url-stdin require piped stdin');
  }
  const lines = [];
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      lines.push(line);
      if (lines.length >= count) break;
    }
  } finally {
    reader.close();
  }
  if (lines.length < count) {
    throw new Error('stdin did not provide the required secret lines');
  }
  return lines;
}

function parseArgs(argv) {
  const args = {
    spawnDsh: false,
    dshOrigin: 'http://127.0.0.1:3080',
    dshCommand: 'dsh',
    directListen: 'auto',
    directAdvertise: [],
    hubTokenStdin: false,
    dshUrlStdin: false,
    agentStatusFile: null,
    capabilitiesFile: defaultCapabilitiesPath(),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    switch (option) {
      case '-h':
      case '--help':
        usage();
        process.exit(0);
        break;
      case '--hub':
        args.hub = argv[++i];
        break;
      case '--token':
        args.token = argv[++i];
        break;
      case '--device-id':
        args.deviceId = argv[++i];
        break;
      case '--name':
        args.name = argv[++i];
        break;
      case '--dsh-url':
        args.dshUrl = argv[++i];
        break;
      case '--dsh-token':
        args.dshToken = argv[++i];
        break;
      case '--dsh-origin':
        args.dshOrigin = (argv[++i] ?? '').replace(/\/+$/, '');
        break;
      case '--spawn-dsh':
        args.spawnDsh = true;
        break;
      case '--dsh-command':
        args.dshCommand = argv[++i];
        break;
      case '--hub-token-stdin':
        args.hubTokenStdin = true;
        break;
      case '--dsh-url-stdin':
        args.dshUrlStdin = true;
        break;
      case '--agent-status-file': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--agent-status-file requires a path');
        }
        args.agentStatusFile = value;
        break;
      }
      case '--capabilities-file': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--capabilities-file requires a path');
        }
        args.capabilitiesFile = value;
        break;
      }
      case '--direct-listen': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--direct-listen requires a value (auto, off or host:port)');
        }
        args.directListen = value;
        break;
      }
      case '--direct-advertise': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--direct-advertise requires a host');
        }
        args.directAdvertise.push(value);
        break;
      }
      case '--direct-token': {
        const value = argv[++i];
        if (value === undefined || value.trim() === '') {
          throw new Error('--direct-token requires a non-empty value');
        }
        args.directToken = value;
        break;
      }
      default:
        throw new Error(`unknown argument: ${option}`);
    }
  }
  if (!args.hub) throw new Error('--hub is required');
  if (!args.deviceId) {
    args.deviceId = basename(process.env.HOSTNAME ?? 'rustdevice-dsh');
  }
  args.name ||= args.deviceId;
  if (args.hubTokenStdin && args.token) {
    throw new Error('use either --token or --hub-token-stdin, not both');
  }
  if (args.dshUrlStdin && (args.dshUrl || args.dshToken)) {
    throw new Error('use either --dsh-url/--dsh-token or --dsh-url-stdin, not both');
  }
  if (!args.token && !args.hubTokenStdin && process.env.RUSTDEVICE_HUB_TOKEN) {
    args.token = process.env.RUSTDEVICE_HUB_TOKEN;
  }
  if (!args.dshUrl && !args.dshToken && !args.dshUrlStdin && process.env.RUSTDEVICE_DSH_URL) {
    args.dshUrl = process.env.RUSTDEVICE_DSH_URL;
  }
  if (args.spawnDsh && (args.dshUrl || args.dshToken || args.dshUrlStdin)) {
    throw new Error('use either --spawn-dsh or --dsh-url/--dsh-token/--dsh-url-stdin, not both');
  }
  if (!args.spawnDsh && !args.dshUrl && !args.dshToken && !args.dshUrlStdin) {
    throw new Error(
      'one of --spawn-dsh, --dsh-url, --dsh-token or --dsh-url-stdin is required',
    );
  }
  args.hub = args.hub.replace(/\/+$/, '');
  return args;
}

function normalizeOrigin(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    // Never echo `raw`: a DSH launch URL may contain the per-process token.
    throw new Error('DSH origin must be http(s)');
  }
  return `${url.protocol}//${url.host}`;
}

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

// P3 upstream-path invariant: every path handed to DshAuth (`_fetch` and `openWebSocket`) must be an
// absolute path on the configured DSH origin. Rejecting paths without a leading `/` blocks the
// `${origin}${path}` -> `http://host:port@evil` userinfo escape; rejecting `//...`, `/@...`,
// backslashes and control characters blocks protocol-relative / authority confusion and header
// injection at a single choke point.
export function normalizeUpstreamPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new Error('invalid DSH upstream path');
  }
  if (path.startsWith('//') || path.startsWith('/@') || path.includes('\\')) {
    throw new Error('invalid DSH upstream path');
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error('invalid DSH upstream path');
  }
  return path;
}

class DshAuth {
  constructor(args, spawner) {
    this.args = args;
    this.spawner = spawner;
    this.origin = args.dshOrigin ? (args.dshOrigin || '').replace(/\/+$/, '') : '';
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

// A DSH child spawned by the legacy `--spawn-dsh` path must not inherit RustDevice config/secrets
// (hub token, DSH launch URL) or session pointers; the manual flags/stdin are the only carriers.
function sanitizedDshEnv(base = process.env) {
  const env = { ...base };
  delete env.DSH_PROFILE_DIR;
  delete env.DSH_WEB_URL;
  delete env.DSH_SESSION_ID;
  for (const key of Object.keys(env)) {
    if (/^RUSTDEVICE_/i.test(key) || /^DSH_.*(TOKEN|SECRET|PASSWORD|URL)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

const MAX_DIAGNOSTIC_LINE = 240;
const MAX_DIAGNOSTIC_LINES_PER_CHUNK = 4;
const MAX_DIAGNOSTIC_LINES_PER_CHILD = 80;

// P2-7: legacy `--spawn-dsh` DSH stderr used to be printed raw, which can leak launch tokens/URLs,
// cookies, absolute paths or credentials. Keep only a bounded, redacted diagnostic summary.
export function redactDiagnostic(text) {
  let out = String(text ?? '');
  out = out.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  // URLs first: they can embed tokens in the query and must never reach the path/token passes.
  out = out.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '<url>');
  out = out.replace(/\bdsh-auth-[A-Za-z0-9_-]+=[^;\s"']+/gi, 'dsh-auth=<redacted>');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer <redacted>');
  out = out.replace(/[?&]token=[^\s&"'<>]+/gi, 'token=<redacted>');
  out = out.replace(/\b(token|authorization|password|secret|cookie)\s*[:=]\s*[^\s"']+/gi, '$1=<redacted>');
  out = out.replace(/(?:[A-Za-z]:\\|\/)[^\s"'<>()]+/g, '<path>');
  out = out.replace(/[A-Za-z0-9_-]{32,}/g, '<redacted>');
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (out.length > MAX_DIAGNOSTIC_LINE) out = `${out.slice(0, MAX_DIAGNOSTIC_LINE)}…`;
  return out;
}

class DshSpawner {
  constructor(args) {
    this.args = args;
    this.child = null;
    this.launchUrl = null;
    this.origin = null;
    this.waiters = [];
    this.starting = null;
    this.stopping = false;
    this.diagLines = 0;
    this.diagSuppressed = false;
  }

  async ensureStarted() {
    if (this.launchUrl && this.origin) {
      return { launchUrl: this.launchUrl, origin: this.origin };
    }
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      const child = spawn(
        this.args.dshCommand,
        ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
        { env: sanitizedDshEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
      );
      this.child = child;
      console.log(`[bridge] started DSH process pid=${child.pid}`);
      let stdout = '';
      const waiters = [{ resolve, reject }];
      const timeout = setTimeout(() => {
        for (const waiter of waiters.splice(0)) waiter.reject(new Error('timed out waiting for DSH startup URL'));
      }, 30000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        const match = stdout.match(/dsh web:\s+(http:\/\/[^\s]+token=[A-Za-z0-9_-]+)/);
        if (match && !this.launchUrl) {
          this.launchUrl = match[1];
          this.origin = normalizeOrigin(this.launchUrl);
          clearTimeout(timeout);
          for (const waiter of waiters.splice(0)) {
            waiter.resolve({ launchUrl: this.launchUrl, origin: this.origin });
          }
        }
      });
      child.stderr.on('data', (chunk) => {
        if (this.diagLines >= MAX_DIAGNOSTIC_LINES_PER_CHILD) {
          if (!this.diagSuppressed) {
            this.diagSuppressed = true;
            console.error('[dsh] further DSH diagnostic output suppressed');
          }
          return;
        }
        // Bound the chunk before splitting so a flood cannot grow the log or burn CPU.
        const text = chunk.toString().slice(0, 16 * 1024);
        const lines = text.split(/\r?\n/).filter((line) => line.trim());
        const shown = lines.slice(0, MAX_DIAGNOSTIC_LINES_PER_CHUNK);
        for (const line of shown) {
          if (this.diagLines >= MAX_DIAGNOSTIC_LINES_PER_CHILD) break;
          this.diagLines += 1;
          console.error(`[dsh] ${redactDiagnostic(line)}`);
        }
        if (lines.length > shown.length) {
          console.error(`[dsh] (${lines.length - shown.length} more DSH diagnostic line(s) suppressed)`);
        }
      });
      child.on('exit', (code, signal) => {
        console.log(`[bridge] DSH process exited code=${code} signal=${signal ?? ''}`);
        clearTimeout(timeout);
        for (const waiter of waiters.splice(0)) {
          waiter.reject(new Error('DSH process exited before printing its URL'));
        }
        this.child = null;
        this.launchUrl = null;
        this.origin = null;
        this.starting = null;
      });
    });
    try {
      return await this.starting;
    } catch (error) {
      this.starting = null;
      throw error;
    }
  }

  async stop() {
    this.stopping = true;
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }
}

function registerPayload(direct) {
  if (!direct) return JSON.stringify({ type: 'register', direct: null });
  return JSON.stringify({
    type: 'register',
    direct: {
      hosts: direct.hosts,
      port: direct.port,
      token: direct.token,
    },
  });
}

function connectHub(args, auth, direct) {
  const hubUrl = new URL('/ws/agent', args.hub);
  hubUrl.protocol = hubUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  hubUrl.searchParams.set('device_id', args.deviceId);
  hubUrl.searchParams.set('role', 'dsh');
  if (args.token) hubUrl.searchParams.set('token', args.token);
  hubUrl.searchParams.set('name', args.name);

  let retryDelay = 500;
  let stopped = false;
  let retryTimer = null;
  let currentSocket = null;
  const wsSessions = new Map();
  const registration = registerPayload(direct);
  let lastAgentStatus = null;
  let agentTimer = null;

  // Forwards the agent-host state and host-capabilities files as `agent_status` messages. The
  // payload is derived only from the whitelisted non-sensitive fields; secrets from params are
  // never included. Sends on every hub open and whenever the derived payload changes.
  function sendAgentStatus(force = false) {
    if (!args.agentStatusFile && !args.capabilitiesFile) return;
    const payload = buildAgentStatusPayload(args);
    if (!payload) return;
    const socket = currentSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (!force && payload === lastAgentStatus) return;
    lastAgentStatus = payload;
    try {
      socket.send(payload);
    } catch (_) {}
  }

  function closeAllSessions() {
    for (const entry of wsSessions.values()) {
      // Mark pending opens as closed so they cannot attach to an upstream that outlives the hub
      // connection (otherwise a reconnect would leak the previous DSH WebSocket).
      entry.closed = true;
      try {
        entry.ws?.close(1001, 'bridge reconnecting');
      } catch (_) {}
    }
    wsSessions.clear();
  }

  async function handleHttp(message, socket) {
    try {
      const body = message.body ? Buffer.from(message.body, 'base64') : undefined;
      const result = await auth.request(message.method, message.path, message.headers ?? [], body);
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'http_response',
          requestId: message.requestId,
          status: result.status,
          headers: result.headers,
          body: result.body,
        }));
      }
    } catch (error) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'http_error',
          requestId: message.requestId,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
  }

  function handleWsOpen(message, socket) {
    const session = { ws: null, closed: false };
    wsSessions.set(message.requestId, session);
    const opening = auth.openWebSocket(message.path);
    withTimeout(opening, WS_OPEN_TIMEOUT_MS, 'DSH WebSocket open timed out').then((ws) => {
      if (session.closed || socket.readyState !== WebSocket.OPEN) {
        wsSessions.delete(message.requestId);
        try {
          ws.close();
        } catch (_) {}
        return;
      }
      session.ws = ws;
      ws.binaryType = 'arraybuffer';
      ws.addEventListener('open', () => {
        if (session.closed) return;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'ws_opened', requestId: message.requestId }));
        }
      });
      ws.addEventListener('message', (event) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (typeof event.data === 'string') {
          socket.send(JSON.stringify({
            type: 'ws_frame',
            requestId: message.requestId,
            data: event.data,
            binary: false,
          }));
        } else {
          const bytes = Buffer.from(event.data);
          socket.send(JSON.stringify({
            type: 'ws_frame',
            requestId: message.requestId,
            data: bytes.toString('base64'),
            binary: true,
          }));
        }
      });
      ws.addEventListener('close', (event) => {
        wsSessions.delete(message.requestId);
        if (session.closed) return;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: 'ws_close',
            requestId: message.requestId,
            code: event.code,
            reason: event.reason,
          }));
        }
      });
      ws.addEventListener('error', () => {
        if (session.closed) return;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: 'ws_error',
            requestId: message.requestId,
            error: 'DSH WebSocket connection failed',
          }));
        }
      });
    }).catch((error) => {
      // A WebSocket that finishes opening after the timeout must not stay alive unattached.
      opening.then(
        (late) => {
          try {
            late.close();
          } catch (_) {}
        },
        () => {},
      );
      wsSessions.delete(message.requestId);
      if (session.closed) return;
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'ws_error',
          requestId: message.requestId,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    });
  }

  function connect() {
    if (stopped) return;
    const socket = new WebSocket(hubUrl.href);
    currentSocket = socket;

    socket.addEventListener('open', () => {
      retryDelay = 500;
      console.log(`[bridge] connected to hub as ${args.deviceId} (${args.name})`);
      try {
        socket.send(registration);
        if (direct) {
          console.log(
            `[bridge] registered direct listener hosts=${direct.hosts.join(',')} port=${direct.port}`,
          );
        } else {
          console.log('[bridge] registered direct listener disabled');
        }
      } catch (error) {
        console.error(
          `[bridge] failed to send direct registration: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      sendAgentStatus(true);
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      switch (message.type) {
        case 'hello_ack':
          console.log(`[bridge] hub acknowledged role=${message.role} connection=${message.connectionId}`);
          break;
        case 'http_request':
          void handleHttp(message, socket);
          break;
        case 'ws_open':
          handleWsOpen(message, socket);
          break;
        case 'ws_frame': {
          const session = wsSessions.get(message.requestId);
          const ws = session?.ws;
          if (!ws || ws.readyState !== WebSocket.OPEN) return;
          try {
            if (message.binary) {
              ws.send(Buffer.from(message.data, 'base64'));
            } else {
              ws.send(message.data);
            }
          } catch (_) {}
          break;
        }
        case 'ws_close': {
          const session = wsSessions.get(message.requestId);
          if (session) {
            session.closed = true;
            try {
              session.ws?.close(1000);
            } catch (_) {}
            wsSessions.delete(message.requestId);
          }
          break;
        }
        default:
          break;
      }
    });

    socket.addEventListener('close', (event) => {
      if (currentSocket === socket) currentSocket = null;
      closeAllSessions();
      if (stopped) return;
      console.log(`[bridge] hub connection closed code=${event.code}; reconnecting in ${retryDelay}ms`);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 10000);
    });

    socket.addEventListener('error', () => {
      // close will follow; avoid noisy duplicate logging
    });

    return socket;
  }

  return {
    start() {
      connect();
      if ((args.agentStatusFile || args.capabilitiesFile) && !agentTimer) {
        agentTimer = setInterval(() => sendAgentStatus(false), AGENT_POLL_MS);
        agentTimer.unref?.();
      }
    },
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (agentTimer) {
        clearInterval(agentTimer);
        agentTimer = null;
      }
      const socket = currentSocket;
      currentSocket = null;
      closeAllSessions();
      try {
        socket?.close(1000, 'bridge shutting down');
      } catch (_) {}
    },
  };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`rustdevice-dsh-bridge: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  if (args.hubTokenStdin || args.dshUrlStdin) {
    try {
      const lines = await readSecretStdin(args.hubTokenStdin, args.dshUrlStdin);
      let index = 0;
      if (args.hubTokenStdin) {
        args.token = lines[index++].trim();
        args.hubTokenStdin = false;
        if (!args.token) throw new Error('stdin hub token is empty');
      }
      if (args.dshUrlStdin) {
        args.dshUrl = lines[index++].trim();
        args.dshUrlStdin = false;
        if (!args.dshUrl) throw new Error('stdin DSH launch URL is empty');
      }
    } catch (error) {
      console.error(
        `rustdevice-dsh-bridge: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(2);
    }
  }

  const spawner = args.spawnDsh ? new DshSpawner(args) : null;
  if (spawner) {
    const started = await spawner.ensureStarted();
    console.log(`[bridge] DSH listening at ${started.origin}`);
  }
  const auth = new DshAuth(args, spawner);
  if (!args.spawnDsh) {
    await auth.ensureCookie();
  }

  let direct = null;
  try {
    direct = await startDirectServer({ ...args, version: VERSION }, auth);
    if (direct) {
      console.log(`[bridge] direct listener ready: ${direct.urls.join(', ')}`);
    } else {
      console.log('[bridge] direct listener disabled');
    }
  } catch (error) {
    // A direct listener failure must never stop the hub relay.
    console.error(
      `[bridge] direct listener disabled: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const hub = connectHub(args, auth, direct);
  hub.start();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      direct?.close();
    } catch (_) {}
    hub.stop();
    if (spawner) await spawner.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  console.log(`[bridge] RustDevice DSH bridge ${VERSION} device=${args.deviceId} hub=${args.hub}`);
}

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
    console.error(`rustdevice-dsh-bridge: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    process.exit(1);
  });
}

export { DshAuth, DshSpawner };
