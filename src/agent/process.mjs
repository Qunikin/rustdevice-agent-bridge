// Child-process helpers for the managed supervisor: PATH-aware executable probe, bounded wait for
// child exit, and the path to the bridge entry point.
import { accessSync, constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const BRIDGE_PATH = fileURLToPath(new URL('../bridge.mjs', import.meta.url));

// PATH-aware availability probe used while in `dsh_missing`: does the configured executable
// exist and is it executable? No process is spawned for the probe and nothing is logged.
export function executableAvailable(command) {
  if (typeof command !== 'string' || !command) return false;
  const check = (candidate) => {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch (_) {
      return false;
    }
  };
  if (command.includes('/')) return check(command);
  for (const dir of String(process.env.PATH ?? '').split(':')) {
    if (dir && check(join(dir, command))) return true;
  }
  return false;
}

export function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('exit', finish);
    child.once('close', finish);
    child.once('error', finish);
    setTimeout(finish, timeoutMs);
  });
}
