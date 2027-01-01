// Codex CLI session driver over `codex app-server` (JSON-RPC on stdio).
//
// One process hosts one session/thread: `thread/start` for a new session, `thread/resume` to
// continue one after a bridge restart, `turn/start` per user message, `turn/interrupt` to stop,
// `thread/name/set` to rename and `thread/delete` to delete. Events are mapped to the small
// driver-neutral vocabulary consumed by the session service:
//   assistant-delta  { itemId, text }
//   assistant-final  { itemId, text }
//   turn-error       { message }
//   turn-completed   { status, error }
//   process-exit     { code, signal, error, stderr }
//
// Approval policy is `never` so a headless turn never waits for a human; server-initiated
// requests are declined defensively instead of hanging the turn.
import { spawn } from 'node:child_process';
import process from 'node:process';
import { createJsonRpcProcess } from './jsonrpc-stdio.mjs';

export const CODEX_APP_SERVER_ARGS = ['app-server'];
export const CODEX_APPROVAL_POLICY = 'never';
export const DEFAULT_START_TIMEOUT_MS = 20000;
export const DEFAULT_TURN_START_TIMEOUT_MS = 15000;
export const DEFAULT_CONTROL_TIMEOUT_MS = 8000;

function cleanErrorText(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export class CodexAppServerSession {
  constructor({
    command = 'codex',
    args = CODEX_APP_SERVER_ARGS,
    cwd,
    env = process.env,
    spawnImpl = spawn,
    onEvent = () => {},
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  } = {}) {
    this.command = command || 'codex';
    this.args = Array.isArray(args) ? args : CODEX_APP_SERVER_ARGS;
    this.cwd = cwd;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.onEvent = onEvent;
    this.startTimeoutMs = startTimeoutMs;
    this.proc = null;
    this.initialized = false;
    this.threadId = null;
    this.disposed = false;
  }

  get closed() {
    return this.disposed || !this.proc || this.proc.closed;
  }

  emit(event) {
    try {
      this.onEvent(event);
    } catch (_) {}
  }

  ensureProcess() {
    if (this.proc) return this.proc;
    this.proc = createJsonRpcProcess({
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      env: this.env,
      spawnImpl: this.spawnImpl,
      onNotification: (message) => this.handleNotification(message),
      onServerRequest: (message) => this.handleServerRequest(message),
      onExit: (info) => this.emit({ type: 'process-exit', ...info }),
    });
    return this.proc;
  }

  async initialize() {
    if (this.initialized) return;
    const proc = this.ensureProcess();
    await proc.request(
      'initialize',
      { clientInfo: { name: 'rustdevice-bridge', version: '0.6.0' } },
      { timeoutMs: this.startTimeoutMs },
    );
    proc.notify('initialized');
    this.initialized = true;
  }

  // Starts the CLI process and binds the session to a thread: resume the stored thread when
  // possible (keeps the CLI-side conversation across bridge restarts), otherwise start a new one.
  async start({ threadId = null } = {}) {
    await this.initialize();
    const proc = this.ensureProcess();
    if (typeof threadId === 'string' && threadId) {
      try {
        const resumed = await proc.request(
          'thread/resume',
          { threadId, cwd: this.cwd, approvalPolicy: CODEX_APPROVAL_POLICY },
          { timeoutMs: this.startTimeoutMs },
        );
        const id = resumed?.thread?.id;
        this.threadId = typeof id === 'string' && id ? id : threadId;
        return { threadId: this.threadId, resumed: true };
      } catch (_) {
        // The stored thread is gone (deleted session or another profile); start a fresh one.
      }
    }
    const started = await proc.request(
      'thread/start',
      { cwd: this.cwd, approvalPolicy: CODEX_APPROVAL_POLICY },
      { timeoutMs: this.startTimeoutMs },
    );
    const id = started?.thread?.id;
    if (typeof id !== 'string' || !id) throw new Error('agent did not return a session id');
    this.threadId = id;
    return { threadId: id, resumed: false };
  }

  async send(text) {
    const proc = this.proc;
    if (!proc || this.closed) throw new Error('agent session is not running');
    if (!this.threadId) throw new Error('agent session is not started');
    const started = await proc.request(
      'turn/start',
      { threadId: this.threadId, input: [{ type: 'text', text }] },
      { timeoutMs: DEFAULT_TURN_START_TIMEOUT_MS },
    );
    const turnId = started?.turn?.id;
    if (typeof turnId !== 'string' || !turnId) throw new Error('agent did not return a turn id');
    return { turnId };
  }

  async interrupt(turnId) {
    const proc = this.proc;
    if (!proc || this.closed || !this.threadId || !turnId) return false;
    await proc.request(
      'turn/interrupt',
      { threadId: this.threadId, turnId },
      { timeoutMs: DEFAULT_CONTROL_TIMEOUT_MS },
    );
    return true;
  }

  async rename(name) {
    const proc = this.proc;
    if (!proc || this.closed || !this.threadId) return false;
    await proc.request(
      'thread/name/set',
      { threadId: this.threadId, name },
      { timeoutMs: DEFAULT_CONTROL_TIMEOUT_MS },
    );
    return true;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.proc?.kill();
    } catch (_) {}
  }

  handleNotification(message) {
    const params = message?.params;
    switch (message?.method) {
      case 'item/agentMessage/delta': {
        if (typeof params?.delta !== 'string' || !params.delta) return;
        this.emit({
          type: 'assistant-delta',
          itemId: typeof params.itemId === 'string' ? params.itemId : null,
          turnId: typeof params.turnId === 'string' ? params.turnId : null,
          text: params.delta,
        });
        return;
      }
      case 'item/completed': {
        const item = params?.item;
        if (!item || item.type !== 'agentMessage') return;
        this.emit({
          type: 'assistant-final',
          itemId: typeof item.id === 'string' ? item.id : null,
          turnId: typeof params?.turnId === 'string' ? params.turnId : null,
          text: typeof item.text === 'string' ? item.text : '',
        });
        return;
      }
      case 'error': {
        const error = params?.error;
        const message = typeof error === 'string' ? error : error?.message;
        if (!message) return;
        this.emit({
          type: 'turn-error',
          message: cleanErrorText(message),
          willRetry: params?.willRetry === true,
        });
        return;
      }
      case 'turn/completed': {
        const turn = params?.turn;
        if (!turn) return;
        const error = typeof turn.error?.message === 'string' ? cleanErrorText(turn.error.message) : null;
        this.emit({
          type: 'turn-completed',
          turnId: typeof turn.id === 'string' ? turn.id : null,
          status: typeof turn.status === 'string' ? turn.status : 'completed',
          error,
        });
        return;
      }
      default:
        return;
    }
  }

  // Declines every server-initiated request: a headless session has no human to approve a
  // command, patch or MCP elicitation, and leaving one unanswered would block the turn.
  handleServerRequest(message) {
    const method = typeof message?.method === 'string' ? message.method : '';
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      return { decision: 'decline' };
    }
    if (method === 'item/tool/requestUserInput') return { answers: {} };
    if (method === 'mcpServer/elicitation/request') return { action: 'decline' };
    throw new Error(`unsupported server request: ${method || 'unknown'}`);
  }
}
