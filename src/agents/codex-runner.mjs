// Single-job Codex runner: spawns `codex exec` (non-interactive, default safety policy — never
// --dangerously-bypass-approvals-and-sandbox), streams stdout/stderr as ordered chunks that can
// be replayed from a byte offset, supports stop and a bounded timeout, and keeps one job at a time.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { sanitizedChildEnv } from '../lib/env.mjs';

export const DEFAULT_CODEX_CWD = '/home/qunikin';
export const DEFAULT_CODEX_TIMEOUT_MS = 180000;
export const MAX_CODEX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_PROMPT_CHARS = 32000;
export const KILL_GRACE_MS = 3000;
export const CODEX_EXEC_ARGS = ['exec', '--skip-git-repo-check', '-C', '<cwd>', '--color', 'never', '-'];

// Truncate a string to at most maxBytes of UTF-8 without cutting a multi-byte code point.
export function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), bytes: buffer.length };
  let end = Math.max(0, Math.floor(maxBytes));
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return { text: buffer.subarray(0, end).toString('utf8'), bytes: end };
}

export class CodexRunner {
  constructor({
    bin = 'codex',
    cwd = DEFAULT_CODEX_CWD,
    timeoutMs = DEFAULT_CODEX_TIMEOUT_MS,
    maxOutputBytes = MAX_CODEX_OUTPUT_BYTES,
    env = process.env,
    spawnImpl = spawn,
  } = {}) {
    this.bin = bin || 'codex';
    this.cwd = cwd || DEFAULT_CODEX_CWD;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CODEX_TIMEOUT_MS;
    this.maxOutputBytes = Number.isFinite(maxOutputBytes) && maxOutputBytes > 0 ? maxOutputBytes : MAX_CODEX_OUTPUT_BYTES;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.job = null;
    this.listeners = new Set();
    this.disposed = false;
  }

  get running() {
    return this.job?.state === 'running';
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (_) {}
    }
  }

  args() {
    // Prompt is passed on stdin (`-`), never argv: it does not appear in the process list and can
    // start with `-` without being parsed as a flag.
    return ['exec', '--skip-git-repo-check', '-C', this.cwd, '--color', 'never', '-'];
  }

  start(prompt) {
    if (this.disposed) return { ok: false, error: 'runner_disposed' };
    const current = this.job;
    if (current && current.state === 'running') {
      return { ok: false, busy: true, error: 'busy', jobId: current.id, state: 'running' };
    }
    const text = typeof prompt === 'string' ? prompt : '';
    if (!text.trim()) return { ok: false, error: 'empty_prompt' };
    if ([...text].length > MAX_PROMPT_CHARS) return { ok: false, error: 'prompt_too_long' };
    const job = {
      id: `codex-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      state: 'running',
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      error: null,
      truncated: false,
      chunks: [],
      byteEnd: 0,
      seq: 0,
      stopRequested: false,
      timedOut: false,
      finished: false,
      child: null,
      timer: null,
      killTimer: null,
    };
    this.job = job;
    let child;
    try {
      child = this.spawnImpl(this.bin, this.args(), {
        cwd: this.cwd,
        env: sanitizedChildEnv(this.env),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.finish(job, null, null, error);
      return { ok: true, jobId: job.id, offset: 0, state: job.state };
    }
    job.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.appendChunk(job, 'stdout', chunk));
    child.stderr.on('data', (chunk) => this.appendChunk(job, 'stderr', chunk));
    child.on('error', (error) => this.finish(job, null, null, error));
    child.on('close', (code, signal) => this.finish(job, code, signal, null));
    child.stdin.on('error', () => {});
    try {
      child.stdin.end(text.endsWith('\n') || text.endsWith('\r') ? text : `${text}\n`);
    } catch (_) {}
    job.timer = setTimeout(() => {
      if (job.state !== 'running') return;
      job.timedOut = true;
      this.killChild(job);
    }, this.timeoutMs);
    job.timer.unref?.();
    return { ok: true, jobId: job.id, offset: 0, state: 'running' };
  }

  killChild(job) {
    const child = job.child;
    if (!child || job.finished) return;
    try {
      child.kill('SIGTERM');
    } catch (_) {}
    if (!job.killTimer) {
      job.killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (_) {}
      }, KILL_GRACE_MS);
      job.killTimer.unref?.();
    }
  }

  appendChunk(job, stream, text) {
    if (this.job !== job || job.finished || job.state !== 'running') return;
    if (typeof text !== 'string' || !text) return;
    if (job.truncated) return;
    const remaining = this.maxOutputBytes - job.byteEnd;
    let piece = text;
    let bytes = Buffer.byteLength(piece, 'utf8');
    if (bytes > remaining) {
      const cut = truncateUtf8(piece, Math.max(0, remaining));
      piece = cut.text;
      bytes = cut.bytes;
      job.truncated = true;
    }
    if (bytes <= 0) return;
    const chunk = { seq: ++job.seq, stream, text: piece, start: job.byteEnd, end: job.byteEnd + bytes, at: Date.now() };
    job.chunks.push(chunk);
    job.byteEnd = chunk.end;
    this.emit({ type: 'chunk', chunk: { ...chunk } });
  }

  finish(job, code, signal, error) {
    if (job.finished) return;
    job.finished = true;
    if (job.timer) clearTimeout(job.timer);
    if (job.killTimer) clearTimeout(job.killTimer);
    job.timer = null;
    job.killTimer = null;
    job.endedAt = Date.now();
    job.exitCode = Number.isInteger(code) ? code : null;
    job.signal = typeof signal === 'string' && signal ? signal : null;
    job.child = null;
    if (error) {
      job.state = 'error';
      job.error = `codex failed to start (${error?.code || 'spawn error'})`;
    } else if (job.stopRequested) {
      job.state = 'stopped';
    } else if (job.timedOut) {
      job.state = 'timeout';
      job.error = `codex timed out after ${Math.round(this.timeoutMs / 1000)}s`;
    } else if (job.exitCode === 0) {
      job.state = 'done';
    } else {
      job.state = 'error';
      job.error = job.exitCode === null
        ? `codex terminated by signal ${job.signal ?? 'unknown'}`
        : `codex exited with code ${job.exitCode}`;
    }
    if (this.job === job) this.emit({ type: 'done', job: this.snapshot(job.byteEnd) });
  }

  stop() {
    const job = this.job;
    if (!job || job.state !== 'running') {
      return { ok: true, running: false, stopRequested: false, jobId: job?.id ?? null, state: job?.state ?? 'idle' };
    }
    job.stopRequested = true;
    this.killChild(job);
    return { ok: true, running: true, stopRequested: true, jobId: job.id, state: 'running' };
  }

  // Returns null when no job has run yet. `offset` selects the chunks strictly after that byte
  // offset; without an offset only metadata and the total offset are returned.
  snapshot(offset) {
    const job = this.job;
    if (!job) return null;
    const total = job.byteEnd;
    const hasOffset = offset !== null && offset !== undefined && offset !== '' && Number.isFinite(Number(offset));
    const from = hasOffset ? Math.min(Math.max(0, Math.floor(Number(offset))), total) : total;
    const chunks = [];
    if (hasOffset) {
      for (const chunk of job.chunks) {
        if (chunk.end <= from) continue;
        let text = chunk.text;
        if (chunk.start < from) {
          text = Buffer.from(chunk.text, 'utf8').subarray(from - chunk.start).toString('utf8');
        }
        chunks.push({ seq: chunk.seq, stream: chunk.stream, text, start: Math.max(chunk.start, from), end: chunk.end, offset: chunk.end, at: chunk.at });
      }
    }
    return {
      id: job.id,
      state: job.state,
      running: job.state === 'running',
      exitCode: job.exitCode,
      signal: job.signal,
      startedAt: job.startedAt,
      startedAtIso: new Date(job.startedAt).toISOString(),
      endedAt: job.endedAt,
      endedAtIso: job.endedAt ? new Date(job.endedAt).toISOString() : null,
      elapsedMs: (job.endedAt ?? Date.now()) - job.startedAt,
      error: job.error,
      truncated: job.truncated,
      offset: total,
      chunks,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const job = this.job;
    if (job && job.state === 'running') {
      job.stopRequested = true;
      try {
        job.child?.kill('SIGKILL');
      } catch (_) {}
      if (job.timer) clearTimeout(job.timer);
      if (job.killTimer) clearTimeout(job.killTimer);
      job.timer = null;
      job.killTimer = null;
      job.state = 'stopped';
      job.endedAt = Date.now();
      job.finished = true;
    }
    this.listeners.clear();
  }
}
