// Agent-host configuration: XDG paths, read-only RustDevice_local.toml fallback, validation,
// secret stdin input and the 0600 `--init-config` template.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
