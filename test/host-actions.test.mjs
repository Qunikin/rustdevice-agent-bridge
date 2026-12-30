// Host actions forwarded from the hub (`POST /api/host-action` -> `host_action` message):
// argument validation and the exact helper/wpctl commands, without touching the real host.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { runHostAction } from '../src/bridge/host-actions.mjs';

test('host actions: unknown action is rejected without running anything', async () => {
  const result = await runHostAction('reboot', {});
  assert.equal(result.ok, false);
  assert.equal(result.action, 'reboot');
  assert.equal(result.error, 'unknown_action');
});

test('host actions: screen-off/on call the helper privacy command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rustdevice-host-action-'));
  try {
    const probe = join(dir, 'probe.cjs');
    writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    const off = await runHostAction('screen-off', { script: probe, python: process.execPath });
    assert.equal(off.ok, true, off.detail);
    assert.deepEqual(JSON.parse(off.detail), ['privacy', 'on']);
    const on = await runHostAction('screen-on', { script: probe, python: process.execPath });
    assert.equal(on.ok, true, on.detail);
    assert.deepEqual(JSON.parse(on.detail), ['privacy', 'off']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host actions: sunshine-pair calls the helper auto-pair command', async () => {
  const result = await runHostAction('sunshine-pair', {
    script: '/usr/share/rustdevice/scripts/rustdevice-extended-display.py',
    python: 'python3',
  });
  // The script does not exist in the test environment; the point is the exact command shape.
  assert.equal(result.action, 'sunshine-pair');
  assert.notEqual(result.error, 'unknown_action');
});

test('host actions: sunshine-pair runs the helper with the sunshine-pair subcommand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rustdevice-host-action-'));
  try {
    const probe = join(dir, 'probe.cjs');
    writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    const result = await runHostAction('sunshine-pair', {
      script: probe,
      python: process.execPath,
    });
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(JSON.parse(result.detail), ['sunshine-pair']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host actions: a missing helper reports host_script_missing', async () => {
  const result = await runHostAction('screen-off', { script: '' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'host_script_missing');
});

test('host actions: mute/unmute drive wpctl on the default sink', async () => {
  const mute = await runHostAction('mute', { wpctl: 'echo' });
  assert.equal(mute.ok, true, mute.detail);
  assert.equal(mute.detail, 'set-mute @DEFAULT_AUDIO_SINK@ 1');
  const unmute = await runHostAction('unmute', { wpctl: 'echo' });
  assert.equal(unmute.ok, true, unmute.detail);
  assert.equal(unmute.detail, 'set-mute @DEFAULT_AUDIO_SINK@ 0');
});

test('host actions: a failing helper is reported, never thrown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rustdevice-host-action-'));
  try {
    const fail = join(dir, 'fail.sh');
    writeFileSync(fail, '#!/bin/sh\necho boom >&2\nexit 3\n');
    chmodSync(fail, 0o755);
    const result = await runHostAction('screen-on', { script: fail, python: '/bin/sh' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'command_failed');
    assert.match(result.detail, /boom/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
