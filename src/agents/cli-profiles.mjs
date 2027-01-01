// CLI agent profiles: how the bridge runs a headless CLI agent as chat sessions.
//
// Each profile names the advertised agent id/path and the CLI process that hosts its sessions.
// Codex runs its JSON-RPC `app-server` (one process per session, see codex-app-server.mjs).
// More CLI agents plug in here (profile + session driver); the session store, service and HTTP
// layer are agent-agnostic.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_CODEX_CWD, DEFAULT_CODEX_TIMEOUT_MS } from './codex-runner.mjs';

export const CLI_AGENT_DEFS = [
  { id: 'codex', name: 'Codex', kind: 'codex', path: 'codex/', driver: 'codex-app-server' },
];

// Paths matched by the generic agent router (`/<segment>/api/...`).
export function cliAgentPaths() {
  return CLI_AGENT_DEFS.map((def) => def.path).filter((path) => typeof path === 'string' && path);
}

// Default `/home/qunikin` (0.5.3 contract) with a home fallback; an explicit invalid directory
// is a startup error, exactly like the previous Codex runner cwd handling.
export function resolveCliCwd(raw) {
  const explicit = raw !== undefined && raw !== null && String(raw).trim() !== '';
  const candidate = explicit ? String(raw).trim() : DEFAULT_CODEX_CWD;
  try {
    if (statSync(candidate).isDirectory()) return candidate;
  } catch (_) {}
  if (explicit) throw new Error(`--codex-cwd is not an existing directory: ${candidate}`);
  return homedir();
}

export function buildCliProfiles(args = {}, ids = null) {
  const wanted = Array.isArray(ids) ? ids : CLI_AGENT_DEFS.map((def) => def.id);
  const profiles = [];
  for (const def of CLI_AGENT_DEFS) {
    if (!wanted.includes(def.id)) continue;
    if (def.id === 'codex') {
      const timeoutSec = Number.isInteger(args.codexTimeoutSec) && args.codexTimeoutSec > 0
        ? args.codexTimeoutSec
        : DEFAULT_CODEX_TIMEOUT_MS / 1000;
      profiles.push({
        ...def,
        command: typeof args.codexBin === 'string' && args.codexBin.trim() ? args.codexBin.trim() : 'codex',
        args: ['app-server'],
        cwd: resolveCliCwd(args.codexCwd),
        timeoutMs: timeoutSec * 1000,
      });
    }
  }
  return profiles;
}

// Session records live beside the agent state file (same per-run state directory) unless
// --sessions-file overrides it.
export function defaultSessionsFile(args = {}, env = process.env) {
  if (typeof args.sessionsFile === 'string' && args.sessionsFile.trim()) return args.sessionsFile.trim();
  if (typeof args.agentStatusFile === 'string' && args.agentStatusFile.trim()) {
    return join(dirname(args.agentStatusFile.trim()), 'agent-sessions.json');
  }
  const stateHome = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(stateHome, 'rustdevice', 'agent-sessions.json');
}
