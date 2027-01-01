// Minimal newline-delimited JSON-RPC 2.0 client over a child process's stdio pipes.
//
// Used by the CLI session drivers (Codex `app-server` today). Handles request ids/timeouts,
// notifications, server-initiated requests (the caller answers or declines), bounded line and
// stderr buffers, and process exit/error settling so no pending request hangs forever.
import { spawn } from 'node:child_process';
import process from 'node:process';
import { sanitizedChildEnv } from '../lib/env.mjs';

const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const KILL_GRACE_MS = 2000;

function jsonRpcError(error) {
  const message = error && typeof error.message === 'string' ? error.message : 'request failed';
  const wrapped = new Error(message);
  if (error && error.code !== undefined) wrapped.code = error.code;
  return wrapped;
}

export function createJsonRpcProcess({
  command,
  args = [],
  cwd,
  env = process.env,
  spawnImpl = spawn,
  onNotification = () => {},
  onServerRequest = null,
  onExit = () => {},
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  let child = null;
  let nextId = 0;
  const pending = new Map();
  let stdoutBuffer = '';
  let stderrText = '';
  let exited = false;
  let exitInfo = null;
  let disposed = false;
  let killTimer = null;

  const settleAll = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const handleExit = (code, signal, error) => {
    if (exited) return;
    exited = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    exitInfo = { code: Number.isInteger(code) ? code : null, signal: signal || null, error: error || null };
    const message = error?.message || (Number.isInteger(code) ? `agent exited with code ${code}` : 'agent process exited');
    settleAll(new Error(message));
    try {
      onExit({ ...exitInfo, stderr: stderrText });
    } catch (_) {}
  };

  const handleMessage = (message) => {
    if (!message || typeof message !== 'object') return;
    const hasId = message.id !== undefined && message.id !== null;
    if (typeof message.method === 'string') {
      if (!hasId) {
        try {
          onNotification(message);
        } catch (_) {}
        return;
      }
      // Server-initiated request (approval, user input, ...): answer so the CLI never hangs.
      void Promise.resolve()
        .then(() => (typeof onServerRequest === 'function' ? onServerRequest(message) : null))
        .then(
          (result) => {
            if (result !== undefined) writeRaw({ jsonrpc: '2.0', id: message.id, result });
          },
          (error) => {
            writeRaw({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32603, message: error instanceof Error ? error.message : 'request failed' },
            });
          },
        );
      return;
    }
    if (!hasId) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(jsonRpcError(message.error));
      return;
    }
    entry.resolve(message.result);
  };

  const drainStdout = () => {
    let newline = stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line) {
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch (_) {}
        if (parsed) handleMessage(parsed);
      }
      newline = stdoutBuffer.indexOf('\n');
    }
    if (stdoutBuffer.length > MAX_LINE_CHARS) stdoutBuffer = '';
  };

  function writeRaw(message) {
    if (!child || exited || !child.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (_) {
      return false;
    }
  }

  try {
    child = spawnImpl(command, args, {
      cwd,
      env: sanitizedChildEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    handleExit(null, null, error);
    return {
      request: () => Promise.reject(new Error(error?.message || 'spawn failed')),
      notify: () => false,
      kill: () => {},
      get closed() {
        return true;
      },
      get exitInfo() {
        return exitInfo;
      },
      get stderr() {
        return '';
      },
    };
  }

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    drainStdout();
  });
  child.stderr.on('data', (chunk) => {
    if (stderrText.length < MAX_STDERR_CHARS) {
      stderrText += chunk;
      if (stderrText.length > MAX_STDERR_CHARS) stderrText = stderrText.slice(-MAX_STDERR_CHARS);
    }
  });
  child.stdin.on('error', () => {});
  child.on('error', (error) => handleExit(null, null, error));
  child.on('close', (code, signal) => handleExit(code, signal, null));

  return {
    request(method, params = {}, { timeoutMs = requestTimeoutMs } = {}) {
      if (exited) return Promise.reject(new Error('agent process is not running'));
      return new Promise((resolve, reject) => {
        nextId += 1;
        const id = nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          const error = new Error(`${method} timed out`);
          error.code = 'E_TIMEOUT';
          reject(error);
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        if (!writeRaw({ jsonrpc: '2.0', id, method, params })) {
          clearTimeout(timer);
          pending.delete(id);
          reject(new Error('agent process is not running'));
        }
      });
    },
    notify(method, params = {}) {
      return writeRaw({ jsonrpc: '2.0', method, params });
    },
    kill() {
      if (disposed) return;
      disposed = true;
      if (exited || !child) return;
      try {
        child.kill('SIGTERM');
      } catch (_) {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child?.kill('SIGKILL');
          } catch (_) {}
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }
    },
    get closed() {
      return exited;
    },
    get exitInfo() {
      return exitInfo;
    },
    get stderr() {
      return stderrText;
    },
  };
}
