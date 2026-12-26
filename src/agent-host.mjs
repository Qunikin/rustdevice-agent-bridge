#!/usr/bin/env node
// RustDevice DSH agent host (r73, 0.4.3 auto-attach MVP).
//
// A dependency-free Node supervisor that makes a host "DSH-ready" for RustDevice:
// - reads hub credentials from a 0600 config (or the existing RustDevice local options),
// - spawns a managed `dsh web --no-open --host 127.0.0.1 --port 0` on the same ~/.dsh profile
//   and a `bridge.mjs` child, keeping the DSH launch URL and hub token in memory only and
//   handing them to the bridge over stdin (never argv / logs / state / API),
// - watches both children, restarts them with 1s/2s/4s backoff, and turns 3 consecutive DSH
//   failures into the terminal `error` state,
// - read-only probes an already-running external DSH (default 127.0.0.1:3080) and reports it,
//   without ever killing, restarting, attaching to or reading secrets from it,
// - writes a non-sensitive state file consumed by the bridge (`--agent-status-file`).
//
// Modes: `managed` (default) spawns DSH + bridge; `external` only probes an existing DSH.
// State: starting | managed | external_detected | dsh_missing | error.
// Tokens: hubToken and DSH launch URL are never in argv, logs, state or API. Config and state
// files are written with mode 0600.

import { spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import net from 'node:net';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const AGENT_VERSION = '0.5.0-agent';
const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = join(HERE, 'bridge.mjs');
const DEFAULT_HUB_URL = 'http://127.0.0.1:21122';
const DEFAULT_EXTERNAL_PORT = 3080;
const EXTERNAL_PROBE_INTERVAL_MS = 2000;
const DSH_START_TIMEOUT_MS = 60000;
const DSH_MISSING_RETRY_MS = 10000;
const DSH_MISSING_LOG_MS = 60000;
const CHILD_STABLE_MS = 30000;
const MAX_ERROR_CHARS = 512;
const EXTERNAL_PORTS = new Set([200, 302, 303, 401, 403]);

const SECRETS = [];
function addSecret(value) {
  if (typeof value === 'string' && value.length >= 6 && !SECRETS.includes(value)) {
    SECRETS.push(value);
  }
}
function redact(text) {
  let out = String(text ?? '');
  for (const secret of SECRETS) out = out.split(secret).join('<redacted>');
  out = out.replace(/([?&]token=)[^&\s"'#]+/gi, '$1<redacted>');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1<redacted>');
  out = out.replace(/(dsh-auth-[A-Za-z0-9_-]+=)[^;\s"']+/gi, '$1<redacted>');
  return out;
}
function log(message) {
  console.log(`[agent-host] ${redact(message)}`);
}
function logError(message) {
  console.error(`[agent-host] ${redact(message)}`);
}
function sanitizeError(value) {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  return redact(raw).slice(0, MAX_ERROR_CHARS) || 'unknown error';
}
function nowSec() {
  return Math.floor(Date.now() / 1000);
}
function safeHostname() {
  try {
    return hostname() || 'rustdevice-dsh';
  } catch (_) {
    return 'rustdevice-dsh';
  }
}
// PATH-aware availability probe used while in `dsh_missing`: does the configured executable
// exist and is it executable? No process is spawned for the probe and nothing is logged.
function executableAvailable(command) {
  if (typeof command !== 'string' || !command) return false;
  const check = (candidate) => {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch (_) {
      return false;
    }
  };
  if (command.includes('/')) return check(command);
  for (const dir of String(process.env.PATH ?? '').split(':')) {
    if (dir && check(join(dir, command))) return true;
  }
  return false;
}

function usage() {
  console.log(`rustdevice-dsh-agent-host ${AGENT_VERSION}

Host-side supervisor for RustDevice DSH auto-attach (managed DSH + bridge).

USAGE:
  node src/agent-host.mjs [--config <path>] [options]
  node src/agent-host.mjs --init-config [--config <path>] [--force]
  node src/agent-host.mjs --status [--state-file <path>]
  node src/agent-host.mjs --once [--config <path>] [--external-port <port>]

OPTIONS:
  --config <path>        Agent config (default $XDG_CONFIG_HOME/rustdevice/dsh-agent.json)
  --state-file <path>    State file (default $XDG_STATE_HOME/rustdevice/dsh-agent-state.json)
  --capabilities-file <path>
                         Host capabilities JSON (default $XDG_STATE_HOME/rustdevice/
                         host-capabilities.json or RUSTDEVICE_HOST_CAPABILITIES_FILE)
  --mode <managed|external>
                         Override config mode. managed (default) spawns DSH+bridge;
                         external only probes an existing DSH (never attaches/kills it)
  --external-port <port> Port probed as an external DSH (default 3080, or config externalPort)
  --dsh-command <cmd>    DSH executable for managed mode (default: dsh)
  --dsh-home <dir>       DSH_HOME for the managed DSH only (default: inherit/same ~/.dsh)
  --dsh-retry-ms <ms>    Re-check interval while dsh_missing (default 10000; 100..60000)
  --hub-url <url>        Override config hubUrl (no credentials/query in URL)
  --device-id <id>       Override config deviceId
  --name <name>          Override config name
  --hub-token-stdin      Read the hub token from one stdin line (overrides config token)
  --init-config          Write a 0600 config template (never prints tokens)
  --status               Print the current state file and exit
  --once                 Probe the external DSH once, write state and exit (no children)
  --force                With --init-config, overwrite an existing config
  -h, --help             Show this help

Config ($XDG_CONFIG_HOME/rustdevice/dsh-agent.json, 0600):
  { "hubUrl": "http://<hub>:21122", "hubToken": "<secret>", "deviceId": "<id>",
    "name": "<display name>", "port": null, "mode": "managed",
    "dshCommand": "dsh", "dshHome": null, "directListen": "auto", "externalPort": 3080,
    "dshRetryMs": 10000 }
  If the file is missing, hubUrl/hubToken are read read-only from the existing RustDevice
  local options ($XDG_CONFIG_HOME/rustdevice/RustDevice_local.toml [options]
  rustdevice-dsh-hub / rustdevice-dsh-token). Both hubToken and the DSH launch URL are passed
  to the bridge over stdin; they never appear in argv, logs, state or API responses.

State ($XDG_STATE_HOME/rustdevice/dsh-agent-state.json, 0600):
  { "state": "managed|starting|external_detected|dsh_missing|error", "mode": "managed|external",
    "pid": <bridge pid|null>, "dshPid": <managed DSH pid|null>, "port": <DSH port|null>,
    "since": <epoch sec>, "lastError": <string|null>, "version": "...",
    "externalDetected": <bool>, "externalPort": <detected port|null>, "updated_at": <epoch sec> }
  Never contains hubToken, DSH launch URL/token or any URL query.

Notes:
- Managed mode uses the same ~/.dsh profile (login/sessions/workspace) and never touches an
  already-running DSH (e.g. 127.0.0.1:3080); external detection is read-only HTTP GET only.
- DSH failures restart after 1s and 2s; the third consecutive DSH failure is terminal error
  until the agent host is restarted. Bridge failures restart with 1s/2s/4s backoff (capped).
- If the managed DSH executable is missing (ENOENT/EACCES) the host enters dsh_missing and
  re-checks every dshRetryMs (default 10s) while remaining in dsh_missing; as soon as the
  executable appears, managed startup proceeds automatically (probe log is rate-limited).
  Other spawn failures (e.g. ELOOP/EMFILE) count as DSH failures and use the same 1s/2s/
  terminal-error backoff, so the state never sticks in starting/managed.
- SIGINT/SIGTERM handlers are installed before any child is spawned; a signal during the
  startup window still cleans up any already-started child (no orphans).
- A managed DSH is restarted with the configured port when free, otherwise on an ephemeral port.
- --spawn-dsh stderr on the legacy bridge path is redacted and length-limited before logging.
- SIGTERM/SIGINT stops bridge then DSH, writes dsh_missing and exits 0.
`);
}

function parseArgs(argv) {
  const args = {
    config: null,
    stateFile: null,
    capabilitiesFile: null,
    mode: null,
    externalPort: null,
    dshCommand: null,
    dshHome: null,
    dshRetryMs: null,
    hubUrl: null,
    deviceId: null,
    name: null,
    hubTokenStdin: false,
    initConfig: false,
    status: false,
    once: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    const takeValue = () => {
      const value = argv[++i];
      if (value === undefined || value === '') throw new Error(`${option} requires a value`);
      return value;
    };
    switch (option) {
      case '-h':
      case '--help':
        usage();
        process.exit(0);
        break;
      case '--config':
        args.config = takeValue();
        break;
      case '--state-file':
        args.stateFile = takeValue();
        break;
      case '--capabilities-file':
        args.capabilitiesFile = takeValue();
        break;
      case '--mode': {
        const value = takeValue();
        if (value !== 'managed' && value !== 'external') {
          throw new Error('--mode must be managed or external');
        }
        args.mode = value;
        break;
      }
      case '--external-port': {
        const value = Number(takeValue());
        if (!Number.isInteger(value) || value < 1 || value > 65535) {
          throw new Error('--external-port must be 1..65535');
        }
        args.externalPort = value;
        break;
      }
      case '--dsh-command':
        args.dshCommand = takeValue();
        break;
      case '--dsh-home':
        args.dshHome = takeValue();
        break;
      case '--dsh-retry-ms': {
        const value = Number(takeValue());
        if (!Number.isInteger(value) || value < 100 || value > 60000) {
          throw new Error('--dsh-retry-ms must be an integer in 100..60000');
        }
        args.dshRetryMs = value;
        break;
      }
      case '--hub-url':
        args.hubUrl = takeValue();
        break;
      case '--device-id':
        args.deviceId = takeValue();
        break;
      case '--name':
        args.name = takeValue();
        break;
      case '--hub-token-stdin':
        args.hubTokenStdin = true;
        break;
      case '--init-config':
        args.initConfig = true;
        break;
      case '--status':
        args.status = true;
        break;
      case '--once':
        args.once = true;
        break;
      case '--force':
        args.force = true;
        break;
      default:
        throw new Error(`unknown argument: ${option}`);
    }
  }
  return args;
}

function pathsFor(args) {
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const xdgState = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const configDir = join(xdgConfig, 'rustdevice');
  const stateDir = join(xdgState, 'rustdevice');
  return {
    config: args.config || join(configDir, 'dsh-agent.json'),
    clientConfig: join(configDir, 'RustDevice_local.toml'),
    stateFile: args.stateFile || join(stateDir, 'dsh-agent-state.json'),
    capabilitiesFile:
      args.capabilitiesFile ||
      process.env.RUSTDEVICE_HOST_CAPABILITIES_FILE ||
      join(stateDir, 'host-capabilities.json'),
  };
}

// Read-only fallback for hosts that already configured the RustDevice DSH relay in the client.
function readClientHubOptions(path) {
  const result = {};
  if (!existsSync(path)) return result;
  let inOptions = false;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (_) {
    return result;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inOptions = line === '[options]';
      continue;
    }
    if (!inOptions) continue;
    const match = /^(rustdevice-dsh-hub|rustdevice-dsh-token)\s*=\s*(['"])(.*)\2\s*$/.exec(line);
    if (!match) continue;
    if (match[1] === 'rustdevice-dsh-hub') result.hubUrl = match[3];
    else result.hubToken = match[3];
  }
  return result;
}

function validateHubUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw new Error('config hubUrl is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('config hubUrl must be http(s)');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('config hubUrl must not contain credentials, query or fragment');
  }
  return raw.replace(/\/+$/, '');
}

function validatePort(value, label, { allowNull = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (allowNull) return null;
    throw new Error(`${label} is required`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be 1..65535`);
  }
  return port;
}

function validateRetryMs(value) {
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 100 || ms > 60000) {
    throw new Error('dshRetryMs must be an integer in 100..60000');
  }
  return ms;
}

async function readStdinLine() {
  if (process.stdin.isTTY) throw new Error('--hub-token-stdin requires piped stdin');
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
    if (chunks.join('').includes('\n')) break;
  }
  const line = Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0].trim();
  if (!line) throw new Error('stdin hub token is empty');
  return line;
}

async function loadConfig(args) {
  const paths = pathsFor(args);
  let raw = null;
  let source = '';
  if (existsSync(paths.config)) {
    try {
      const mode = statSync(paths.config).mode & 0o777;
      if (mode & 0o077) {
        logError(`warning: ${paths.config} is accessible by other users (mode ${mode.toString(8)}); chmod 600 recommended`);
      }
      raw = JSON.parse(readFileSync(paths.config, 'utf8'));
    } catch (error) {
      throw new Error(`cannot read config ${paths.config}: ${error instanceof Error ? error.message : 'invalid JSON'}`);
    }
    source = paths.config;
  } else if (!args.config) {
    const fallback = readClientHubOptions(paths.clientConfig);
    if (fallback.hubUrl) {
      raw = {
        hubUrl: fallback.hubUrl,
        hubToken: fallback.hubToken ?? '',
        deviceId: safeHostname(),
        name: safeHostname(),
      };
      source = `${paths.clientConfig} [options]`;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`no agent config found (${paths.config}); run --init-config first`);
  }
  const hubUrl = validateHubUrl(String(args.hubUrl ?? raw.hubUrl ?? ''));
  let hubToken = args.hubTokenStdin
    ? await readStdinLine()
    : typeof raw.hubToken === 'string' && raw.hubToken.trim()
      ? raw.hubToken.trim()
      : typeof process.env.RUSTDEVICE_HUB_TOKEN === 'string' && process.env.RUSTDEVICE_HUB_TOKEN.trim()
        ? process.env.RUSTDEVICE_HUB_TOKEN.trim()
        : '';
  if (hubToken && /[\r\n]/.test(hubToken)) throw new Error('hub token must be a single line');
  const deviceId = String(args.deviceId ?? raw.deviceId ?? '').trim() || safeHostname();
  if (deviceId.length > 128) throw new Error('deviceId must be at most 128 characters');
  const name = String(args.name ?? raw.name ?? '').trim() || deviceId;
  const mode = args.mode ?? raw.mode ?? 'managed';
  if (mode !== 'managed' && mode !== 'external') {
    throw new Error('config mode must be managed or external');
  }
  const dshCommand = String(args.dshCommand ?? raw.dshCommand ?? 'dsh').trim() || 'dsh';
  const dshHome = args.dshHome ?? raw.dshHome ?? process.env.DSH_HOME ?? null;
  const directListen = String(raw.directListen ?? 'auto');
  const externalPort =
    args.externalPort ?? validatePort(raw.externalPort ?? DEFAULT_EXTERNAL_PORT, 'externalPort', { allowNull: false });
  const port = validatePort(raw.port, 'port');
  const dshRetryMs = validateRetryMs(args.dshRetryMs ?? raw.dshRetryMs ?? DSH_MISSING_RETRY_MS);
  addSecret(hubToken);
  return {
    paths,
    source,
    hubUrl,
    hubToken,
    deviceId,
    name,
    mode,
    port,
    dshCommand,
    dshHome: dshHome ? String(dshHome) : null,
    directListen,
    externalPort,
    dshRetryMs,
  };
}

function writeFile0600(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch (_) {}
}

function writeInitConfig(args) {
  const paths = pathsFor(args);
  if (existsSync(paths.config) && !args.force) {
    console.log(`config already exists: ${paths.config}`);
    return 0;
  }
  const template = {
    hubUrl: DEFAULT_HUB_URL,
    hubToken: '',
    deviceId: safeHostname(),
    name: safeHostname(),
    port: null,
    mode: 'managed',
    dshCommand: 'dsh',
    directListen: 'auto',
    externalPort: DEFAULT_EXTERNAL_PORT,
    dshRetryMs: DSH_MISSING_RETRY_MS,
  };
  writeFile0600(paths.config, `${JSON.stringify(template, null, 2)}\n`);
  console.log(`config template written (0600): ${paths.config}`);
  console.log('Edit hubUrl, hubToken (or reuse RustDevice_local.toml fallback), deviceId and name. Tokens are never printed.');
  return 0;
}

class AgentHost {
  constructor(config, args) {
    this.config = config;
    this.args = args;
    this.version = AGENT_VERSION;
    this.state = 'starting';
    this.since = nowSec();
    this.lastError = null;
    this.bridgePid = null;
    this.dshPid = null;
    this.dshPort = null;
    this.externalDetected = false;
    this.externalPort = null;
    this.shuttingDown = false;
    this.terminal = false;
    this.dshChild = null;
    this.bridgeChild = null;
    this.dshUrl = null;
    this.dshFailures = 0;
    this.bridgeFailures = 0;
    this.dshMissingTimer = null;
    this.dshMissingLoggedAt = 0;
    this.expectedBridgeStop = null;
    this.timers = new Set();
    this.dshStartTimer = null;
    this.dshStableTimer = null;
    this.bridgeStableTimer = null;
    this.probeTimer = null;
    this.probing = false;
    this.expectedDshStop = null;
    this.dshTimeoutFlag = false;
  }

  stateDocument() {
    return {
      state: this.state,
      mode: this.config.mode,
      pid: this.bridgePid,
      dshPid: this.dshPid,
      port: this.dshPort,
      since: this.since,
      lastError: this.lastError,
      version: this.version,
      externalDetected: this.externalDetected,
      externalPort: this.externalPort,
      updated_at: nowSec(),
    };
  }

  writeState() {
    try {
      writeFile0600(this.config.paths.stateFile, `${JSON.stringify(this.stateDocument(), null, 2)}\n`);
    } catch (error) {
      logError(`cannot write state file: ${sanitizeError(error?.message)}`);
    }
  }

  setState(next, error = null) {
    if (this.state !== next) this.since = nowSec();
    this.state = next;
    this.lastError = error === null || error === undefined ? null : sanitizeError(error);
    this.writeState();
  }

  addTimer(timer) {
    this.timers.add(timer);
    return timer;
  }

  clearTimer(timer) {
    if (timer) {
      clearTimeout(timer);
      clearInterval(timer);
      this.timers.delete(timer);
    }
    return null;
  }

  externalCandidates() {
    const ports = new Set();
    ports.add(this.config.externalPort);
    if (this.config.port) ports.add(this.config.port);
    // Never mistake the managed DSH for an external instance.
    if (this.config.mode === 'managed' && this.dshPort) ports.delete(this.dshPort);
    return [...ports];
  }

  async probeExternalOnce() {
    for (const port of this.externalCandidates()) {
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

  async refreshExternal() {
    if (this.probing || this.shuttingDown) return;
    this.probing = true;
    try {
      const result = await this.probeExternalOnce();
      if (result.found !== this.externalDetected || result.port !== this.externalPort) {
        this.externalDetected = result.found;
        this.externalPort = result.port;
        this.writeState();
      }
    } finally {
      this.probing = false;
    }
  }

  startProbing() {
    void this.refreshExternal();
    this.probeTimer = this.addTimer(
      setInterval(() => {
        void this.refreshExternal();
      }, EXTERNAL_PROBE_INTERVAL_MS),
    );
  }

  childEnv() {
    const env = { ...process.env };
    // Managed DSH and bridge children must never inherit RustDevice config/secrets (hub token, DSH
    // launch URL, state paths) or the parent shell's DSH session pointers: secrets reach the bridge
    // only via stdin, and each process reads its own config/arguments.
    delete env.DSH_PROFILE_DIR;
    delete env.DSH_WEB_URL;
    delete env.DSH_SESSION_ID;
    for (const key of Object.keys(env)) {
      if (/^RUSTDEVICE_/i.test(key) || /^DSH_.*(TOKEN|SECRET|PASSWORD|URL)/i.test(key)) {
        delete env[key];
      }
    }
    if (this.config.dshHome) env.DSH_HOME = this.config.dshHome;
    return env;
  }

  async canListen(port) {
    if (!port) return true;
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => {
        server.close(() => resolve(true));
      });
    });
  }

  logChildLines(prefix, chunk, sink) {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      sink(`${prefix} ${line}`);
    }
  }

  async startManaged() {
    if (this.shuttingDown || this.terminal) return;
    this.setState('starting', null);
    this.startProbing();
    await this.spawnDsh();
  }

  async spawnDsh() {
    if (this.shuttingDown || this.terminal || this.dshChild) return;
    let port = this.config.port;
    if (port && !(await this.canListen(port))) {
      log(`configured DSH port ${port} is busy; using an ephemeral port for the managed DSH`);
      port = 0;
    }
    // A signal may have arrived while awaiting the port probe; never spawn after shutdown begins.
    if (this.shuttingDown || this.terminal || this.dshChild) return;
    const targetPort = port || 0;
    let child;
    try {
      child = spawn(this.config.dshCommand, ['web', '--no-open', '--host', '127.0.0.1', '--port', String(targetPort)], {
        env: this.childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      void this.handleDshSpawnError(error);
      return;
    }
    this.dshChild = child;
    this.dshPid = child.pid ?? null;
    this.dshUrl = null;
    this.dshPort = null;
    this.dshStartTimer = this.addTimer(
      setTimeout(() => {
        this.dshStartTimer = null;
        if (this.dshChild === child && !this.dshUrl) {
          this.dshTimeoutFlag = true;
          try {
            child.kill('SIGTERM');
          } catch (_) {}
        }
      }, DSH_START_TIMEOUT_MS),
    );
    let captured = false;
    let stdoutBuffer = '';
    child.stdout.on('data', (chunk) => {
      if (captured) return; // Never log managed DSH stdout (it contains the launch token URL).
      stdoutBuffer += chunk.toString();
      const match = /dsh web:\s+(http:\/\/[^\s]+token=[A-Za-z0-9_-]+)/.exec(stdoutBuffer);
      if (!match) return;
      captured = true;
      const launchUrl = match[1];
      addSecret(launchUrl);
      try {
        addSecret(new URL(launchUrl).searchParams.get('token') ?? '');
      } catch (_) {}
      this.dshUrl = launchUrl;
      try {
        this.dshPort = Number(new URL(launchUrl).port) || null;
      } catch (_) {
        this.dshPort = null;
      }
      this.clearTimer(this.dshStartTimer);
      this.dshStartTimer = null;
      this.dshTimeoutFlag = false;
      log(`managed DSH ready on 127.0.0.1:${this.dshPort ?? '?'} (pid ${child.pid})`);
      this.dshStableTimer = this.addTimer(
        setTimeout(() => {
          this.dshStableTimer = null;
          this.dshFailures = 0;
        }, CHILD_STABLE_MS),
      );
      this.writeState();
      void this.spawnBridge();
    });
    child.stderr.on('data', (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.trim()) logError(`dsh: ${redact(line)}`);
      }
    });
    child.on('error', (error) => {
      if (this.dshChild !== child) return;
      void this.handleDshSpawnError(error);
    });
    child.on('exit', (code, signal) => {
      void this.handleDshExit(child, code, signal, captured);
    });
  }

  async handleDshSpawnError(error) {
    if (this.shuttingDown || this.terminal) return;
    const code = error?.code;
    if (code === 'ENOENT' || code === 'EACCES') {
      this.enterDshMissing();
      if (error?.message) logError(`managed DSH cannot start: ${sanitizeError(error.message)}`);
      return;
    }
    // Any other spawn error (ELOOP, EMFILE, ENOEXEC, ...) must never leave the state stuck in
    // starting/managed: count it as a DSH failure, back off 1s/2s and make the third consecutive
    // failure terminal (error + sanitized lastError).
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    this.dshUrl = null;
    this.expectedDshStop = null;
    this.clearTimer(this.dshStartTimer);
    this.dshStartTimer = null;
    this.clearTimer(this.dshStableTimer);
    this.dshStableTimer = null;
    await this.stopBridge();
    if (this.shuttingDown || this.terminal) return;
    const reason = `managed DSH could not start (${code || 'spawn error'})`;
    logError(`${reason}: ${sanitizeError(error?.message)}`);
    this.dshFailures += 1;
    if (this.dshFailures >= 3) {
      this.terminal = true;
      this.setState('error', `${reason}; giving up after 3 consecutive DSH failures`);
      logError(`DSH failed ${this.dshFailures} consecutive times; entering terminal error state`);
      return;
    }
    const delay = this.dshFailures === 1 ? 1000 : 2000;
    this.setState('starting', `${reason}; restarting in ${delay}ms`);
    log(`DSH failed to start; retrying in ${delay}ms (failure ${this.dshFailures}/3)`);
    this.addTimer(
      setTimeout(() => {
        if (!this.shuttingDown && !this.terminal) void this.spawnDsh();
      }, delay),
    );
  }

  enterDshMissing() {
    if (this.shuttingDown || this.terminal) return;
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    this.dshUrl = null;
    this.expectedDshStop = null;
    this.clearTimer(this.dshStartTimer);
    this.dshStartTimer = null;
    this.clearTimer(this.dshStableTimer);
    this.dshStableTimer = null;
    this.clearTimer(this.dshMissingTimer);
    this.dshMissingTimer = null;
    this.dshFailures = 0; // missing executable is an environment condition, not a crash loop
    this.dshMissingLoggedAt = Date.now();
    this.setState('dsh_missing', `dsh executable not available (${this.config.dshCommand})`);
    logError(
      `managed DSH executable not available (${this.config.dshCommand}); entering dsh_missing, re-checking every ${this.config.dshRetryMs}ms`,
    );
    void this.stopBridge();
    this.startMissingRetry();
  }

  startMissingRetry() {
    if (this.dshMissingTimer || this.shuttingDown || this.terminal) return;
    this.dshMissingTimer = this.addTimer(
      setInterval(() => {
        if (this.shuttingDown || this.terminal) return;
        if (this.dshChild) {
          this.clearTimer(this.dshMissingTimer);
          this.dshMissingTimer = null;
          return;
        }
        if (!executableAvailable(this.config.dshCommand)) {
          const now = Date.now();
          if (now - this.dshMissingLoggedAt >= DSH_MISSING_LOG_MS) {
            this.dshMissingLoggedAt = now;
            log(
              `managed DSH executable still not available (${this.config.dshCommand}); still re-checking every ${this.config.dshRetryMs}ms`,
            );
          }
          return;
        }
        this.clearTimer(this.dshMissingTimer);
        this.dshMissingTimer = null;
        this.dshFailures = 0;
        log('managed DSH executable is now available; starting managed DSH');
        this.setState('starting', null);
        void this.spawnDsh();
      }, this.config.dshRetryMs),
    );
  }

  async handleDshExit(child, code, signal, captured) {
    if (this.dshChild !== child) return;
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    this.dshUrl = null;
    this.clearTimer(this.dshStartTimer);
    this.dshStartTimer = null;
    this.clearTimer(this.dshStableTimer);
    this.dshStableTimer = null;
    const expected = this.expectedDshStop === child;
    this.expectedDshStop = null;
    if (this.shuttingDown) return;
    await this.stopBridge();
    if (expected && this.terminal) return;
    const timedOut = this.dshTimeoutFlag;
    this.dshTimeoutFlag = false;
    const reason = timedOut
      ? 'managed DSH did not print its launch URL in time'
      : `managed DSH exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`;
    this.dshFailures += 1;
    if (this.dshFailures >= 3) {
      this.terminal = true;
      this.setState('error', `${reason}; giving up after 3 consecutive DSH failures`);
      logError(`DSH failed ${this.dshFailures} consecutive times; entering terminal error state`);
      return;
    }
    const delay = this.dshFailures === 1 ? 1000 : 2000;
    this.setState('starting', `${reason}; restarting in ${delay}ms`);
    log(`DSH exited; retrying in ${delay}ms (failure ${this.dshFailures}/3)`);
    this.addTimer(
      setTimeout(() => {
        if (!this.shuttingDown && !this.terminal) void this.spawnDsh();
      }, delay),
    );
  }

  bridgeArgs() {
    const args = [
      '--hub',
      this.config.hubUrl,
      '--device-id',
      this.config.deviceId,
      '--name',
      this.config.name,
      '--agent-status-file',
      this.config.paths.stateFile,
      '--capabilities-file',
      this.config.paths.capabilitiesFile,
      '--direct-listen',
      this.config.directListen,
    ];
    if (this.config.hubToken) args.push('--hub-token-stdin');
    args.push('--dsh-url-stdin');
    return args;
  }

  async spawnBridge() {
    if (this.shuttingDown || this.terminal || this.bridgeChild) return;
    if (!this.dshUrl) return;
    const child = spawn(process.execPath, [BRIDGE_PATH, ...this.bridgeArgs()], {
      env: this.childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.bridgeChild = child;
    this.bridgePid = child.pid ?? null;
    child.stdin.on('error', () => {});
    const lines = [];
    if (this.config.hubToken) lines.push(this.config.hubToken);
    lines.push(this.dshUrl);
    try {
      child.stdin.write(`${lines.join('\n')}\n`);
      child.stdin.end();
    } catch (_) {}
    child.stdout.on('data', (chunk) => {
      this.logChildLines('bridge:', chunk, (line) => log(line));
    });
    child.stderr.on('data', (chunk) => {
      this.logChildLines('bridge:', chunk, (line) => logError(line));
    });
    child.on('error', (error) => {
      if (this.bridgeChild !== child) return;
      logError(`bridge spawn error: ${sanitizeError(error?.message)}`);
    });
    child.on('exit', (code, signal) => {
      void this.handleBridgeExit(child, code, signal);
    });
    this.bridgeStableTimer = this.addTimer(
      setTimeout(() => {
        this.bridgeStableTimer = null;
        this.bridgeFailures = 0;
      }, CHILD_STABLE_MS),
    );
    this.setState('managed', null);
    log(`bridge started (pid ${child.pid}) for device ${this.config.deviceId}`);
  }

  async stopBridge() {
    const child = this.bridgeChild;
    if (!child) return;
    this.expectedBridgeStop = child;
    this.bridgeChild = null;
    this.bridgePid = null;
    this.clearTimer(this.bridgeStableTimer);
    this.bridgeStableTimer = null;
    try {
      child.kill('SIGTERM');
    } catch (_) {}
    await waitForExit(child, 3000);
    try {
      child.kill('SIGKILL');
    } catch (_) {}
  }

  async handleBridgeExit(child, code, signal) {
    if (this.expectedBridgeStop === child) {
      this.expectedBridgeStop = null;
      return;
    }
    if (this.bridgeChild !== child) return;
    this.bridgeChild = null;
    this.bridgePid = null;
    this.clearTimer(this.bridgeStableTimer);
    this.bridgeStableTimer = null;
    if (this.shuttingDown) return;
    if (!this.dshChild || !this.dshUrl) return; // DSH is restarting; bridge will be respawned with it.
    this.bridgeFailures += 1;
    const delay = [1000, 2000, 4000][Math.min(this.bridgeFailures - 1, 2)];
    const reason = `bridge exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''}); restarting in ${delay}ms`;
    log(reason);
    this.setState('starting', reason);
    const expectedDsh = this.dshChild;
    this.addTimer(
      setTimeout(() => {
        if (!this.shuttingDown && !this.terminal && this.dshChild === expectedDsh && this.dshUrl && !this.bridgeChild) {
          void this.spawnBridge();
        }
      }, delay),
    );
  }

  async shutdown(code = 0) {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.clearTimer(this.probeTimer);
    this.probeTimer = null;
    this.clearTimer(this.dshMissingTimer);
    this.dshMissingTimer = null;
    for (const timer of [...this.timers]) this.clearTimer(timer);
    const dsh = this.dshChild;
    this.expectedDshStop = dsh;
    await this.stopBridge();
    if (dsh) {
      try {
        dsh.kill('SIGTERM');
      } catch (_) {}
      await waitForExit(dsh, 3000);
      try {
        dsh.kill('SIGKILL');
      } catch (_) {}
    }
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    if (this.config.mode === 'managed') {
      // Preserve a terminal `error` state on shutdown; a clean stop otherwise reports dsh_missing.
      if (this.state !== 'error') {
        this.state = 'dsh_missing';
        this.since = nowSec();
        this.lastError = null;
      }
      this.bridgePid = null;
      this.dshPid = null;
      this.dshPort = null;
      this.writeState();
    }
    log('stopped');
    process.exit(code);
  }

  async runExternalSupervisor() {
    const tick = async () => {
      if (this.shuttingDown) return;
      const result = await this.probeExternalOnce();
      const nextState = result.found ? 'external_detected' : 'dsh_missing';
      const changed =
        result.found !== this.externalDetected ||
        result.port !== this.externalPort ||
        nextState !== this.state;
      this.externalDetected = result.found;
      this.externalPort = result.port;
      this.dshPort = result.found ? result.port : null;
      if (changed) this.setState(nextState, null);
    };
    await tick();
    this.probeTimer = this.addTimer(setInterval(() => void tick(), EXTERNAL_PROBE_INTERVAL_MS));
  }

  async run() {
    if (this.shuttingDown) return;
    if (this.config.mode === 'managed') {
      await this.startManaged();
    } else {
      await this.runExternalSupervisor();
    }
    // SIGINT/SIGTERM handlers are installed in main() before any child can be spawned, so a signal
    // arriving during the startup window still runs the idempotent shutdown (no orphaned children).
    // Keep alive while children/timers exist; exit naturally only in external --once (not here).
    await new Promise(() => {});
  }
}

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('exit', finish);
    child.once('close', finish);
    child.once('error', finish);
    setTimeout(finish, timeoutMs);
  });
}

async function runOnce(args) {
  const paths = pathsFor(args);
  const ports = new Set();
  // `--once` is a probe-only diagnostic; hub credentials are not required. When no config exists
  // (and --config was not forced), still probe --external-port or the default 3080.
  try {
    const config = await loadConfig(args);
    ports.add(config.externalPort);
    if (config.port) ports.add(config.port);
  } catch (error) {
    if (args.config) throw error;
    ports.add(args.externalPort ?? DEFAULT_EXTERNAL_PORT);
  }
  if (args.externalPort) ports.add(args.externalPort);
  let detected = false;
  let detectedPort = null;
  for (const candidate of ports) {
    try {
      const response = await fetch(`http://127.0.0.1:${candidate}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(800),
      });
      if (EXTERNAL_PORTS.has(response.status)) {
        detected = true;
        detectedPort = candidate;
        break;
      }
    } catch (_) {}
  }
  const document = {
    state: detected ? 'external_detected' : 'dsh_missing',
    mode: 'external',
    pid: null,
    dshPid: null,
    port: detectedPort,
    since: nowSec(),
    lastError: null,
    version: AGENT_VERSION,
    externalDetected: detected,
    externalPort: detectedPort,
    updated_at: nowSec(),
  };
  writeFile0600(paths.stateFile, `${JSON.stringify(document, null, 2)}\n`);
  console.log(JSON.stringify(document));
  return 0;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    logError(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  if (args.initConfig) {
    try {
      process.exit(writeInitConfig(args));
    } catch (error) {
      logError(`cannot write config: ${sanitizeError(error?.message)}`);
      process.exit(1);
    }
  }
  // Install SIGINT/SIGTERM handling before loading config or spawning any child: a signal in the
  // startup window must never leave an orphaned DSH/bridge behind. Before the host exists no child
  // has been spawned, so exiting immediately is safe; afterwards shutdown is idempotent and cleans
  // up all children/timers.
  let activeHost = null;
  const onSignal = () => {
    if (activeHost) {
      void activeHost.shutdown(0);
      return;
    }
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (args.status) {
    const paths = pathsFor(args);
    if (!existsSync(paths.stateFile)) {
      logError(`no state file at ${paths.stateFile}`);
      process.exit(1);
    }
    try {
      const text = readFileSync(paths.stateFile, 'utf8');
      JSON.parse(text);
      process.stdout.write(redact(text));
      process.exit(0);
    } catch (error) {
      logError(`cannot read state file: ${sanitizeError(error?.message)}`);
      process.exit(1);
    }
  }
  if (args.once) {
    try {
      process.exit(await runOnce(args));
    } catch (error) {
      logError(error instanceof Error ? error.message : String(error));
      process.exit(2);
    }
  }
  let config;
  try {
    config = await loadConfig(args);
  } catch (error) {
    logError(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  for (const path of [config.paths.config, config.paths.clientConfig]) {
    try {
      if (existsSync(path) && (statSync(path).mode & 0o077)) {
        logError(`warning: ${path} is accessible by other users; chmod 600 recommended`);
      }
    } catch (_) {}
  }
  log(`starting ${AGENT_VERSION} mode=${config.mode} device=${config.deviceId} config=${config.source || config.paths.config}`);
  const host = new AgentHost(config, args);
  activeHost = host;
  process.on('uncaughtException', (error) => {
    logError(`uncaught: ${sanitizeError(error?.message)}`);
    void host.shutdown(1);
  });
  process.on('unhandledRejection', (error) => {
    logError(`unhandled: ${sanitizeError(error?.message)}`);
  });
  await host.run();
}

main().catch((error) => {
  logError(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
