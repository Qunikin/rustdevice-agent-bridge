// Self-contained checks for the headless CLI agent session layer (no real Codex turn needed).
// A fake `codex` binary speaks the app-server JSON-RPC protocol; the tests cover the driver,
// the persisted session service and the direct-listener + hub-relay HTTP adapters.
// Run: node --test rustdevice-agent-bridge/src/agents/sessions.selftest.mjs
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, test } from 'node:test';

import { buildCliProfiles, cliAgentPaths, defaultSessionsFile } from './cli-profiles.mjs';
import { matchCliAgentPath, matchCodexPath } from './route.mjs';
import { handleCodexRelay, parseJsonBody } from './codex-http.mjs';
import { AgentSessionService } from './session-service.mjs';
import { startDirectServer } from '../direct/server.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'rustdevice-agent-sessions-'));
const FAKE = join(TMP, 'fake-codex');
const FAKE_STATE = join(TMP, 'fake-state.json');
const DIRECT_TOKEN = 'test-direct-token-1234';
const COOKIE = `rustdevice_dsh_direct=${DIRECT_TOKEN}`;

const FAKE_SCRIPT = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';

const STATE = process.env.FAKE_CODEX_STATE;
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('codex-cli 0.180.0-fake\\n');
  process.exit(0);
}
if (argv[0] !== 'app-server') {
  process.stderr.write('unexpected args\\n');
  process.exit(2);
}
function loadState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch (_) { return { threads: {}, seq: 0 }; }
}
function saveState(state) { writeFileSync(STATE, JSON.stringify(state)); }
let state = loadState();
let nextTurn = 0;
let serverRequestId = 0;
const serverRequestWaiters = new Map();
let active = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const notify = (method, params) => send({ method, params });
function finishTurn(turn, status, error, text) {
  if (turn.done) return;
  turn.done = true;
  if (turn.timer) clearTimeout(turn.timer);
  if (active === turn) active = null;
  if (typeof text === 'string') {
    notify('item/completed', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'agentMessage', id: 'msg-' + turn.turnId, text }, completedAtMs: Date.now() });
  }
  notify('turn/completed', { threadId: turn.threadId, turn: { id: turn.turnId, status, items: [], error: error ? { message: error } : null } });
}
function handle(msg) {
  if (msg && msg.id !== undefined && msg.method === undefined) {
    const waiter = serverRequestWaiters.get(msg.id);
    if (waiter) { serverRequestWaiters.delete(msg.id); waiter(msg); }
    return;
  }
  if (!msg || typeof msg.method !== 'string') return;
  if (msg.id === undefined) return;
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { userAgent: 'fake-codex/0.180.0' } });
    return;
  }
  if (method === 'thread/start') {
    state = loadState();
    const tid = 'thread-' + (++state.seq);
    state.threads[tid] = { cwd: params?.cwd ?? null, name: null };
    saveState(state);
    send({ jsonrpc: '2.0', id, result: { thread: { id: tid, cwd: params?.cwd ?? null } } });
    notify('thread/started', { thread: { id: tid } });
    return;
  }
  if (method === 'thread/resume') {
    state = loadState();
    if (!state.threads[params?.threadId]) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'thread not found' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: { thread: { id: params.threadId } } });
    return;
  }
  if (method === 'thread/name/set') {
    state = loadState();
    if (state.threads[params?.threadId]) { state.threads[params.threadId].name = params.name; saveState(state); }
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'thread/delete') {
    state = loadState();
    delete state.threads[params?.threadId];
    saveState(state);
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'turn/start') {
    const text = params?.input?.[0]?.text ?? '';
    const turn = { requestId: id, threadId: params.threadId, turnId: '', text };
    startTurnWithRequest(turn, text);
    return;
  }
  if (method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id, result: {} });
    if (active && active.turnId === params?.turnId && !active.done) {
      active.interrupted = true;
      finishTurn(active, 'interrupted', null, undefined);
    }
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method ' + method } });
}
function startTurnWithRequest(turn, text) {
  const threadId = turn.threadId;
  const turnId = 'turn-' + (++nextTurn);
  const t = { threadId, turnId, text, done: false, timer: null, interrupted: false };
  active = t;
  send({ jsonrpc: '2.0', id: turn.requestId, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
  notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
  if (text.includes('SLEEP')) {
    setTimeout(() => {
      if (t.done) return;
      notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg-' + turnId, delta: 'step-1\\n' });
      t.timer = setTimeout(() => finishTurn(t, 'completed', null, 'step-1\\n'), 8000);
    }, 20);
    return;
  }
  if (text.includes('FAIL')) {
    setTimeout(() => {
      notify('error', { threadId, turnId, willRetry: false, error: { message: 'fake failure: missing env' } });
      finishTurn(t, 'failed', 'fake failure: missing env');
    }, 20);
    return;
  }
  if (text.includes('APPROVAL')) {
    serverRequestId += 1;
    const sid = 'srv-' + serverRequestId;
    serverRequestWaiters.set(sid, (msg) => {
      const decision = msg?.result?.decision;
      if (decision === 'decline') finishTurn(t, 'completed', null, 'declined ok\\n');
      else finishTurn(t, 'failed', 'unexpected approval decision: ' + JSON.stringify(decision ?? msg));
    });
    send({ jsonrpc: '2.0', id: sid, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, command: 'rm -rf /' } });
    return;
  }
  setTimeout(() => {
    if (t.done) return;
    const itemId = 'msg-' + turnId;
    notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: 'working\\n' });
    notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: '2\\n' });
    t.timer = setTimeout(() => finishTurn(t, 'completed', null, 'working\\n2\\n'), 20);
  }, 20);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch (_) { return; }
  handle(msg);
});
rl.on('close', () => process.exit(0));
`;
writeFileSync(FAKE, FAKE_SCRIPT, { mode: 0o755 });
chmodSync(FAKE, 0o755);

after(() => rmSync(TMP, { recursive: true, force: true }));

async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor timed out');
}

function makeService(overrides = {}) {
  return new AgentSessionService({
    profiles: buildCliProfiles({ codexBin: FAKE, codexCwd: TMP }, ['dsh', 'codex']),
    sessionsFile: join(TMP, `sessions-${Math.random().toString(36).slice(2)}.json`),
    env: { ...process.env, FAKE_CODEX_STATE: FAKE_STATE },
    ...overrides,
  });
}

function decodeRelay(result) {
  const text = Buffer.from(result.body, 'base64').toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: result.status, headers: result.headers, text, json };
}

function relay(service, method, path, body, headers = [['content-type', 'application/json']]) {
  return handleCodexRelay(service, {
    method,
    route: matchCliAgentPath(path),
    basePath: '/dsh/dev',
    body: body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    headers,
  }).then(decodeRelay);
}

test('cli profiles and generic agent routing', () => {
  assert.equal(cliAgentPaths().includes('codex/'), true);
  assert.equal(buildCliProfiles({ codexBin: FAKE, codexCwd: TMP }, ['dsh']).length, 0);
  const profiles = buildCliProfiles({ codexBin: FAKE, codexCwd: TMP, codexTimeoutSec: 30 }, ['dsh', 'codex']);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].id, 'codex');
  assert.equal(profiles[0].command, FAKE);
  assert.deepEqual(profiles[0].args, ['app-server']);
  assert.equal(profiles[0].cwd, TMP);
  assert.equal(profiles[0].timeoutMs, 30000);
  assert.equal(buildCliProfiles({ codexBin: FAKE, codexCwd: TMP }, ['dsh', 'codex'])[0].timeoutMs, 180000);
  assert.throws(() => buildCliProfiles({ codexBin: FAKE, codexCwd: join(TMP, 'nope') }, ['dsh', 'codex']), /not an existing directory/);
  assert.equal(defaultSessionsFile({ agentStatusFile: '/x/state/dsh-agent-state.json' }), '/x/state/agent-sessions.json');
  assert.equal(defaultSessionsFile({ agentStatusFile: '/x/state/dsh-agent-state.json', sessionsFile: '/y/s.json' }), '/y/s.json');

  assert.deepEqual(matchCliAgentPath('/codex'), { agentId: 'codex', bare: true, sub: '/', search: '' });
  assert.deepEqual(matchCliAgentPath('/codex/api/sessions?since=3'), { agentId: 'codex', bare: false, sub: '/api/sessions', search: '?since=3' });
  assert.equal(matchCliAgentPath('/codexfoo'), null);
  assert.equal(matchCliAgentPath('/dsh/dev/codex'), null);
  assert.equal(matchCliAgentPath('/'), null);
  assert.deepEqual(matchCodexPath('/codex/api/sessions'), { bare: false, sub: '/api/sessions', search: '' });
  assert.deepEqual(parseJsonBody(Buffer.from('{"text":"hi"}'), 'application/json'), { value: { text: 'hi' } });
  assert.deepEqual(parseJsonBody(Buffer.alloc(0), 'application/json'), { value: {} });
  assert.deepEqual(parseJsonBody(Buffer.from('{bad'), 'application/json'), { error: 'invalid_json' });
  assert.deepEqual(parseJsonBody(Buffer.from('[1]'), 'application/json'), { error: 'invalid_body' });
});

test('session service: create, send, stream, poll, rename, delete, busy and errors', async () => {
  const service = makeService();
  try {
    assert.equal(service.enabled, true);
    const probed = await service.probe();
    assert.equal(probed[0].available, true);
    assert.match(service.version, /codex-cli 0\.180\.0-fake/);
    assert.equal(service.available, true);

    const created = service.createSession('codex', {});
    assert.equal(created.ok, true);
    const id = created.session.id;
    assert.equal(created.session.title, '');
    assert.equal(created.session.running, false);

    const listed = service.listSessions('codex');
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.agent.available, true);

    const sent = service.sendMessage('codex', id, '只回复数字：1+1 等于几？');
    assert.equal(sent.ok, true);
    assert.equal(sent.session.running, true);
    assert.equal(sent.session.messages[0].role, 'user');
    assert.equal(sent.session.title, '只回复数字：1+1 等于几？');
    const busy = service.sendMessage('codex', id, 'second');
    assert.equal(busy.ok, false);
    assert.equal(busy.error, 'busy');

    await waitFor(() => !service.getSession('codex', id).session.running);
    const done = service.getSession('codex', id).session;
    assert.equal(done.state, 'idle');
    assert.equal(done.messages.length, 2);
    assert.equal(done.messages[1].role, 'assistant');
    assert.equal(done.messages[1].status, 'done');
    assert.match(done.messages[1].text, /working\n2\n/);

    const unchanged = service.getSession('codex', id, { since: done.rev });
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.rev, done.rev);
    const full = service.getSession('codex', id, { since: done.rev + 1 });
    assert.equal(full.unchanged, undefined);
    assert.equal(full.session.messages.length, 2);

    const renamed = service.renameSession('codex', id, '  数学  作业  ');
    assert.equal(renamed.ok, true);
    assert.equal(renamed.session.title, '数学 作业');
    assert.equal(service.renameSession('codex', id, '   ').error, 'invalid_title');

    // failed turn keeps the error message visible
    service.sendMessage('codex', id, 'FAIL please');
    await waitFor(() => !service.getSession('codex', id).session.running);
    const failed = service.getSession('codex', id).session;
    assert.equal(failed.state, 'error');
    assert.equal(failed.messages.at(-1).status, 'failed');
    assert.match(failed.messages.at(-1).error, /fake failure/);

    // approval request is declined and the turn continues
    service.sendMessage('codex', id, 'APPROVAL please');
    await waitFor(() => !service.getSession('codex', id).session.running);
    const approved = service.getSession('codex', id).session;
    assert.equal(approved.state, 'idle');
    assert.match(approved.messages.at(-1).text, /declined ok/);

    // empty / too long / unknown session
    assert.equal(service.sendMessage('codex', id, '   ').error, 'empty_message');
    assert.equal(service.sendMessage('codex', 's-missing', 'hi').error, 'not_found');
    assert.equal(service.sendMessage('codex', id, 'x'.repeat(32001)).error, 'message_too_long');

    // delete removes it from the list and a second delete is not_found
    assert.equal(service.deleteSession('codex', id).ok, true);
    assert.equal(service.getSession('codex', id).error, 'not_found');
    assert.equal(service.deleteSession('codex', id).error, 'not_found');
    assert.equal(service.hasAgent('nope'), false);
    assert.equal(service.listSessions('nope').error, 'agent_disabled');
  } finally {
    service.dispose();
  }
});

test('session service: stop interrupts a running turn; persistence and thread resume', async () => {
  const sessionsFile = join(TMP, 'persist-sessions.json');
  let service = makeService({ sessionsFile });
  let id;
  try {
    await service.probe();
    id = service.createSession('codex', { title: 'resume me' }).session.id;
    service.sendMessage('codex', id, 'SLEEP now');
    await waitFor(() => service.getSession('codex', id).session.messages.some((m) => m.role === 'assistant' && m.text.includes('step-1')));
    const stoppedPromise = service.stopSession('codex', id);
    await waitFor(() => !service.getSession('codex', id).session.running, 5000);
    const stopped = await stoppedPromise;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.session.running, false);
    assert.equal(stopped.session.state, 'idle');
    const last = stopped.session.messages.at(-1);
    assert.equal(last.role, 'assistant');
    assert.equal(last.status, 'stopped');
    assert.match(last.text, /step-1/);

    // A second stop on an idle session is a no-op success.
    const again = await service.stopSession('codex', id);
    assert.equal(again.ok, true);
    const firstStored = JSON.parse(readFileSync(sessionsFile, 'utf8'));
    const cliThreadId = firstStored.sessions[0].cliSessionId;
    assert.match(cliThreadId, /^thread-\d+$/);
    assert.match(readFileSync(FAKE_STATE, 'utf8'), new RegExp(`"${cliThreadId}"`));

    // Simulate a bridge restart: same file, new service; the stored thread is resumed.
    service.dispose();
    service = makeService({ sessionsFile });
    await service.probe();
    const restored = service.getSession('codex', id).session;
    assert.equal(restored.title, 'resume me');
    assert.equal(restored.messages.length, 2);
    assert.equal(restored.rev, firstStored.sessions[0].rev);
    assert.equal(
      service.getSession('codex', id, { since: restored.rev }).unchanged,
      true,
      'a persisted rev keeps an unchanged poll identical after a restart',
    );
    service.sendMessage('codex', id, 'continue');
    await waitFor(() => !service.getSession('codex', id).session.running);
    const resumed = service.getSession('codex', id).session;
    assert.equal(resumed.state, 'idle');
    assert.match(resumed.messages.at(-1).text, /working/);
    const stored = JSON.parse(readFileSync(sessionsFile, 'utf8'));
    assert.equal(stored.version, 1);
    assert.equal(stored.sessions[0].title, 'resume me');
    assert.equal(stored.sessions[0].cliSessionId, cliThreadId);
    assert.ok(stored.sessions[0].rev > restored.rev);
  } finally {
    service.dispose();
  }
});

test('session service: unavailable agent and disabled service', async () => {
  const service = makeService({
    profiles: buildCliProfiles({ codexBin: join(TMP, 'no-such-codex'), codexCwd: TMP }, ['dsh', 'codex']),
  });
  try {
    await service.probe();
    assert.equal(service.available, false);
    assert.equal(service.info().agents[0].available, false);
    const id = service.createSession('codex', {}).session.id;
    assert.equal(service.sendMessage('codex', id, 'hi').error, 'agent_unavailable');
  } finally {
    service.dispose();
  }
  const disabled = new AgentSessionService({ profiles: [], sessionsFile: null });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.available, false);
  assert.equal(disabled.listSessions('codex').error, 'agent_disabled');
  assert.equal(disabled.createSession('codex', {}).error, 'agent_disabled');
  disabled.dispose();
});

test('hub relay adapter: session API, errors and removed Codex page', async () => {
  const service = makeService();
  try {
    await service.probe();
    const status = await relay(service, 'GET', '/codex/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.agent.id, 'codex');
    assert.equal(status.json.agent.available, true);

    const page = await relay(service, 'GET', '/codex/');
    assert.equal(page.status, 404);
    assert.equal(page.json.ok, false);

    const created = await relay(service, 'POST', '/codex/api/sessions', {});
    assert.equal(created.status, 201);
    const id = created.json.session.id;
    const listed = await relay(service, 'GET', '/codex/api/sessions');
    assert.equal(listed.status, 200);
    assert.equal(listed.json.sessions.length, 1);
    assert.equal(listed.json.sessions[0].messages, undefined);

    const sent = await relay(service, 'POST', `/codex/api/sessions/${id}/messages`, { text: 'relay hi' });
    assert.equal(sent.status, 202);
    assert.equal(sent.json.session.running, true);
    const busy = await relay(service, 'POST', `/codex/api/sessions/${id}/messages`, { text: 'again' });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.error, 'busy');

    await waitFor(() => !service.getSession('codex', id).session.running);
    const snapshot = await relay(service, 'GET', `/codex/api/sessions/${id}?since=0`);
    assert.equal(snapshot.status, 200);
    assert.match(snapshot.json.session.messages.at(-1).text, /working/);
    const rev = snapshot.json.session.rev;
    const unchanged = await relay(service, 'GET', `/codex/api/sessions/${id}?since=${rev}`);
    assert.equal(unchanged.json.unchanged, true);

    const renamed = await relay(service, 'POST', `/codex/api/sessions/${id}/rename`, { title: 'relay title' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.session.title, 'relay title');
    assert.equal((await relay(service, 'POST', `/codex/api/sessions/${id}/rename`, { title: '  ' })).status, 400);

    assert.equal((await relay(service, 'POST', `/codex/api/sessions/${id}/messages`, { text: '' })).status, 400);
    assert.equal((await relay(service, 'POST', `/codex/api/sessions/${id}/messages`, '{bad')).status, 400);
    assert.equal((await relay(service, 'GET', '/codex/api/sessions/s-nope')).status, 404);
    assert.equal((await relay(service, 'GET', '/codex/api/sessions/s%2Fbad')).status, 404);
    assert.equal((await relay(service, 'PATCH', `/codex/api/sessions/${id}`)).status, 405);
    assert.equal((await relay(service, 'GET', '/codex/nope')).status, 404);

    const bare = await relay(service, 'GET', '/codex');
    assert.equal(bare.status, 302);
    assert.deepEqual(bare.headers.find(([name]) => name === 'location'), ['location', '/dsh/dev/codex/']);

    const deleted = await relay(service, 'DELETE', `/codex/api/sessions/${id}`);
    assert.equal(deleted.status, 200);
    assert.equal((await relay(service, 'GET', `/codex/api/sessions/${id}`)).status, 404);

    const disabled = await relay(new AgentSessionService({ profiles: [] }), 'GET', '/codex/api/sessions');
    assert.equal(disabled.status, 404);
    assert.equal(disabled.json.error, 'agent_disabled');
  } finally {
    service.dispose();
  }
});

test('direct listener: token redirect, session API, removed page and DSH fallback', async () => {
  const service = makeService();
  await service.probe();
  const dshRequests = [];
  const auth = {
    async request(method, path) {
      dshRequests.push([method, path]);
      return { status: 200, headers: [['content-type', 'text/plain']], body: Buffer.from(`dsh:${method}:${path}`).toString('base64') };
    },
  };
  const direct = await startDirectServer(
    { directListen: '127.0.0.1:0', directToken: DIRECT_TOKEN, deviceId: 'dev', version: 'test' },
    auth,
    service,
  );
  const base = `http://127.0.0.1:${direct.port}`;
  try {
    // Token exchange for the API works like the page did (302 + cookie), then cookie requests.
    const exchanged = await fetch(`${base}/dsh/dev/codex/api/sessions?token=${DIRECT_TOKEN}`, { redirect: 'manual' });
    assert.equal(exchanged.status, 302);
    assert.match(exchanged.headers.get('set-cookie') ?? '', /rustdevice_dsh_direct=/);
    const jsonFetch = async (path, options = {}) => {
      const response = await fetch(`${base}${path}`, options);
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_) {}
      return { response, status: response.status, data };
    };
    const headers = { cookie: COOKIE, 'content-type': 'application/json' };
    const listed = await jsonFetch('/dsh/dev/codex/api/sessions', { headers: { cookie: COOKIE } });
    assert.equal(listed.status, 200);
    assert.equal(listed.data.ok, true);
    // The old HTML page is gone; the app renders its own agent panel.
    const page = await jsonFetch('/dsh/dev/codex/', { headers: { cookie: COOKIE } });
    assert.equal(page.status, 404);
    assert.equal(dshRequests.length, 0, 'agent paths must never reach DSH');

    const created = await jsonFetch('/dsh/dev/codex/api/sessions', { method: 'POST', headers, body: '{}' });
    assert.equal(created.status, 201);
    const id = created.data.session.id;
    const sent = await jsonFetch(`/dsh/dev/codex/api/sessions/${id}/messages`, { method: 'POST', headers, body: JSON.stringify({ text: 'direct hi' }) });
    assert.equal(sent.status, 202);
    await waitFor(() => !service.getSession('codex', id).session.running);
    const snapshot = await jsonFetch(`/dsh/dev/codex/api/sessions/${id}`, { headers: { cookie: COOKIE } });
    assert.match(snapshot.data.session.messages.at(-1).text, /working/);
    const stopped = await jsonFetch(`/dsh/dev/codex/api/sessions/${id}/stop`, { method: 'POST', headers, body: '{}' });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.session.running, false);
    const renamed = await jsonFetch(`/dsh/dev/codex/api/sessions/${id}/rename`, { method: 'POST', headers, body: JSON.stringify({ title: 'direct title' }) });
    assert.equal(renamed.data.session.title, 'direct title');
    const deleted = await jsonFetch(`/dsh/dev/codex/api/sessions/${id}`, { method: 'DELETE', headers });
    assert.equal(deleted.status, 200);

    // Every other path under /dsh/<id>/ stays on the DSH proxy.
    const dsh = await fetch(`${base}/dsh/dev/api/echo?keep=1`, { headers: { cookie: COOKIE } });
    assert.equal(dsh.status, 200);
    assert.equal(await dsh.text(), 'dsh:GET:/api/echo?keep=1');
    assert.deepEqual(dshRequests, [['GET', '/api/echo?keep=1']]);
  } finally {
    direct.close();
    service.dispose();
  }
});
