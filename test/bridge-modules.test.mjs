// Lightweight, dependency-free module checks for the split bridge/agent-host/direct layout.
// Run with: node --test test/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sanitizedChildEnv } from '../src/lib/env.mjs';
import { withTimeout } from '../src/lib/timeout.mjs';
import { isUnsafeUpstreamPath, normalizeUpstreamPath } from '../src/lib/upstream-path.mjs';
import { mapAgentStatus } from '../src/bridge/agent-status.mjs';
import { redactDiagnostic } from '../src/bridge/spawner.mjs';
import * as bridgeEntry from '../src/bridge.mjs';
import * as directEntry from '../src/direct.mjs';
import {
  directCookie,
  directHosts,
  parseListen,
  queryWithoutToken,
  requestAuthorized,
  resolveDirectToken,
  safeEqual,
} from '../src/direct/auth.mjs';
import { startDirectServer } from '../src/direct/server.mjs';

test('lib/env: strips RustDevice/DSH secrets and applies explicit overrides', () => {
  const base = {
    PATH: '/usr/bin',
    DSH_HOME: '/base/dsh',
    DSH_PROFILE_DIR: '/secret/profile',
    DSH_WEB_URL: 'http://127.0.0.1:3080/?token=x',
    DSH_SESSION_ID: 'session',
    DSH_LAUNCH_TOKEN: 'secret',
    RUSTDEVICE_HUB_TOKEN: 'secret',
    rustdevice_host_capabilities_file: '/tmp/caps.json',
  };
  const env = sanitizedChildEnv(base, { DSH_HOME: '/managed/dsh' });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.DSH_HOME, '/managed/dsh');
  for (const key of ['DSH_PROFILE_DIR', 'DSH_WEB_URL', 'DSH_SESSION_ID', 'DSH_LAUNCH_TOKEN', 'RUSTDEVICE_HUB_TOKEN', 'rustdevice_host_capabilities_file']) {
    assert.equal(key in env, false, key);
  }
  assert.equal(base.DSH_WEB_URL, 'http://127.0.0.1:3080/?token=x', 'base env must not be mutated');
  assert.equal(sanitizedChildEnv(base).DSH_HOME, '/base/dsh');
});

test('lib/upstream-path: rejects non-absolute, protocol-relative, @-authority, backslash and control paths', () => {
  const bad = ['//evil.example/x', '/@evil.example/x', '@evil.example', 'relative/x', '', 'http://evil/x', '/ok\\x', '/x\r\nInjected: 1', '/\u0000'];
  for (const path of bad) assert.throws(() => normalizeUpstreamPath(path), /invalid DSH upstream path/, JSON.stringify(path));
  for (const path of ['/', '/api/echo', '/assets/app.js?v=1', '/a/b/c']) assert.equal(normalizeUpstreamPath(path), path);
  assert.equal(isUnsafeUpstreamPath('/ok'), false);
  assert.equal(isUnsafeUpstreamPath('/@evil'), true);
  assert.equal(isUnsafeUpstreamPath('//evil'), true);
  assert.equal(isUnsafeUpstreamPath('/a\\b'), true);
});

test('lib/timeout: resolves values and rejects with E_TIMEOUT', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 100, 'never'), 7);
  await assert.rejects(
    withTimeout(new Promise(() => {}), 10, 'too slow'),
    (error) => error.code === 'E_TIMEOUT' && error.message === 'too slow',
  );
});

test('bridge/agent-status: sanitizes agent state and rejects invalid documents', () => {
  assert.equal(mapAgentStatus(null), null);
  assert.equal(mapAgentStatus({ state: 'bogus', mode: 'managed', since: 1 }), null);
  assert.equal(mapAgentStatus({ state: 'managed', mode: 'bogus', since: 1 }), null);
  assert.equal(mapAgentStatus({ state: 'managed', mode: 'managed' }), null);
  const clean = mapAgentStatus({
    state: 'managed',
    mode: 'managed',
    since: 12,
    lastError: null,
    version: '0.5.0-agent',
    externalDetected: true,
    dshPort: 4000,
  });
  assert.deepEqual(clean, {
    state: 'managed',
    mode: 'managed',
    since: 12,
    lastError: null,
    version: '0.5.0-agent',
    externalDetected: true,
    dshPort: 4000,
  });
  const sanitized = mapAgentStatus({
    state: 'error',
    mode: 'external',
    since: 3,
    lastError: 'boom\u0007\n  token=abc http://10.0.0.1',
    version: '  ',
    port: 70000,
    externalDetected: 'yes',
  });
  assert.equal(sanitized.lastError, null, 'sensitive/URL lastError is hidden');
  assert.equal(sanitized.version, '0.4.0', 'falls back to bridge version');
  assert.equal(sanitized.dshPort, null, 'out-of-range port is null');
  assert.equal(sanitized.externalDetected, false);
  assert.equal(mapAgentStatus({ state: 'managed', mode: 'managed', since: 1, lastError: 'x'.repeat(513) }).lastError, null);
  assert.equal(mapAgentStatus({ state: 'managed', mode: 'managed', since: 1, lastError: 'plain error' }).lastError, 'plain error');
});

test('bridge/spawner: redactDiagnostic hides tokens/URLs/paths and bounds length', () => {
  const leaked = redactDiagnostic(
    'boot token=tok-abcdef123456 url=http://10.9.8.7:3080/?token=tok-abcdef123456 cookie=dsh-auth-abc=supersecret path=/home/alice/.dsh/secret Authorization: Bearer verysecretvalue',
  );
  for (const secret of ['tok-abcdef123456', '10.9.8.7', 'supersecret', 'verysecretvalue', '/home/alice/.dsh/secret']) {
    assert.equal(leaked.includes(secret), false, secret);
  }
  assert.match(leaked, /token=<redacted>/);
  assert.match(leaked, /<url>/);
  assert.ok(redactDiagnostic(`prefix ${'z'.repeat(5000)} suffix`).length <= 241);
  assert.equal(redactDiagnostic('dsh web started in 120ms'), 'dsh web started in 120ms');
});

test('entry modules keep their documented compatibility exports', () => {
  assert.equal(typeof bridgeEntry.DshAuth, 'function');
  assert.equal(typeof bridgeEntry.DshSpawner, 'function');
  assert.equal(typeof bridgeEntry.redactDiagnostic, 'function');
  assert.equal(bridgeEntry.normalizeUpstreamPath, normalizeUpstreamPath);
  assert.equal(directEntry.directHosts, directHosts);
  assert.equal(typeof directEntry.startDirectServer, 'function');
});

test('direct/auth: parseListen accepts auto/off/host:port and rejects malformed specs', () => {
  assert.deepEqual(parseListen('auto'), { host: '0.0.0.0', port: 2121, fallbackPort: true });
  assert.equal(parseListen('off'), null);
  assert.equal(parseListen('false'), null);
  assert.equal(parseListen('0'), null);
  assert.deepEqual(parseListen('127.0.0.1:0'), { host: '127.0.0.1', port: 0, fallbackPort: false });
  // An explicit host:port, including the former default 21123, stays valid.
  assert.deepEqual(parseListen('[::1]:21123'), { host: '::1', port: 21123, fallbackPort: false });
  assert.throws(() => parseListen('nonsense'), /invalid --direct-listen/);
  assert.throws(() => parseListen('bad host:1'), /host must not contain whitespace or slashes/);
  assert.throws(() => parseListen('127.0.0.1:70000'), /port must be 0\.\.65535/);
});

test('direct/auth: token validation counts Unicode code points and trims explicit values', () => {
  const emoji = '\u{1F600}';
  assert.throws(() => resolveDirectToken({ directToken: 'a'.repeat(15) }), /16\.\.256 characters/);
  assert.throws(() => resolveDirectToken({ directToken: 'a'.repeat(257) }), /16\.\.256 characters/);
  assert.throws(() => resolveDirectToken({ directToken: emoji.repeat(8) }), /16\.\.256 characters/);
  assert.throws(() => resolveDirectToken({ directToken: `${'a'.repeat(8)} ${'b'.repeat(8)}` }), /must not contain whitespace/);
  assert.equal(resolveDirectToken({ directToken: ` ${'a'.repeat(16)} ` }), 'a'.repeat(16));
  assert.equal(resolveDirectToken({ directToken: emoji.repeat(16) }), emoji.repeat(16));
  const generated = resolveDirectToken({});
  assert.match(generated, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(generated, resolveDirectToken({}));
});

test('direct/auth: cookies, query stripping and constant-time authorization', () => {
  assert.equal(
    directCookie('tok', '/dsh/id'),
    'rustdevice_dsh_direct=tok; HttpOnly; SameSite=Lax; Path=/dsh/id/; Max-Age=43200',
  );
  assert.equal(queryWithoutToken('?token=abc&keep=yes'), '?keep=yes');
  assert.equal(queryWithoutToken(''), '');
  assert.equal(queryWithoutToken('?'), '');
  assert.equal(queryWithoutToken('??a/client.js,b/client.js&rev=1&token=x'), '??a/client.js,b/client.js&rev=1');
  assert.equal(queryWithoutToken('?%74oken=abc&x=1'), '?x=1');
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 3), false);
  const state = { token: 'direct-token-1234' };
  const authorized = requestAuthorized(
    state,
    { cookie: 'a=1; rustdevice_dsh_direct=direct-token-1234', authorization: 'Bearer direct-token-1234' },
    new URL('http://direct.local/dsh/id/?token=direct-token-1234'),
  );
  assert.deepEqual(authorized, { query: true, cookie: true, bearer: true });
  assert.deepEqual(
    requestAuthorized(state, {}, new URL('http://direct.local/dsh/id/?token=wrong')),
    { query: false, cookie: false, bearer: false },
  );
});

test('direct/auth: directHosts honors explicit binds, dedupes advertise entries and caps at 8', () => {
  assert.deepEqual(directHosts([], '127.0.0.1'), ['127.0.0.1']);
  assert.deepEqual(directHosts(['localhost', '192.0.2.10', '127.0.0.1', '::1', '[2001:db8::1]'], '127.0.0.1'), [
    'localhost',
    '192.0.2.10',
    '127.0.0.1',
    '::1',
    '2001:db8::1',
  ]);
  const many = Array.from({ length: 10 }, (_, index) => `10.9.0.${index + 1}`);
  const hosts = directHosts(many, '127.0.0.1');
  assert.equal(hosts.length, 8);
  assert.equal(new Set(hosts).size, hosts.length);
  assert.deepEqual(directHosts(['[2001:db8::1]'], '::1'), ['2001:db8::1', '::1']);
});

test('direct/server: starts on loopback, serves /health and rejects bad tokens before binding', async () => {
  await assert.rejects(
    startDirectServer({ directListen: '127.0.0.1:0', directToken: 'short' }, {}),
    /16\.\.256 characters/,
  );
  assert.equal(await startDirectServer({ directListen: 'off' }, {}), null);
  const direct = await startDirectServer(
    { directListen: '127.0.0.1:0', directToken: 'a'.repeat(16), version: 'test' },
    {},
  );
  try {
    assert.deepEqual(direct.hosts, ['127.0.0.1']);
    assert.equal(direct.urls.length, 1);
    const response = await fetch(`http://127.0.0.1:${direct.port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, service: 'rustdevice-dsh-direct', version: 'test' });
  } finally {
    direct.close();
  }
});
