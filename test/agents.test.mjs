// Multi-agent (DSH + Codex) checks for the renamed agent bridge: catalog/validation, path routing,
// Codex probe/runner (fake codex binary), direct-listener page/API/SSE, hub relay adapter, register
// payload and agent-host config/bridge args. Run with: node --test test/
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, test } from 'node:test';

import {
  buildAgents,
  buildRegisterPayload,
  dshStateFromHostState,
  parseAgentsSpec,
  resolveBridgeAgentIds,
  validateAgents,
} from '../src/agents/catalog.mjs';
import { matchCodexPath } from '../src/agents/route.mjs';
import { probeCodex } from '../src/agents/codex-probe.mjs';
import { CodexRunner } from '../src/agents/codex-runner.mjs';
import { registerPayload } from '../src/bridge/hub.mjs';
import { parseArgs as parseBridgeArgs } from '../src/bridge/args.mjs';
import { AgentHost } from '../src/agent/supervisor.mjs';
import { loadConfig } from '../src/agent/config.mjs';
import { parseArgs as parseAgentArgs } from '../src/agent/args.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'rustdevice-agents-test-'));
const FAKE = join(TMP, 'fake-codex');
const FAKE_SCRIPT = `#!/usr/bin/env node
import process from 'node:process';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('codex-cli 0.180.0-fake\\n');
  process.exit(0);
}
if (argv[0] === 'exec') {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (prompt.includes('SLEEP')) {
    process.stdout.write('step-1\\n');
    await sleep(30000);
    process.stdout.write('step-2\\n');
    process.exit(0);
  }
  if (prompt.includes('FAIL')) {
    process.stderr.write('fake failure line\\n');
    process.exit(3);
  }
  process.stdout.write('working\\n');
  await sleep(80);
  process.stderr.write('progress: 1+1=2\\n');
  await sleep(80);
  process.stdout.write('2\\n');
  process.exit(0);
}
process.stderr.write('unexpected args\\n');
process.exit(2);
`;
writeFileSync(FAKE, FAKE_SCRIPT, { mode: 0o755 });
chmodSync(FAKE, 0o755);
const DIRECT_TOKEN = 'test-direct-token-1234';
const COOKIE = `rustdevice_dsh_direct=${DIRECT_TOKEN}`;
const MISSING_BIN = join(TMP, 'no-such-codex-binary');

after(() => rmSync(TMP, { recursive: true, force: true }));

async function waitFor(predicate, timeoutMs = 6000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitFor timed out');
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {}
  return { response, status: response.status, data, text };
}

test('agents/catalog: --agents parsing, DSH state mapping, list building and validation', () => {
  assert.deepEqual(parseAgentsSpec(undefined), ['dsh', 'codex']);
  assert.deepEqual(parseAgentsSpec('auto'), ['dsh', 'codex']);
  assert.deepEqual(parseAgentsSpec('dsh'), ['dsh']);
  assert.deepEqual(parseAgentsSpec('dsh,codex'), ['dsh', 'codex']);
  assert.deepEqual(parseAgentsSpec('codex,dsh'), ['dsh', 'codex']);
  assert.deepEqual(parseAgentsSpec('dsh,codex', { noCodex: true }), ['dsh']);
  assert.deepEqual(parseAgentsSpec('auto', { noCodex: true }), ['dsh']);
  assert.throws(() => parseAgentsSpec('bogus'), /--agents/);
  assert.throws(() => parseAgentsSpec('codex'), /include dsh/);
  assert.throws(() => parseAgentsSpec('dsh,foo'), /--agents/);

  assert.equal(dshStateFromHostState('managed'), 'managed');
  assert.equal(dshStateFromHostState('starting'), 'managed');
  assert.equal(dshStateFromHostState('external_detected'), 'external');
  assert.equal(dshStateFromHostState('dsh_missing'), 'offline');
  assert.equal(dshStateFromHostState('error'), 'offline');
  assert.equal(dshStateFromHostState(undefined, { spawnDsh: true }), 'managed');
  assert.equal(dshStateFromHostState(undefined, { spawnDsh: false }), 'external');

  const both = buildAgents({ ids: ['dsh', 'codex'], dshState: 'external', codexAvailable: true });
  assert.deepEqual(both, [
    { id: 'dsh', name: 'DeepSeek Harness', kind: 'dsh', path: '', state: 'external' },
    { id: 'codex', name: 'Codex', kind: 'codex', path: 'codex/', state: 'available' },
  ]);
  const onlyDsh = buildAgents({ ids: ['dsh'], dshState: 'managed', codexAvailable: true });
  assert.deepEqual(onlyDsh.map((agent) => agent.id), ['dsh']);
  assert.equal(buildAgents({ ids: ['dsh', 'codex'], dshState: 'bogus', codexAvailable: false })[0].state, 'offline');
  assert.equal(buildAgents({ ids: ['dsh', 'codex'], codexAvailable: false })[1].state, 'unavailable');

  assert.equal(validateAgents(both).length, 2);
  assert.equal(validateAgents(null), null);
  assert.equal(validateAgents([]), null);
  assert.equal(validateAgents([{ ...both[0], id: 'Bad' }]), null);
  assert.equal(validateAgents([both[0], { ...both[1], id: 'dsh' }]), null, 'duplicate ids rejected');
  assert.equal(validateAgents([{ ...both[0], state: 'bad state' }]), null);
  assert.equal(validateAgents([{ ...both[0], name: 'bad/name' }]), null);
  assert.equal(validateAgents([{ ...both[0], name: 'x'.repeat(33) }]), null);
  assert.equal(validateAgents([{ ...both[0], name: 'bad\u0007name' }]), null);
  assert.equal(validateAgents([{ ...both[1], path: 'codex' }]), null);
  assert.equal(validateAgents([{ ...both[1], path: '../x/' }]), null);
  assert.equal(validateAgents(Array.from({ length: 9 }, (_, i) => ({ ...both[0], id: `a${i}` }))), null);
  assert.equal(validateAgents([{ ...both[0], extra: 'ignored' }])[0].id, 'dsh');

  const payload = buildRegisterPayload({ direct: null, agents: both });
  assert.equal(payload.type, 'register');
  assert.equal(payload.direct, null);
  assert.deepEqual(payload.agents, both);
  const broken = buildRegisterPayload({ direct: null, agents: [{ id: 'X' }] });
  assert.equal('agents' in broken, false, 'invalid agents are omitted as a whole');
  assert.equal(broken.direct, null);

  assert.deepEqual(resolveBridgeAgentIds({}), ['dsh', 'codex']);
  assert.deepEqual(resolveBridgeAgentIds({ noCodex: true }), ['dsh']);
  assert.deepEqual(resolveBridgeAgentIds({ agentsCatalog: [{ id: 'dsh' }] }), ['dsh']);
  assert.deepEqual(resolveBridgeAgentIds({ agentsCatalog: [{ id: 'codex' }] }), ['dsh', 'codex']);
});

test('agents/route: only /codex and /codex/... leave the DSH namespace', () => {
  assert.deepEqual(matchCodexPath('/codex'), { bare: true, sub: '/', search: '' });
  assert.deepEqual(matchCodexPath('/codex/'), { bare: false, sub: '/', search: '' });
  assert.deepEqual(matchCodexPath('/codex/api/run'), { bare: false, sub: '/api/run', search: '' });
  assert.deepEqual(matchCodexPath('/codex/api/status?offset=7'), { bare: false, sub: '/api/status', search: '?offset=7' });
  assert.deepEqual(matchCodexPath('/codex?a=1'), { bare: true, sub: '/', search: '?a=1' });
  // Traversal-looking subpaths stay inside the Codex namespace (they are answered 404 by the
  // handler and never proxied to DSH or used as filesystem paths).
  assert.deepEqual(matchCodexPath('/codex/../x'), { bare: false, sub: '/../x', search: '' });
  for (const path of ['/', '/api/run', '/codexfoo', '/codex-parser', '/dsh/id/codex']) {
    assert.equal(matchCodexPath(path), null, path);
  }
});

test('agents/codex probe: fake binary is available, missing binary is not', async () => {
  const found = await probeCodex(FAKE);
  assert.equal(found.available, true);
  assert.match(found.version, /codex-cli 0\.180\.0-fake/);
  const missing = await probeCodex(MISSING_BIN);
  assert.equal(missing.available, false);
  assert.equal(missing.version, null);
});

test('agents/codex runner: streams stdout+stderr, supports offsets, busy, stop, timeout and errors', async () => {
  const runner = new CodexRunner({ bin: FAKE, cwd: TMP, timeoutMs: 5000 });
  const started = runner.start('只回复数字：1+1 等于几？');
  assert.equal(started.ok, true);
  assert.equal(started.state, 'running');
  const busy = runner.start('second task');
  assert.equal(busy.ok, false);
  assert.equal(busy.busy, true);
  await waitFor(() => runner.job && runner.job.state !== 'running');
  const snapshot = runner.snapshot(0);
  assert.equal(snapshot.state, 'done');
  assert.equal(snapshot.exitCode, 0);
  assert.equal(snapshot.running, false);
  assert.ok(snapshot.chunks.every((chunk) => chunk.stream === 'stdout' || chunk.stream === 'stderr'));
  assert.ok(snapshot.chunks.some((chunk) => chunk.stream === 'stdout'));
  assert.ok(snapshot.chunks.some((chunk) => chunk.stream === 'stderr'));
  const output = snapshot.chunks.map((chunk) => chunk.text).join('');
  assert.match(output, /working/);
  assert.match(output, /progress: 1\+1=2/);
  assert.match(output, /2\n/);
  // Offset replay: nothing new after the end; a middle offset yields the tail only.
  const tail = runner.snapshot(snapshot.offset);
  assert.deepEqual(tail.chunks, []);
  assert.equal(tail.offset, snapshot.offset);
  const middle = runner.snapshot(1);
  assert.ok(middle.chunks.length > 0);
  assert.equal(middle.chunks.map((chunk) => chunk.text).join('').length, output.length - 1);
  // No-offset status returns metadata only.
  assert.deepEqual(runner.snapshot().chunks, []);

  // A prompt starting with '-' goes over stdin, not argv.
  const dash = new CodexRunner({ bin: FAKE, cwd: TMP, timeoutMs: 5000 });
  assert.equal(dash.start('-1 + 1 ?').ok, true);
  await waitFor(() => dash.job && dash.job.state !== 'running');
  assert.match(dash.snapshot(0).chunks.map((chunk) => chunk.text).join(''), /2\n/);

  // stop(): boots a long-running job, then kills it.
  await waitFor(() => true);
  const stopper = new CodexRunner({ bin: FAKE, cwd: TMP, timeoutMs: 10000 });
  assert.equal(stopper.start('SLEEP').ok, true);
  await waitFor(() => stopper.snapshot(0).chunks.length > 0);
  const stopResult = stopper.stop();
  assert.equal(stopResult.ok, true);
  assert.equal(stopResult.stopRequested, true);
  await waitFor(() => stopper.job.state !== 'running');
  assert.equal(stopper.job.state, 'stopped');
  assert.equal(stopper.stop().running, false);

  // timeout: the runner kills the child and marks the job as timeout.
  const timed = new CodexRunner({ bin: FAKE, cwd: TMP, timeoutMs: 250 });
  assert.equal(timed.start('SLEEP').ok, true);
  await waitFor(() => timed.job.state !== 'running', 8000);
  assert.equal(timed.job.state, 'timeout');
  assert.match(timed.job.error, /timed out/);

  // non-zero exit: error state with the exit code and stderr still captured.
  const failing = new CodexRunner({ bin: FAKE, cwd: TMP, timeoutMs: 5000 });
  assert.equal(failing.start('FAIL').ok, true);
  await waitFor(() => failing.job.state !== 'running');
  const failed = failing.snapshot(0);
  assert.equal(failed.state, 'error');
  assert.equal(failed.exitCode, 3);
  assert.match(failed.error, /codex exited with code 3/);
  assert.match(failed.chunks.map((chunk) => chunk.text).join(''), /fake failure line/);

  // validation + spawn failure
  assert.deepEqual(failing.start('   '), { ok: false, error: 'empty_prompt' });
  const broken = new CodexRunner({ bin: MISSING_BIN, cwd: TMP, timeoutMs: 5000 });
  assert.equal(broken.start('hello').ok, true);
  await waitFor(() => broken.job.state !== 'running');
  assert.equal(broken.job.state, 'error');
  assert.match(broken.job.error, /failed to start/);

  // dispose kills a running job so shutdown cannot leave an orphan.
  const disposed = new CodexRunner({ bin: FAKE, cwd: TMP, timeoutMs: 10000 });
  assert.equal(disposed.start('SLEEP').ok, true);
  disposed.dispose();
  assert.equal(disposed.job.state, 'stopped');
});


test('bridge register payload: agents list with live DSH state, direct field unchanged, catalog/no-codex', () => {
  const direct = { hosts: ['127.0.0.1'], port: 21123, token: 'd'.repeat(24) };
  const baseArgs = { spawnDsh: true, agentStatusFile: null, noCodex: false, agentsCatalog: null };
  const managed = registerPayload(baseArgs, direct, { available: true });
  assert.equal(managed.type, 'register');
  assert.deepEqual(managed.direct, { hosts: ['127.0.0.1'], port: 21123, token: 'd'.repeat(24) });
  assert.deepEqual(managed.agents, [
    { id: 'dsh', name: 'DeepSeek Harness', kind: 'dsh', state: 'managed', path: '' },
    { id: 'codex', name: 'Codex', kind: 'codex', state: 'available', path: 'codex/' },
  ]);
  assert.deepEqual(JSON.stringify(managed.direct), JSON.stringify(direct));

  const externalState = join(TMP, 'state-external.json');
  writeFileSync(externalState, JSON.stringify({ state: 'external_detected', mode: 'external', since: 10 }));
  const external = registerPayload({ spawnDsh: false, agentStatusFile: externalState, noCodex: false, agentsCatalog: null }, null, { available: false });
  assert.equal(external.direct, null);
  assert.deepEqual(external.agents.map((agent) => [agent.id, agent.state]), [['dsh', 'external'], ['codex', 'unavailable']]);

  const offlineState = join(TMP, 'state-offline.json');
  writeFileSync(offlineState, JSON.stringify({ state: 'dsh_missing', mode: 'managed', since: 10 }));
  const offline = registerPayload({ spawnDsh: true, agentStatusFile: offlineState, noCodex: false, agentsCatalog: null }, null, { available: true });
  assert.equal(offline.agents[0].state, 'offline');
  assert.equal(offline.agents[1].state, 'available');

  // No codex service at all -> only DSH is advertised.
  const noCodexService = registerPayload({ spawnDsh: false, agentStatusFile: null, noCodex: false, agentsCatalog: null }, null, null);
  assert.deepEqual(noCodexService.agents.map((agent) => agent.id), ['dsh']);
  assert.equal(noCodexService.agents[0].state, 'external');

  // --no-codex closes codex even with a service available.
  const disabled = registerPayload({ spawnDsh: true, agentStatusFile: null, noCodex: true, agentsCatalog: null }, direct, { available: true });
  assert.deepEqual(disabled.agents.map((agent) => agent.id), ['dsh']);
  assert.equal('codex' in disabled.agents, false);

  // catalog from agent-host keeps order/ids (DSH is always the relay root).
  const catalogArgs = {
    spawnDsh: true,
    agentStatusFile: null,
    noCodex: false,
    agentsCatalog: [
      { id: 'dsh', name: 'DeepSeek Harness', kind: 'dsh', state: 'managed', path: '' },
      { id: 'codex', name: 'Codex', kind: 'codex', state: 'available', path: 'codex/' },
    ],
  };
  assert.deepEqual(registerPayload(catalogArgs, null, { available: false }).agents.map((agent) => agent.id), ['dsh', 'codex']);
});

test('agent-host: bridge args, config defaults and --agents/--no-codex/--codex-* parsing', async () => {
  const configPath = join(TMP, 'agent-config.json');
  writeFileSync(configPath, JSON.stringify({ hubUrl: 'http://127.0.0.1:21122', hubToken: 'hub-token-xyz', deviceId: 'dev', name: 'Dev' }), { mode: 0o600 });
  const cfg = await loadConfig({ config: configPath });
  assert.deepEqual(cfg.agentIds, ['dsh', 'codex']);
  assert.equal(cfg.agentsSpec, 'auto');
  assert.equal(cfg.codexBin, 'codex');
  const expectedDefaultCwd = existsSync('/home/qunikin') ? '/home/qunikin' : homedir();
  assert.equal(cfg.codexCwd, expectedDefaultCwd);
  assert.deepEqual((await loadConfig({ config: configPath, agents: 'dsh' })).agentIds, ['dsh']);
  assert.deepEqual((await loadConfig({ config: configPath, noCodex: true })).agentIds, ['dsh']);
  assert.deepEqual((await loadConfig({ config: configPath, agents: 'dsh,codex' })).agentIds, ['dsh', 'codex']);
  const custom = await loadConfig({ config: configPath, codexBin: FAKE, codexCwd: TMP });
  assert.equal(custom.codexBin, FAKE);
  assert.equal(custom.codexCwd, TMP);
  await assert.rejects(() => loadConfig({ config: configPath, codexCwd: join(TMP, 'missing-dir') }), /codexCwd/);
  await assert.rejects(() => loadConfig({ config: configPath, agents: 'bogus' }), /--agents/);

  const parsed = parseAgentArgs(['--agents', 'dsh', '--codex-bin', FAKE, '--codex-cwd', TMP, '--no-codex']);
  assert.equal(parsed.agents, 'dsh');
  assert.equal(parsed.codexBin, FAKE);
  assert.equal(parsed.codexCwd, TMP);
  assert.equal(parsed.noCodex, true);

  // AgentHost.bridgeArgs carries the catalog decided by agent-host plus codex flags.
  const baseConfig = {
    hubUrl: 'http://127.0.0.1:21122',
    hubToken: 'hub-token-xyz',
    deviceId: 'dev',
    name: 'Dev',
    mode: 'managed',
    paths: { stateFile: join(TMP, 'state.json'), capabilitiesFile: join(TMP, 'caps.json') },
    directListen: 'off',
    agentIds: ['dsh', 'codex'],
    codexBin: FAKE,
    codexCwd: TMP,
  };
  const host = new AgentHost(baseConfig);
  host.state = 'managed';
  host.codexProbe = { available: true, version: 'codex-cli 0.180.0-fake' };
  const argv = host.bridgeArgs();
  assert.equal(argv[argv.indexOf('--hub') + 1], 'http://127.0.0.1:21122');
  assert.equal(argv[argv.indexOf('--direct-listen') + 1], 'off');
  const catalog = JSON.parse(argv[argv.indexOf('--agents-json') + 1]);
  assert.deepEqual(catalog.map((agent) => [agent.id, agent.state]), [['dsh', 'managed'], ['codex', 'available']]);
  assert.equal(catalog[1].path, 'codex/');
  assert.equal(argv[argv.indexOf('--codex-bin') + 1], FAKE);
  assert.equal(argv[argv.indexOf('--codex-cwd') + 1], TMP);
  assert.equal(argv.includes('--no-codex'), false);
  assert.equal(argv.includes('--hub-token-stdin'), true);
  assert.equal(argv.includes('--dsh-url-stdin'), true);
  assert.equal(argv.includes('--agent-status-file'), true);
  assert.equal(argv.includes('--capabilities-file'), true);

  const noCodexHost = new AgentHost({ ...baseConfig, agentIds: ['dsh'] });
  noCodexHost.state = 'external_detected';
  const argv2 = noCodexHost.bridgeArgs();
  assert.equal(argv2.includes('--no-codex'), true);
  assert.equal(argv2.includes('--codex-bin'), false);
  assert.equal(argv2.includes('--codex-cwd'), false);
  assert.deepEqual(JSON.parse(argv2[argv2.indexOf('--agents-json') + 1]).map((agent) => [agent.id, agent.state]), [['dsh', 'external']]);

  // bridge CLI accepts the new flags and validates them.
  const bridgeBase = ['--hub', 'http://127.0.0.1:21122', '--token', 'hub-token-xyz', '--dsh-url', 'http://127.0.0.1:3080/?token=abc'];
  const bridgeArgs = parseBridgeArgs([...bridgeBase, '--codex-bin', FAKE, '--codex-cwd', TMP, '--codex-timeout', '30', '--no-codex']);
  assert.equal(bridgeArgs.codexBin, FAKE);
  assert.equal(bridgeArgs.codexCwd, TMP);
  assert.equal(bridgeArgs.codexTimeoutSec, 30);
  assert.equal(bridgeArgs.noCodex, true);
  assert.deepEqual(resolveBridgeAgentIds(bridgeArgs), ['dsh']);
  const catalogJson = JSON.stringify([
    { id: 'dsh', name: 'DeepSeek Harness', kind: 'dsh', state: 'managed', path: '' },
    { id: 'codex', name: 'Codex', kind: 'codex', state: 'available', path: 'codex/' },
  ]);
  const bridgeArgs2 = parseBridgeArgs([...bridgeBase, '--agents-json', catalogJson]);
  assert.deepEqual(resolveBridgeAgentIds(bridgeArgs2), ['dsh', 'codex']);
  assert.throws(() => parseBridgeArgs([...bridgeBase, '--agents-json', '{bad']), /--agents-json/);
  assert.throws(() => parseBridgeArgs([...bridgeBase, '--codex-timeout', '0']), /--codex-timeout/);
  assert.throws(() => parseBridgeArgs([...bridgeBase, '--codex-timeout', '601']), /--codex-timeout/);
  assert.throws(
    () => parseBridgeArgs([...bridgeBase, '--agents-json', JSON.stringify([{ id: 'other', name: 'Other', kind: 'other', state: 'ready', path: '' }])]),
    /known agents/,
  );
});
