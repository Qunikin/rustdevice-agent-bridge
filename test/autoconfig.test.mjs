// Auto-config checks: derive the agent config from the RustDevice client options (ID server host
// on port 2120, explicit DSH token or the RustDesk server public key), device id from
// `rustdevice --get-id`, refresh generated configs and never overwrite a manual config.
// Run with: node --test test/
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, test } from 'node:test';

import {
  hubFromServer,
  readClientConnection,
  readTomlOptions,
  writeAutoConfig,
} from '../src/agent/config.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'rustdevice-autoconfig-test-'));
const ORIGINAL_ENV = {
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  RUSTDEVICE_BIN: process.env.RUSTDEVICE_BIN,
  RUSTDEVICE_AGENT_NAME: process.env.RUSTDEVICE_AGENT_NAME,
};

after(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(ROOT, { recursive: true, force: true });
});

function setup(label, { local = '', deployment = '', id = '123456789', agentName = 'Test Agent' } = {}) {
  const root = join(ROOT, label);
  const configDir = join(root, 'config', 'rustdevice');
  const stateDir = join(root, 'state');
  const binDir = join(root, 'bin');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(configDir, 'RustDevice_local.toml'), local);
  writeFileSync(join(configDir, 'RustDevice2.toml'), deployment);
  const fake = join(binDir, 'rustdevice');
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--get-id" ]; then echo '${id}'; fi\n`);
  chmodSync(fake, 0o755);
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = stateDir;
  process.env.RUSTDEVICE_BIN = fake;
  process.env.RUSTDEVICE_AGENT_NAME = agentName;
  return {
    configFile: join(configDir, 'dsh-agent.json'),
    localFile: join(configDir, 'RustDevice_local.toml'),
    deploymentFile: join(configDir, 'RustDevice2.toml'),
  };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

test('hubFromServer mirrors the client: port 2120 and host only', () => {
  assert.equal(hubFromServer('10.1.2.3'), 'http://10.1.2.3:2120');
  assert.equal(hubFromServer('id.example.com:21116'), 'http://id.example.com:2120');
  assert.equal(hubFromServer('https://id.example.com:21116/'), 'http://id.example.com:2120');
  assert.equal(hubFromServer(''), '');
  assert.equal(hubFromServer('not a url'), '');
});

test('readTomlOptions reads only [options] and supports quoted keys/values', () => {
  const file = join(ROOT, 'sample.toml');
  writeFileSync(
    file,
    "[options]\nkey = 'server-key'\n\"custom-rendezvous-server\" = '10.0.0.5'\ncount = 3\n[other]\nkey = 'ignored'\n",
  );
  assert.deepEqual(readTomlOptions(file), {
    key: 'server-key',
    'custom-rendezvous-server': '10.0.0.5',
  });
  assert.deepEqual(readTomlOptions(join(ROOT, 'missing.toml')), {});
});

test('client connection: server-base wins, key is the token fallback, explicit token wins', () => {
  const local = join(ROOT, 'c-local.toml');
  const deployment = join(ROOT, 'c-deploy.toml');
  writeFileSync(local, "[options]\nrustdevice-server-base = '10.1.2.3'\n");
  writeFileSync(
    deployment,
    "[options]\nkey = 'client-public-key'\ncustom-rendezvous-server = '10.1.2.3'\n",
  );
  let connection = readClientConnection({ clientConfig: local, clientKeyConfig: deployment });
  assert.equal(connection.hubUrl, 'http://10.1.2.3:2120');
  assert.equal(connection.hubToken, 'client-public-key');
  assert.equal(connection.tokenSource, 'rustdesk-key');

  writeFileSync(
    local,
    "[options]\nrustdevice-server-base = '10.1.2.3'\nrustdevice-dsh-token = 'explicit-token'\n",
  );
  connection = readClientConnection({ clientConfig: local, clientKeyConfig: deployment });
  assert.equal(connection.hubToken, 'explicit-token');
  assert.equal(connection.tokenSource, 'explicit-token');

  // Legacy explicit hub only when no server address exists; 21122 is migrated to 2120.
  writeFileSync(local, "[options]\nrustdevice-dsh-hub = 'http://legacy:21122'\n");
  writeFileSync(deployment, "[options]\nkey = 'client-public-key'\n");
  connection = readClientConnection({ clientConfig: local, clientKeyConfig: deployment });
  assert.equal(connection.hubUrl, 'http://legacy:2120');
});

test('auto-config creates a 0600 config from client options and a fresh device id', () => {
  const files = setup('fresh', {
    local: "[options]\nrustdevice-server-base = '10.1.2.3'\n",
    deployment: "[options]\nkey = 'client-public-key'\ncustom-rendezvous-server = '10.1.2.3'\n",
  });
  assert.equal(writeAutoConfig({}), 0);
  assert.ok(existsSync(files.configFile));
  assert.equal(statSync(files.configFile).mode & 0o777, 0o600);
  const config = readJson(files.configFile);
  assert.equal(config.hubUrl, 'http://10.1.2.3:2120');
  assert.equal(config.hubToken, 'client-public-key');
  assert.equal(config.deviceId, '123456789');
  assert.equal(config.name, 'Test Agent');
  assert.equal(config.mode, 'managed');
  assert.equal(config.agents, 'auto');
  assert.equal(config.autoGenerated, true);
});

test('auto-config refreshes generated configs when server/key/device change and preserves other fields', () => {
  const files = setup('refresh', {
    local: "[options]\nrustdevice-server-base = '10.1.2.3'\n",
    deployment: "[options]\nkey = 'client-public-key'\n",
  });
  assert.equal(writeAutoConfig({}), 0);
  const first = readJson(files.configFile);
  first.mode = 'managed';
  first.directListen = 'off';
  writeFileSync(files.configFile, `${JSON.stringify(first, null, 2)}\n`);
  writeFileSync(files.localFile, "[options]\nrustdevice-server-base = '10.9.8.7'\n");
  writeFileSync(files.deploymentFile, "[options]\nkey = 'rotated-public-key'\n");
  process.env.RUSTDEVICE_AGENT_NAME = 'Renamed Agent';
  assert.equal(writeAutoConfig({}), 0);
  const refreshed = readJson(files.configFile);
  assert.equal(refreshed.hubUrl, 'http://10.9.8.7:2120');
  assert.equal(refreshed.hubToken, 'rotated-public-key');
  assert.equal(refreshed.name, 'Renamed Agent');
  assert.equal(refreshed.deviceId, '123456789');
  assert.equal(refreshed.directListen, 'off', 'unrelated generated fields are preserved');
});

test('auto-config never overwrites a manual config', () => {
  const files = setup('manual', {
    local: "[options]\nrustdevice-server-base = '10.1.2.3'\n",
    deployment: "[options]\nkey = 'client-public-key'\n",
  });
  const manual = {
    hubUrl: 'http://manual:2120',
    hubToken: 'manual-token',
    deviceId: 'manual-id',
    name: 'Manual',
    mode: 'managed',
  };
  writeFileSync(files.configFile, `${JSON.stringify(manual, null, 2)}\n`, { mode: 0o600 });
  assert.equal(writeAutoConfig({}), 0);
  assert.deepEqual(readJson(files.configFile), manual);
});

test('auto-config fails without a configured server and without writing a config', () => {
  const files = setup('noserver', { local: '[options]\n', deployment: '[options]\nkey = "k"\n' });
  assert.equal(writeAutoConfig({}), 1);
  assert.equal(existsSync(files.configFile), false);
});

test('auto-config falls back to the hostname when rustdevice --get-id is unavailable', () => {
  const files = setup('noid', {
    local: "[options]\nrustdevice-server-base = '10.1.2.3'\n",
    deployment: "[options]\nkey = 'client-public-key'\n",
  });
  process.env.RUSTDEVICE_BIN = join(ROOT, 'missing-rustdevice');
  delete process.env.RUSTDEVICE_AGENT_NAME;
  assert.equal(writeAutoConfig({}), 0);
  const config = readJson(files.configFile);
  assert.equal(config.deviceId, hostname());
  assert.equal(config.name, hostname());
});
