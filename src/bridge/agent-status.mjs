// Maps non-sensitive agent-host state and host capabilities to `agent_status` payloads.
import { readFileSync } from 'node:fs';
import {
  AGENT_MODES,
  AGENT_STATES,
  SENSITIVE_TEXT,
  VERSION,
} from './constants.mjs';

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
export function mapAgentStatus(raw) {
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

// Reads and maps the agent-host state file (null when absent/invalid), used to derive the
// advertised DSH agent state (managed|external|offline).
export function readAgentStatus(path) {
  return mapAgentStatus(readJsonFile(path));
}

export function buildAgentStatusPayload(args) {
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
