// Legacy `--spawn-dsh`: spawns `dsh web --no-open --host 127.0.0.1 --port 0`, captures its launch
// URL, and keeps its stderr as a bounded, redacted diagnostic summary. The DSH child gets a
// sanitized environment (lib/env.mjs).
import { spawn } from 'node:child_process';
import { normalizeOrigin } from './auth.mjs';
import { sanitizedChildEnv } from '../lib/env.mjs';

const MAX_DIAGNOSTIC_LINE = 240;
const MAX_DIAGNOSTIC_LINES_PER_CHUNK = 4;
const MAX_DIAGNOSTIC_LINES_PER_CHILD = 80;

// P2-7: legacy `--spawn-dsh` DSH stderr used to be printed raw, which can leak launch tokens/URLs,
// cookies, absolute paths or credentials. Keep only a bounded, redacted diagnostic summary.
export function redactDiagnostic(text) {
  let out = String(text ?? '');
  out = out.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  // URLs first: they can embed tokens in the query and must never reach the path/token passes.
  out = out.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '<url>');
  out = out.replace(/\bdsh-auth-[A-Za-z0-9_-]+=[^;\s"']+/gi, 'dsh-auth=<redacted>');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer <redacted>');
  out = out.replace(/[?&]token=[^\s&"'<>]+/gi, 'token=<redacted>');
  out = out.replace(/\b(token|authorization|password|secret|cookie)\s*[:=]\s*[^\s"']+/gi, '$1=<redacted>');
  out = out.replace(/(?:[A-Za-z]:\\|\/)[^\s"'<>()]+/g, '<path>');
  out = out.replace(/[A-Za-z0-9_-]{32,}/g, '<redacted>');
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (out.length > MAX_DIAGNOSTIC_LINE) out = `${out.slice(0, MAX_DIAGNOSTIC_LINE)}…`;
  return out;
}

export class DshSpawner {
  constructor(args) {
    this.args = args;
    this.child = null;
    this.launchUrl = null;
    this.origin = null;
    this.starting = null;
    this.diagLines = 0;
    this.diagSuppressed = false;
  }

  async ensureStarted() {
    if (this.launchUrl && this.origin) {
      return { launchUrl: this.launchUrl, origin: this.origin };
    }
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      const child = spawn(
        this.args.dshCommand,
        ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
        { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
      );
      this.child = child;
      console.log(`[bridge] started DSH process pid=${child.pid}`);
      let stdout = '';
      const waiters = [{ resolve, reject }];
      const timeout = setTimeout(() => {
        for (const waiter of waiters.splice(0)) waiter.reject(new Error('timed out waiting for DSH startup URL'));
      }, 30000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        const match = stdout.match(/dsh web:\s+(http:\/\/[^\s]+token=[A-Za-z0-9_-]+)/);
        if (match && !this.launchUrl) {
          this.launchUrl = match[1];
          this.origin = normalizeOrigin(this.launchUrl);
          clearTimeout(timeout);
          for (const waiter of waiters.splice(0)) {
            waiter.resolve({ launchUrl: this.launchUrl, origin: this.origin });
          }
        }
      });
      child.stderr.on('data', (chunk) => {
        if (this.diagLines >= MAX_DIAGNOSTIC_LINES_PER_CHILD) {
          if (!this.diagSuppressed) {
            this.diagSuppressed = true;
            console.error('[dsh] further DSH diagnostic output suppressed');
          }
          return;
        }
        // Bound the chunk before splitting so a flood cannot grow the log or burn CPU.
        const text = chunk.toString().slice(0, 16 * 1024);
        const lines = text.split(/\r?\n/).filter((line) => line.trim());
        const shown = lines.slice(0, MAX_DIAGNOSTIC_LINES_PER_CHUNK);
        for (const line of shown) {
          if (this.diagLines >= MAX_DIAGNOSTIC_LINES_PER_CHILD) break;
          this.diagLines += 1;
          console.error(`[dsh] ${redactDiagnostic(line)}`);
        }
        if (lines.length > shown.length) {
          console.error(`[dsh] (${lines.length - shown.length} more DSH diagnostic line(s) suppressed)`);
        }
      });
      child.on('exit', (code, signal) => {
        console.log(`[bridge] DSH process exited code=${code} signal=${signal ?? ''}`);
        clearTimeout(timeout);
        for (const waiter of waiters.splice(0)) {
          waiter.reject(new Error('DSH process exited before printing its URL'));
        }
        this.child = null;
        this.launchUrl = null;
        this.origin = null;
        this.starting = null;
      });
    });
    try {
      return await this.starting;
    } catch (error) {
      this.starting = null;
      throw error;
    }
  }

  async stop() {
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }
}
