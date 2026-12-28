// Codex CLI availability probe shared by agent-host and bridge: `spawn(codex --version)` with a
// short timeout. Never throws and never logs the environment; only a short version line is kept.
import { spawn } from 'node:child_process';
import process from 'node:process';

export const DEFAULT_CODEX_BIN = 'codex';
export const CODEX_PROBE_TIMEOUT_MS = 2500;

function cleanVersion(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean) ?? '';
  const safe = line.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return safe ? safe.slice(0, 64) : null;
}

export function probeCodex(bin = DEFAULT_CODEX_BIN, { timeoutMs = CODEX_PROBE_TIMEOUT_MS } = {}) {
  const command = typeof bin === 'string' && bin.trim() ? bin.trim() : DEFAULT_CODEX_BIN;
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    let text = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill('SIGKILL');
      } catch (_) {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ available: false, version: null, error: 'timeout' }), timeoutMs);
    timer.unref?.();
    try {
      child = spawn(command, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    } catch (error) {
      finish({ available: false, version: null, error: error?.code || 'spawn' });
      return;
    }
    child.stdout.on('data', (chunk) => {
      if (text.length < 512) text += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (text.length < 512) text += chunk.toString();
    });
    child.on('error', (error) => finish({ available: false, version: null, error: error?.code || 'error' }));
    child.on('close', (code) => {
      const version = cleanVersion(text);
      finish({ available: code === 0 && Boolean(version), version: code === 0 ? version : null, error: code === 0 ? null : `exit ${code}` });
    });
  });
}
