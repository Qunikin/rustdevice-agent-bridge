// Agent-host constants shared by the CLI, config loader, external probe and supervisor.
export const AGENT_VERSION = '0.5.0-agent';
export const DEFAULT_HUB_URL = 'http://127.0.0.1:21122';
export const DEFAULT_EXTERNAL_PORT = 3080;
export const EXTERNAL_PROBE_INTERVAL_MS = 2000;
export const DSH_START_TIMEOUT_MS = 60000;
export const DSH_MISSING_RETRY_MS = 10000;
export const DSH_MISSING_LOG_MS = 60000;
export const CHILD_STABLE_MS = 30000;
export const MAX_ERROR_CHARS = 512;
export const EXTERNAL_PORTS = new Set([200, 302, 303, 401, 403]);
