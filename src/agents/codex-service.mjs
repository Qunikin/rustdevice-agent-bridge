// Codex service: availability probe + cwd resolution + the single-job runner, shared by the
// direct listener and the hub relay. Availability is re-probed in the background so the page can
// reflect a Codex binary that appears/disappears after the bridge started.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { probeCodex, DEFAULT_CODEX_BIN } from './codex-probe.mjs';
import { CodexRunner, DEFAULT_CODEX_CWD, DEFAULT_CODEX_TIMEOUT_MS } from './codex-runner.mjs';

export const CODEX_REFRESH_MS = 10000;

// Default is `/home/qunikin` per the 0.5.3 contract; on hosts where that directory does not exist
// the default silently falls back to the current user's home. An explicit --codex-cwd that is
// not an existing directory is a startup error.
export function resolveCodexCwd(raw) {
  const explicit = raw !== undefined && raw !== null && String(raw).trim() !== '';
  const candidate = explicit ? String(raw).trim() : DEFAULT_CODEX_CWD;
  try {
    if (statSync(candidate).isDirectory()) return candidate;
  } catch (_) {}
  if (explicit) throw new Error(`--codex-cwd is not an existing directory: ${candidate}`);
  return homedir();
}

export class CodexService {
  constructor({
    enabled = true,
    bin = DEFAULT_CODEX_BIN,
    cwd = null,
    timeoutMs = DEFAULT_CODEX_TIMEOUT_MS,
    ids = ['dsh'],
  } = {}) {
    this.enabled = enabled === true;
    this.bin = typeof bin === 'string' && bin.trim() ? bin.trim() : DEFAULT_CODEX_BIN;
    this.cwd = resolveCodexCwd(cwd);
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CODEX_TIMEOUT_MS;
    this.ids = [...ids];
    this.available = false;
    this.version = null;
    this.probeError = null;
    this.probedAt = null;
    this.refreshTimer = null;
    this.runner = this.enabled ? new CodexRunner({ bin: this.bin, cwd: this.cwd, timeoutMs: this.timeoutMs }) : null;
  }

  async probe() {
    if (!this.enabled) {
      this.available = false;
      this.version = null;
      return { available: false, version: null, error: 'disabled' };
    }
    const result = await probeCodex(this.bin);
    this.available = result.available === true;
    this.version = result.version ?? null;
    this.probeError = this.available ? null : (result.error ?? 'unavailable');
    this.probedAt = Date.now();
    return result;
  }

  startAutoRefresh(intervalMs = CODEX_REFRESH_MS) {
    if (this.refreshTimer || !this.enabled) return;
    this.refreshTimer = setInterval(() => {
      void this.probe();
    }, intervalMs);
    this.refreshTimer.unref?.();
  }

  info() {
    return {
      enabled: this.enabled,
      available: this.enabled && this.available,
      version: this.version,
      bin: this.bin,
      cwd: this.cwd,
      timeoutSec: Math.round(this.timeoutMs / 1000),
    };
  }

  status(offset) {
    return {
      ok: true,
      codex: this.info(),
      job: this.enabled && this.runner ? this.runner.snapshot(offset) : null,
    };
  }

  run(prompt) {
    if (!this.enabled) return { ok: false, error: 'codex_disabled' };
    if (!this.available) return { ok: false, error: 'codex_unavailable' };
    return this.runner.start(prompt);
  }

  stop() {
    if (!this.enabled || !this.runner) {
      return { ok: true, running: false, stopRequested: false, jobId: null, state: 'idle' };
    }
    return this.runner.stop();
  }

  subscribe(listener) {
    return this.runner ? this.runner.subscribe(listener) : () => {};
  }

  dispose() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.runner?.dispose();
  }
}
