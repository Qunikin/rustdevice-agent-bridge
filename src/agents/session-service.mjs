// Agent session service: persisted chat sessions for headless CLI agents.
//
// One session = one conversation in the panel. Its CLI process is started on the first message
// (and resumed by CLI session id after a bridge restart); a session never runs two turns at once.
// The service is agent-agnostic: profiles (cli-profiles.mjs) pick the CLI driver, and the HTTP
// layer (codex-http.mjs) maps its results to JSON.
//
// State model per session: idle | running | error. Messages are `{id, role, text, status, error?,
// at}` with roles user/assistant and statuses done/streaming/failed/stopped. `rev` increases on
// every visible change so a poller can ask `since=<rev>` and get a tiny `unchanged` answer.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';
import { CodexAppServerSession } from './codex-app-server.mjs';
import { probeCodex } from './codex-probe.mjs';

export const SESSION_ID_RE = /^[a-z0-9_-]{1,64}$/;
export const MAX_SESSIONS = 50;
export const MAX_SESSION_MESSAGES = 200;
export const MAX_MESSAGE_CHARS = 64000;
export const MAX_PROMPT_CHARS = 32000;
export const MAX_TITLE_CHARS = 80;
export const STOP_GRACE_MS = 3000;
export const PROBE_REFRESH_MS = 10000;

function nextSessionId(now = Date.now()) {
  return `s-${now.toString(36)}-${randomBytes(4).toString('hex')}`;
}

let messageCounter = 0;
function nextMessageId(now = Date.now()) {
  messageCounter += 1;
  return `m-${now.toString(36)}-${messageCounter.toString(36)}-${randomBytes(2).toString('hex')}`;
}

export function cleanText(raw, maxChars) {
  const text = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!maxChars || text.length <= maxChars) return text;
  return [...text].slice(0, maxChars).join('');
}

export function sanitizeTitle(raw) {
  return cleanText(raw, MAX_TITLE_CHARS);
}

// First non-empty line of the first user message, shortened for the sidebar.
export function autoTitle(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line) return '';
  const chars = [...line];
  return chars.length <= 40 ? line : `${chars.slice(0, 39).join('')}…`;
}

function cleanError(error) {
  if (error instanceof Error) return cleanText(error.message || error.name, 300) || 'agent failed';
  return cleanText(error, 300) || 'agent failed';
}

function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const role = raw.role === 'user' ? 'user' : raw.role === 'assistant' ? 'assistant' : '';
  if (!role) return null;
  const id = typeof raw.id === 'string' && raw.id ? raw.id : nextMessageId();
  const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_MESSAGE_CHARS) : '';
  let status = typeof raw.status === 'string' ? raw.status : 'done';
  if (!['done', 'streaming', 'failed', 'stopped'].includes(status)) status = 'done';
  if (status === 'streaming') status = 'stopped';
  const error = typeof raw.error === 'string' && raw.error ? cleanError(raw.error) : null;
  const at = Number.isFinite(raw.at) ? Math.floor(raw.at) : 0;
  return { id, role, text, status, error, at };
}

function normalizeStoredSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && SESSION_ID_RE.test(raw.id) ? raw.id : '';
  const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : '';
  if (!id || !agentId) return null;
  const createdAt = Number.isFinite(raw.createdAt) ? Math.floor(raw.createdAt) : 0;
  const updatedAt = Number.isFinite(raw.updatedAt) ? Math.floor(raw.updatedAt) : createdAt;
  const cliSessionId = typeof raw.cliSessionId === 'string' && raw.cliSessionId.trim()
    ? raw.cliSessionId.trim().slice(0, 128)
    : null;
  const messages = [];
  if (Array.isArray(raw.messages)) {
    for (const item of raw.messages) {
      const message = normalizeMessage(item);
      if (message) messages.push(message);
      if (messages.length >= MAX_SESSION_MESSAGES) break;
    }
  }
  return {
    id,
    agentId,
    title: sanitizeTitle(raw.title),
    createdAt,
    updatedAt,
    cliSessionId,
    messages,
    rev: Number.isFinite(raw.rev) && raw.rev >= 1 ? Math.floor(raw.rev) : 1,
  };
}

function waitWithTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, ms);
    timer.unref?.();
    Promise.resolve(promise).then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

export class AgentSessionService {
  constructor({
    profiles = [],
    sessionsFile = null,
    env = process.env,
    spawnImpl = null,
    now = Date.now,
    probe = null,
    logger = console,
  } = {}) {
    this.sessionsFile = typeof sessionsFile === 'string' && sessionsFile.trim() ? sessionsFile.trim() : null;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.now = now;
    this.probeFn = probe;
    this.logger = logger;
    this.runtimes = new Map();
    for (const profile of profiles) {
      if (!profile || typeof profile.id !== 'string' || !profile.id) continue;
      this.runtimes.set(profile.id, {
        profile,
        available: false,
        version: null,
        probeError: null,
        probedAt: null,
        sessions: new Map(),
      });
    }
    this.refreshTimer = null;
    this._load();
  }

  get enabled() {
    return this.runtimes.size > 0;
  }

  // Codex-compatibility getters for the register payload and startup log; other agents use
  // `agentInfo(id)` / `agentAvailable(id)`.
  get available() {
    return this.agentAvailable('codex');
  }

  get version() {
    return this.runtimes.get('codex')?.version ?? null;
  }

  get bin() {
    return this.runtimes.get('codex')?.profile.command ?? '';
  }

  get cwd() {
    return this.runtimes.get('codex')?.profile.cwd ?? '';
  }

  agentIds() {
    return [...this.runtimes.keys()];
  }

  hasAgent(agentId) {
    return this.runtimes.has(agentId);
  }

  agentAvailable(agentId) {
    return this.runtimes.get(agentId)?.available === true;
  }

  agentInfo(agentId) {
    const runtime = this._runtime(agentId);
    return runtime ? this._agentInfo(runtime) : null;
  }

  info() {
    const codex = this.runtimes.get('codex');
    const profile = codex?.profile;
    return {
      enabled: this.enabled,
      available: this.available,
      version: this.version,
      bin: profile?.command ?? '',
      cwd: profile?.cwd ?? '',
      timeoutSec: Math.round((profile?.timeoutMs ?? 0) / 1000),
      agents: [...this.runtimes.values()].map((runtime) => this._agentInfo(runtime)),
    };
  }

  async probe() {
    const results = [];
    for (const runtime of this.runtimes.values()) {
      const profile = runtime.profile;
      let result = null;
      try {
        if (typeof this.probeFn === 'function') {
          result = await this.probeFn(profile);
        } else if (profile.driver === 'codex-app-server') {
          result = await probeCodex(profile.command);
        }
      } catch (_) {
        result = { available: false, version: null, error: 'probe_failed' };
      }
      runtime.available = result?.available === true;
      runtime.version = result?.version ?? null;
      runtime.probeError = runtime.available ? null : (result?.error ?? 'unavailable');
      runtime.probedAt = this.now();
      results.push({ id: profile.id, available: runtime.available, version: runtime.version });
    }
    return results;
  }

  startAutoRefresh(intervalMs = PROBE_REFRESH_MS) {
    if (this.refreshTimer || !this.enabled) return;
    this.refreshTimer = setInterval(() => {
      void this.probe();
    }, intervalMs);
    this.refreshTimer.unref?.();
  }

  dispose() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const runtime of this.runtimes.values()) {
      for (const session of runtime.sessions.values()) {
        if (session.turn) {
          this._finishTurn(runtime, session, session.turn, { status: 'interrupted', error: null });
        }
        this._killDriver(session);
      }
    }
  }

  // ---- session API ----

  listSessions(agentId) {
    const runtime = this._runtime(agentId);
    if (!runtime) return { ok: false, error: 'agent_disabled' };
    const sessions = [...runtime.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((session) => this._view(session, false));
    return { ok: true, sessions, agent: this._agentInfo(runtime) };
  }

  createSession(agentId, { title } = {}) {
    const runtime = this._runtime(agentId);
    if (!runtime) return { ok: false, error: 'agent_disabled' };
    if (title !== undefined && title !== null && typeof title !== 'string') {
      return { ok: false, error: 'invalid_title' };
    }
    if (runtime.sessions.size >= MAX_SESSIONS) return { ok: false, error: 'too_many_sessions' };
    const now = this.now();
    const session = this._newSession(runtime, {
      id: nextSessionId(now),
      agentId,
      title: title ? sanitizeTitle(title) : '',
      createdAt: now,
      updatedAt: now,
      cliSessionId: null,
      messages: [],
    });
    runtime.sessions.set(session.id, session);
    this._save();
    return { ok: true, session: this._view(session), agent: this._agentInfo(runtime) };
  }

  getSession(agentId, id, { since } = {}) {
    const runtime = this._runtime(agentId);
    if (!runtime) return { ok: false, error: 'agent_disabled' };
    const session = runtime.sessions.get(id);
    if (!session) return { ok: false, error: 'not_found' };
    const agent = this._agentInfo(runtime);
    if (since !== undefined && since !== null && since !== '' && Number.isFinite(Number(since))) {
      if (Math.floor(Number(since)) === session.rev) {
        return {
          ok: true,
          unchanged: true,
          rev: session.rev,
          running: session.running,
          state: session.state,
          error: session.error,
          agent,
        };
      }
    }
    return { ok: true, session: this._view(session), agent };
  }

  renameSession(agentId, id, title) {
    const runtime = this._runtime(agentId);
    if (!runtime) return { ok: false, error: 'agent_disabled' };
    const session = runtime.sessions.get(id);
    if (!session) return { ok: false, error: 'not_found' };
    if (typeof title !== 'string') return { ok: false, error: 'invalid_title' };
    const clean = sanitizeTitle(title);
    if (!clean) return { ok: false, error: 'invalid_title' };
    session.title = clean;
    session.updatedAt = this.now();
    session.rev += 1;
    this._save();
    const driver = session.driver;
    if (driver && !driver.closed) {
      void Promise.resolve(driver.rename(clean)).catch(() => {});
    }
    return { ok: true, session: this._view(session), agent: this._agentInfo(runtime) };
  }

  deleteSession(agentId, id) {
    const runtime = this._runtime(agentId);
    if (!runtime) return { ok: false, error: 'agent_disabled' };
    const session = runtime.sessions.get(id);
    if (!session) return { ok: false, error: 'not_found' };
    if (session.turn) {
      const turn = session.turn;
      session.turn = null;
      if (turn.timer) {
        clearTimeout(turn.timer);
        turn.timer = null;
      }
      turn.resolveDone?.();
    }
    this._killDriver(session);
    runtime.sessions.delete(id);
    this._save();
    return { ok: true };
  }

  sendMessage(agentId, id, text) {
    const runtime = this._runtime(agentId);
    if (!runtime) return { ok: false, error: 'agent_disabled' };
    const session = runtime.sessions.get(id);
    if (!session) return { ok: false, error: 'not_found' };
    const agent = this._agentInfo(runtime);
    if (!runtime.available) {
      return { ok: false, error: 'agent_unavailable', session: this._view(session, false), agent };
    }
    if (session.running) {
      return { ok: false, error: 'busy', session: this._view(session, false), agent };
    }
    const value = typeof text === 'string' ? text : '';
    if (!value.trim()) return { ok: false, error: 'empty_message', agent };
    if ([...value].length > MAX_PROMPT_CHARS) return { ok: false, error: 'message_too_long', agent };

    const now = this.now();
    const message = {
      id: nextMessageId(now),
      role: 'user',
      text: value.slice(0, MAX_MESSAGE_CHARS),
      status: 'done',
      error: null,
      at: now,
    };
    session.messages.push(message);
    if (!session.title) session.title = autoTitle(value);
    this._trimMessages(session);
    session.updatedAt = now;
    session.running = true;
    session.state = 'running';
    session.error = null;
    session.rev += 1;
    const turn = {
      id: null,
      stopRequested: false,
      timedOut: false,
      error: null,
      interruptSent: false,
      timer: null,
      byItem: new Map(),
      messages: [],
      done: null,
      resolveDone: null,
    };
    turn.done = new Promise((resolve) => {
      turn.resolveDone = resolve;
    });
    session.turn = turn;
    this._save();
    void this._runTurn(runtime, session, turn, value);
    return {
      ok: true,
      session: this._view(session),
      messageId: message.id,
      agent,
    };
  }

  async stopSession(agentId, id) {
    const runtime = this._runtime(agentId);
    if (!runtime) return { ok: false, error: 'agent_disabled' };
    const session = runtime.sessions.get(id);
    if (!session) return { ok: false, error: 'not_found' };
    const turn = session.turn;
    if (!turn) {
      return { ok: true, session: this._view(session), agent: this._agentInfo(runtime) };
    }
    turn.stopRequested = true;
    if (turn.id) await this._interrupt(session, turn);
    await waitWithTimeout(turn.done, STOP_GRACE_MS);
    if (session.turn === turn) {
      // The CLI did not acknowledge the interrupt in time: kill its process and stop the turn.
      this._killDriver(session);
      this._finishTurn(runtime, session, turn, { status: 'interrupted', error: null });
    }
    return { ok: true, session: this._view(session), agent: this._agentInfo(runtime) };
  }

  // ---- internals ----

  _runtime(agentId) {
    return this.runtimes.get(agentId) ?? null;
  }

  _agentInfo(runtime) {
    const profile = runtime.profile;
    return {
      id: profile.id,
      name: profile.name || profile.id,
      kind: profile.kind || profile.id,
      path: profile.path || '',
      available: runtime.available === true,
      version: runtime.version || null,
      enabled: true,
    };
  }

  _newSession(runtime, record) {
    return {
      ...record,
      rev: Number.isFinite(record.rev) && record.rev >= 1 ? record.rev : 1,
      running: false,
      state: 'idle',
      error: null,
      driver: null,
      turn: null,
      cwd: runtime.profile.cwd,
    };
  }

  _view(session, withMessages = true) {
    const view = {
      id: session.id,
      agentId: session.agentId,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      rev: session.rev,
      running: session.running,
      state: session.state,
      error: session.error,
    };
    if (withMessages) {
      view.messages = session.messages.map((message) => ({
        id: message.id,
        role: message.role,
        text: message.text,
        status: message.status,
        ...(message.error ? { error: message.error } : {}),
        at: message.at,
      }));
    }
    return view;
  }

  _trimMessages(session) {
    while (session.messages.length > MAX_SESSION_MESSAGES) session.messages.shift();
  }

  _load() {
    if (!this.sessionsFile) return;
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(this.sessionsFile, 'utf8'));
    } catch (_) {
      return;
    }
    const list = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    for (const item of list) {
      const record = normalizeStoredSession(item);
      if (!record) continue;
      const runtime = this.runtimes.get(record.agentId);
      if (!runtime || runtime.sessions.has(record.id)) continue;
      if (runtime.sessions.size >= MAX_SESSIONS) break;
      runtime.sessions.set(record.id, this._newSession(runtime, record));
    }
  }

  _save() {
    if (!this.sessionsFile) return;
    const sessions = [];
    for (const runtime of this.runtimes.values()) {
      for (const session of runtime.sessions.values()) {
        sessions.push({
          id: session.id,
          agentId: session.agentId,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          cliSessionId: session.cliSessionId,
          rev: session.rev,
          messages: session.messages.map((message) => ({
            id: message.id,
            role: message.role,
            text: message.text,
            status: message.status,
            error: message.error || null,
            at: message.at,
          })),
        });
      }
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const target = this.sessionsFile;
    const tmp = `${target}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
      renameSync(tmp, target);
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch (_) {}
      try {
        this.logger?.error?.(`[bridge] agent sessions save failed: ${cleanError(error)}`);
      } catch (_) {}
    }
  }

  _createDriver(runtime, session) {
    const profile = runtime.profile;
    if (profile.driver !== 'codex-app-server') {
      throw new Error(`unsupported agent driver: ${profile.driver || 'none'}`);
    }
    let driver = null;
    driver = new CodexAppServerSession({
      command: profile.command,
      args: profile.args,
      cwd: session.cwd || profile.cwd,
      env: this.env,
      ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {}),
      onEvent: (event) => this._onDriverEvent(runtime, session, driver, event),
    });
    return driver;
  }

  async _ensureDriver(runtime, session) {
    if (session.driver && !session.driver.closed) return session.driver;
    const driver = this._createDriver(runtime, session);
    session.driver = driver;
    try {
      const started = await driver.start({ threadId: session.cliSessionId });
      if (session.driver === driver && started?.threadId && session.cliSessionId !== started.threadId) {
        session.cliSessionId = started.threadId;
        this._save();
      }
      return driver;
    } catch (error) {
      if (session.driver === driver) session.driver = null;
      try {
        driver.dispose();
      } catch (_) {}
      throw error;
    }
  }

  _killDriver(session) {
    const driver = session.driver;
    session.driver = null;
    try {
      driver?.dispose?.();
    } catch (_) {}
  }

  async _runTurn(runtime, session, turn, text) {
    try {
      const driver = await this._ensureDriver(runtime, session);
      if (session.turn !== turn) return;
      if (turn.stopRequested) {
        this._finishTurn(runtime, session, turn, { status: 'interrupted', error: null });
        return;
      }
      const started = await driver.send(text);
      if (session.turn !== turn) return;
      turn.id = started.turnId;
      if (turn.stopRequested) {
        await this._interrupt(session, turn);
        return;
      }
      this._armTurnTimer(session, turn);
    } catch (error) {
      if (session.turn !== turn) return;
      this._finishTurn(runtime, session, turn, { status: 'failed', error: cleanError(error) });
    }
  }

  _armTurnTimer(session, turn) {
    if (turn.timer) return;
    const timeoutMs = this._timeoutMs(session);
    turn.timer = setTimeout(() => {
      turn.timer = null;
      if (session.turn !== turn) return;
      turn.timedOut = true;
      void this._interrupt(session, turn);
    }, timeoutMs);
    turn.timer.unref?.();
  }

  _timeoutMs(session) {
    const runtime = this.runtimes.get(session.agentId);
    const value = runtime?.profile?.timeoutMs;
    return Number.isFinite(value) && value > 0 ? value : 180000;
  }

  async _interrupt(session, turn) {
    if (!turn || !turn.id || turn.interruptSent) return;
    const driver = session.driver;
    if (!driver || driver.closed) return;
    turn.interruptSent = true;
    try {
      await driver.interrupt(turn.id);
    } catch (_) {}
  }

  _onDriverEvent(runtime, session, driver, event) {
    if (!session || session.driver !== driver || !event || typeof event !== 'object') return;
    const now = this.now();
    switch (event.type) {
      case 'assistant-delta': {
        const turn = session.turn;
        if (!turn) return;
        const message = this._assistantMessage(session, turn, event.itemId, now);
        if (!message || message.status !== 'streaming') return;
        if (typeof event.text === 'string' && event.text) {
          message.text = `${message.text}${event.text}`.slice(0, MAX_MESSAGE_CHARS);
        }
        session.updatedAt = now;
        session.rev += 1;
        return;
      }
      case 'assistant-final': {
        const turn = session.turn;
        if (!turn) return;
        const key = typeof event.itemId === 'string' && event.itemId ? event.itemId : '*';
        const text = typeof event.text === 'string' ? event.text : '';
        let message = turn.byItem.get(key);
        if (!message && !text) return;
        if (!message) message = this._assistantMessage(session, turn, event.itemId, now);
        if (text) message.text = text.slice(0, MAX_MESSAGE_CHARS);
        if (message.status === 'streaming') message.status = 'done';
        session.updatedAt = now;
        session.rev += 1;
        return;
      }
      case 'turn-error': {
        if (session.turn && event.message) session.turn.error = event.message;
        return;
      }
      case 'turn-completed': {
        const turn = session.turn;
        if (!turn) return;
        let status = event.status === 'completed' ? 'completed' : event.status === 'interrupted' ? 'interrupted' : 'failed';
        let error = event.error || turn.error || null;
        if (turn.timedOut && status !== 'completed') {
          status = 'failed';
          error = `agent timed out after ${Math.round(this._timeoutMs(session) / 1000)}s`;
        }
        this._finishTurn(runtime, session, turn, { status, error });
        return;
      }
      case 'process-exit': {
        if (session.driver === driver) session.driver = null;
        const turn = session.turn;
        if (!turn) return;
        const code = Number.isInteger(event.code) ? event.code : null;
        let error = code !== null ? `agent process exited with code ${code}` : 'agent process exited';
        if (event.error?.message) error = cleanError(event.error.message);
        else if (event.stderr) {
          const tail = cleanText(event.stderr, 200);
          if (tail) error = `${error}: ${tail}`;
        }
        this._finishTurn(runtime, session, turn, { status: 'failed', error });
        return;
      }
      default:
        return;
    }
  }

  _assistantMessage(session, turn, itemId, now) {
    const key = typeof itemId === 'string' && itemId ? itemId : '*';
    let message = turn.byItem.get(key);
    if (message) return message;
    message = {
      id: nextMessageId(now),
      role: 'assistant',
      text: '',
      status: 'streaming',
      error: null,
      at: now,
    };
    turn.byItem.set(key, message);
    turn.messages.push(message);
    session.messages.push(message);
    this._trimMessages(session);
    return message;
  }

  _finishTurn(runtime, session, turn, { status, error }) {
    if (!session || session.turn !== turn) return;
    session.turn = null;
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    const now = this.now();
    const failed = status === 'failed';
    let hadAssistant = false;
    for (const message of turn.messages) {
      hadAssistant = true;
      if (message.status !== 'streaming') continue;
      message.status = failed ? 'failed' : status === 'interrupted' ? 'stopped' : 'done';
      if (failed) message.error = cleanError(error);
    }
    if (failed && !hadAssistant) {
      const message = {
        id: nextMessageId(now),
        role: 'assistant',
        text: '',
        status: 'failed',
        error: cleanError(error),
        at: now,
      };
      session.messages.push(message);
      this._trimMessages(session);
    }
    session.running = false;
    session.state = failed ? 'error' : 'idle';
    session.error = failed ? cleanError(error) : null;
    session.updatedAt = now;
    session.rev += 1;
    try {
      turn.resolveDone?.();
    } catch (_) {}
    this._save();
  }
}
