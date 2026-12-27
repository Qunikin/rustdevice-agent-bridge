// Agent-host logging and error sanitization. The secret registry collects the hub token and the
// DSH launch URL/token; redact() scrubs them (and URL/Bearer/cookie shapes) from every log line,
// state error and `--status` output.
import { hostname } from 'node:os';
import { MAX_ERROR_CHARS } from './constants.mjs';

const SECRETS = [];
export function addSecret(value) {
  if (typeof value === 'string' && value.length >= 6 && !SECRETS.includes(value)) {
    SECRETS.push(value);
  }
}
export function redact(text) {
  let out = String(text ?? '');
  for (const secret of SECRETS) out = out.split(secret).join('<redacted>');
  out = out.replace(/([?&]token=)[^&\s"'#]+/gi, '$1<redacted>');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1<redacted>');
  out = out.replace(/(dsh-auth-[A-Za-z0-9_-]+=)[^;\s"']+/gi, '$1<redacted>');
  return out;
}
export function log(message) {
  console.log(`[agent-host] ${redact(message)}`);
}
export function logError(message) {
  console.error(`[agent-host] ${redact(message)}`);
}
export function sanitizeError(value) {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  return redact(raw).slice(0, MAX_ERROR_CHARS) || 'unknown error';
}
export function nowSec() {
  return Math.floor(Date.now() / 1000);
}
export function safeHostname() {
  try {
    return hostname() || 'rustdevice-dsh';
  } catch (_) {
    return 'rustdevice-dsh';
  }
}
