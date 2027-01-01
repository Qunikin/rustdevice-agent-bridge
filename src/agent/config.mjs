// Agent-host configuration: XDG paths, read-only RustDevice_local.toml fallback, validation,
// secret stdin input and the 0600 `--init-config` template.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import {
  DEFAULT_EXTERNAL_PORT,
  DEFAULT_HUB_URL,
  DSH_MISSING_RETRY_MS,
} from './constants.mjs';
import { writeFile0600 } from './fs.mjs';
import { addSecret, logError, safeHostname } from './log.mjs';
import { parseAgentsSpec } from '../agents/catalog.mjs';
import { DEFAULT_CODEX_CWD } from '../agents/codex-runner.mjs';

export function pathsFor(args) {
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const xdgState = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const configDir = join(xdgConfig, 'rustdevice');
  const stateDir = join(xdgState, 'rustdevice');
  return {
    config: args.config || join(configDir, 'dsh-agent.json'),
    clientConfig: join(configDir, 'RustDevice_local.toml'),
    clientKeyConfig: join(configDir, 'RustDevice2.toml'),
    stateFile: args.stateFile || join(stateDir, 'dsh-agent-state.json'),
    capabilitiesFile:
      args.capabilitiesFile ||
      process.env.RUSTDEVICE_HOST_CAPABILITIES_FILE ||
      join(stateDir, 'host-capabilities.json'),
    hostScript:
      args.hostScript ||
      process.env.RUSTDEVICE_HOST_SCRIPT ||
      '/usr/share/rustdevice/scripts/rustdevice-extended-display.py',
  };
}

// Read the string options under `[options]` from a RustDevice TOML config, read-only. Both
// RustDevice_local.toml (client-local options) and RustDevice2.toml (deployment options such as
// the RustDesk server public key) use this shape. Only the keys we need are consumed.
export function readTomlOptions(path) {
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
    const match = /^("?)([A-Za-z0-9_.-]+)\1\s*=\s*(['"])(.*)\3\s*$/.exec(line);
    if (!match) continue;
    result[match[2]] = match[4];
  }
  return result;
}

function hostOf(raw) {
  const value = String(raw ?? '').trim();
  if (!value || /\s/.test(value)) return '';
  const candidate = value.includes('://') ? value : `http://${value}`;
  try {
    let host = new URL(candidate).hostname;
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    return host;
  } catch (_) {
    return '';
  }
}

// Same derivation as the RustDevice client: the hub is the ID/relay server host on port 2120.
// Only the host is used; an explicit port in the server option is the RustDesk server port.
export function hubFromServer(raw) {
  const host = hostOf(raw);
  if (!host) return '';
  const urlHost = host.includes(':') ? `[${host}]` : host;
  return `http://${urlHost}:2120`;
}

function normalizeLegacyHub(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return '';
  if (!value.includes('://')) value = `http://${value}`;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return '';
    // 0.5.9 moved the hub from 21122 to 2120; migrate a stale stored hub URL like the client.
    if (url.port === '21122') url.port = '2120';
    return url.toString().replace(/\/+$/, '');
  } catch (_) {
    return '';
  }
}

// Read-only derivation of the host connection from the RustDevice client's own configuration:
// hub URL from the ID/relay server option (legacy rustdevice-dsh-hub only as a fallback), and the
// hub credential from rustdevice-dsh-token when present, otherwise the RustDesk server `key`
// (which the hub accepts as an alternate Bearer). Never prints or returns the key to logs.
export function readClientConnection(paths) {
  const local = readTomlOptions(paths.clientConfig);
  const deployment = readTomlOptions(
    paths.clientKeyConfig || join(dirname(paths.clientConfig), 'RustDevice2.toml'),
  );
  const serverBase =
    local['rustdevice-server-base'] ||
    local['custom-rendezvous-server'] ||
    deployment['custom-rendezvous-server'] ||
    local['relay-server'] ||
    deployment['relay-server'] ||
    '';
  let hubUrl = hubFromServer(serverBase);
  if (!hubUrl) {
    hubUrl = normalizeLegacyHub(
      local['rustdevice-dsh-hub'] || deployment['rustdevice-dsh-hub'] || '',
    );
  }
  const explicitToken = String(
    local['rustdevice-dsh-token'] || deployment['rustdevice-dsh-token'] || '',
  ).trim();
  const serverKey = String(local.key || deployment.key || '').trim();
  const hubToken = explicitToken || serverKey;
  return {
    hubUrl,
    hubToken,
    serverKey,
    tokenSource: explicitToken ? 'explicit-token' : serverKey ? 'rustdesk-key' : 'none',
  };
}

// Local device id reported by the RustDevice core. `rustdevice --get-id` talks to the running
// service; if the binary is missing or the service is not up yet, fall back to the hostname.
export function readRustDeviceId() {
  const bin = process.env.RUSTDEVICE_BIN || 'rustdevice';
  try {
    const result = spawnSync(bin, ['--get-id'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (result.error || result.status !== 0) return '';
    const line =
      String(result.stdout || '')
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(Boolean)
        .pop() || '';
    if (!line || line.length > 128 || /[\s\p{Cc}]/u.test(line)) return '';
    return line;
  } catch (_) {
    return '';
  }
}

export function autoDeviceName() {
  const override = String(process.env.RUSTDEVICE_AGENT_NAME || '').trim();
  if (override && override.length <= 128) return override;
  return safeHostname();
}

const AUTO_CONFIG_TEMPLATE = {
  port: null,
  mode: 'managed',
  dshCommand: 'dsh',
  dshHome: null,
  directListen: 'auto',
  externalPort: DEFAULT_EXTERNAL_PORT,
  dshRetryMs: DSH_MISSING_RETRY_MS,
  agents: 'auto',
  codexBin: 'codex',
  codexCwd: null,
};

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

// `--agents auto|dsh,codex|dsh` (default auto) / `--no-codex`; auto and dsh,codex both advertise
// dsh+codex (Codex reports available/unavailable from probing), dsh is DSH only.
function resolveAgentIds(args, raw) {
  const spec = args.noCodex
    ? 'dsh'
    : String(args.agents ?? raw.agents ?? 'auto').trim() || 'auto';
  const agentIds = parseAgentsSpec(spec, { noCodex: args.noCodex === true });
  return { agentIds, agentsSpec: spec };
}

// Codex binary + working directory. The default cwd is /home/qunikin (0.5.3 contract); an explicit
// --codex-cwd/codexBin value is validated, while an absent default falls back to the user home.
function resolveCodexOptions(args, raw) {
  if (raw.codexBin !== undefined && raw.codexBin !== null && typeof raw.codexBin !== 'string') {
    throw new Error('codexBin must be a string');
  }
  const bin = String(args.codexBin ?? raw.codexBin ?? 'codex').trim() || 'codex';
  if (/[\u0000-\u001f\u007f]/.test(bin)) throw new Error('codexBin must not contain control characters');
  const rawCwd = args.codexCwd ?? raw.codexCwd ?? null;
  let cwd;
  if (rawCwd !== null && rawCwd !== undefined && String(rawCwd).trim() !== '') {
    cwd = String(rawCwd).trim();
    let isDir = false;
    try {
      isDir = statSync(cwd).isDirectory();
    } catch (_) {}
    if (!isDir) throw new Error('codexCwd must be an existing directory');
  } else {
    cwd = DEFAULT_CODEX_CWD;
    try {
      if (!statSync(cwd).isDirectory()) cwd = homedir();
    } catch (_) {
      cwd = homedir();
    }
  }
  return { codexBin: bin, codexCwd: cwd };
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

export async function loadConfig(args) {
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
    // Read-only fallback for hosts that have not generated an agent config yet: derive the
    // connection from the RustDevice client options (server base + RustDesk key).
    const fallback = readClientConnection(paths);
    if (fallback.hubUrl) {
      raw = {
        hubUrl: fallback.hubUrl,
        hubToken: fallback.hubToken ?? '',
        deviceId: readRustDeviceId() || safeHostname(),
        name: autoDeviceName(),
      };
      source = `RustDevice client options (${paths.clientConfig}, ${paths.clientKeyConfig})`;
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
  const { agentIds, agentsSpec } = resolveAgentIds(args, raw);
  const { codexBin, codexCwd } = resolveCodexOptions(args, raw);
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
    agentsSpec,
    agentIds,
    codexBin,
    codexCwd,
    hostScript: paths.hostScript,
  };
}

// `--auto-config`: create the agent config from the RustDevice client options, or refresh the
// non-secret connection fields of a config this command generated earlier. A config without
// `autoGenerated: true` is never overwritten (existing manual/host-specific configuration stays).
// Returns a process exit code; secrets are never printed.
export function writeAutoConfig(args = {}) {
  const paths = pathsFor(args);
  const connection = readClientConnection(paths);
  addSecret(connection.hubToken);
  const deviceId = readRustDeviceId() || safeHostname();
  const name = autoDeviceName();
  if (existsSync(paths.config)) {
    let existing;
    try {
      existing = JSON.parse(readFileSync(paths.config, 'utf8'));
    } catch (error) {
      logError(`cannot read config ${paths.config}: ${error instanceof Error ? error.message : 'invalid JSON'}`);
      return 1;
    }
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      logError(`cannot use config ${paths.config}: expected a JSON object`);
      return 1;
    }
    if (existing.autoGenerated !== true) {
      console.log(`config already exists: ${paths.config} (left unchanged)`);
      return 0;
    }
    let changed = false;
    for (const [key, value] of [
      ['hubUrl', connection.hubUrl],
      ['hubToken', connection.hubToken],
      ['deviceId', deviceId],
      ['name', name],
    ]) {
      if (value && existing[key] !== value) {
        existing[key] = value;
        changed = true;
      }
    }
    if (!changed) {
      console.log(`auto config up to date: ${paths.config}`);
      return 0;
    }
    writeFile0600(paths.config, `${JSON.stringify(existing, null, 2)}\n`);
    console.log(
      `auto config refreshed (0600): ${paths.config} hub=${existing.hubUrl} device=${existing.deviceId} token=${connection.tokenSource}`,
    );
    return 0;
  }
  if (!connection.hubUrl) {
    logError(
      'cannot auto-configure: no RustDevice ID/relay server found; configure the RustDevice server address first',
    );
    return 1;
  }
  const config = {
    hubUrl: connection.hubUrl,
    hubToken: connection.hubToken,
    deviceId,
    name,
    ...AUTO_CONFIG_TEMPLATE,
    autoGenerated: true,
  };
  writeFile0600(paths.config, `${JSON.stringify(config, null, 2)}\n`);
  console.log(
    `auto config written (0600): ${paths.config} hub=${config.hubUrl} device=${deviceId} token=${connection.tokenSource}`,
  );
  if (connection.tokenSource === 'none') {
    logError('warning: no RustDesk server key found; the hub may require an explicit token');
  }
  return 0;
}

export function writeInitConfig(args) {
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
    agents: 'auto',
    codexBin: 'codex',
    codexCwd: null,
  };
  writeFile0600(paths.config, `${JSON.stringify(template, null, 2)}\n`);
  console.log(`config template written (0600): ${paths.config}`);
  console.log('Edit hubUrl, hubToken (or reuse RustDevice_local.toml fallback), deviceId and name. Tokens are never printed.');
  return 0;
}
