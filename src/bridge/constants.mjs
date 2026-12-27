// Bridge constants shared by the CLI, agent-status mapping, auth and hub relay.
export const VERSION = '0.4.0';
export const WS_OPEN_TIMEOUT_MS = 10000;
export const AGENT_POLL_MS = 1000;
export const AGENT_STATES = new Set(['managed', 'starting', 'external_detected', 'dsh_missing', 'error']);
export const AGENT_MODES = new Set(['managed', 'external']);
export const SENSITIVE_TEXT = /token[=:]|bearer\s|:\/\//i;
export const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
