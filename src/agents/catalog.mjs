// Multi-agent catalog shared by agent-host and bridge: agent definitions, `--agents` parsing,
// DSH host-state → agent-state mapping, strict validation mirroring the hub `register` contract,
// and the published agents list.
//
// Agents are advertised in `register.agents`:
//   { id, name, kind, state, path }
// - id/kind/state: [a-z0-9_-]{1,16}, unique ids, at most 8 entries
// - name: 1..32 chars, no control chars or path separators
// - path: "" (DSH UI at the relay root) or "<segment>/" (Codex at /dsh/<id>/codex/)
export const AGENT_IDS = ['dsh', 'codex'];
export const MAX_AGENTS = 8;
export const AGENT_ID_RE = /^[a-z0-9_-]{1,16}$/;
export const AGENT_PATH_RE = /^(?:[a-z0-9_-]{1,24}\/)?$/;
export const AGENT_NAME_MAX = 32;
const NAME_FORBIDDEN = /[\u0000-\u001f\u007f/\\]/;
export const DSH_STATES = new Set(['managed', 'external', 'offline']);
export const CODEX_STATES = new Set(['available', 'unavailable']);

export const AGENT_DEFS = [
  { id: 'dsh', name: 'DeepSeek Harness', kind: 'dsh', path: '' },
  { id: 'codex', name: 'Codex', kind: 'codex', path: 'codex/' },
];

// `--agents auto|dsh,codex|dsh` (default auto). auto/dsh,codex both advertise dsh+codex; the
// Codex entry stays listed even when the binary is missing (state "unavailable") so a controller
// can show it as unavailable; only `--agents dsh` / `--no-codex` removes it.
export function parseAgentsSpec(raw, { noCodex = false } = {}) {
  const value = raw === undefined || raw === null || String(raw).trim() === '' ? 'auto' : String(raw).trim();
  if (noCodex) {
    if (value !== 'auto' && value !== 'dsh' && value !== 'dsh,codex' && value !== 'codex,dsh') {
      throw new Error('--agents must be auto, dsh or dsh,codex');
    }
    return ['dsh'];
  }
  if (value === 'auto') return [...AGENT_IDS];
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0 || parts.some((part) => !AGENT_IDS.includes(part))) {
    throw new Error('--agents must be auto, dsh or dsh,codex');
  }
  const unique = new Set(parts);
  if (!unique.has('dsh')) throw new Error('--agents must include dsh');
  return AGENT_IDS.filter((id) => unique.has(id));
}

// Maps the agent-host state (`starting|managed|external_detected|dsh_missing|error`) to the
// advertised DSH agent state (`managed|external|offline`). null/unknown (no state file yet) falls
// back to the transport the bridge itself uses: spawned DSH = managed, external URL = external.
export function dshStateFromHostState(state, { spawnDsh = false } = {}) {
  if (state === 'managed' || state === 'starting') return 'managed';
  if (state === 'external_detected') return 'external';
  if (state === 'dsh_missing' || state === 'error') return 'offline';
  return spawnDsh ? 'managed' : 'external';
}

// Strict validator matching the hub's register validation. Returns a clean list or null so a
// malformed report is ignored as a whole instead of being partially trusted.
export function validateAgents(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_AGENTS) return null;
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { id, name, kind, state, path } = item;
    if (typeof id !== 'string' || !AGENT_ID_RE.test(id) || seen.has(id)) return null;
    if (typeof kind !== 'string' || !AGENT_ID_RE.test(kind)) return null;
    if (typeof state !== 'string' || !AGENT_ID_RE.test(state)) return null;
    if (typeof name !== 'string' || name.length < 1 || name.length > AGENT_NAME_MAX ||
      !name.trim() || NAME_FORBIDDEN.test(name)) return null;
    if (typeof path !== 'string' || !AGENT_PATH_RE.test(path)) return null;
    seen.add(id);
    out.push({ id, name, kind, state, path });
  }
  return out;
}

// Decides which agents a bridge instance advertises: the catalog passed by agent-host (or the
// default dsh+codex) minus Codex when --no-codex is set. The relay root is always DSH.
export function resolveBridgeAgentIds(args = {}) {
  let ids;
  if (Array.isArray(args.agentsCatalog) && args.agentsCatalog.length) {
    ids = AGENT_IDS.filter((id) => args.agentsCatalog.some((agent) => agent.id === id));
  } else {
    ids = [...AGENT_IDS];
  }
  if (args.noCodex) ids = ids.filter((id) => id !== 'codex');
  if (!ids.includes('dsh')) ids.unshift('dsh');
  return ids;
}

// Builds the ordered agents list for the given enabled ids. Unknown ids are skipped; a DSH entry
// always gets a valid state (managed/external/offline) and Codex available/unavailable.
export function buildAgents({ ids = AGENT_IDS, dshState = 'managed', codexAvailable = false } = {}) {
  const list = [];
  for (const id of ids) {
    const def = AGENT_DEFS.find((entry) => entry.id === id);
    if (!def) continue;
    if (id === 'dsh') {
      list.push({ ...def, state: DSH_STATES.has(dshState) ? dshState : 'offline' });
    } else {
      list.push({ ...def, state: codexAvailable ? 'available' : 'unavailable' });
    }
  }
  return list.slice(0, MAX_AGENTS);
}

// `register` message with the optional `agents` list (and the unchanged direct field). Agents are
// omitted if they somehow fail validation; `direct: null` is still sent to clear old values.
export function buildRegisterPayload({ direct = null, agents = null } = {}) {
  const message = { type: 'register', direct };
  const valid = validateAgents(agents);
  if (valid) message.agents = valid;
  return message;
}
