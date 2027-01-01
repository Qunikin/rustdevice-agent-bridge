#!/usr/bin/env node
// RustDevice agent host (entry point; supervisor in agent/supervisor.mjs).
//
// A dependency-free Node supervisor that makes a host "agent-ready" for RustDevice:
// - reads hub credentials from a 0600 config (or the existing RustDevice local options),
// - spawns a managed `dsh web --no-open --host 127.0.0.1 --port 0` on the same ~/.dsh profile
//   and a `bridge.mjs` child, keeping the DSH launch URL and hub token in memory only and
//   handing them to the bridge over stdin (never argv / logs / state / API),
// - decides the advertised agents (`--agents auto|dsh,codex|dsh`, `--no-codex`) and probes the
//   optional Codex CLI (`--codex-bin`, `--codex-cwd`) before handing the catalog to the bridge,
// - watches both children, restarts them with 1s/2s/4s backoff, and turns 3 consecutive DSH
//   failures into the terminal `error` state,
// - read-only probes an already-running external DSH (default 127.0.0.1:3080) and reports it,
//   without ever killing, restarting, attaching to or reading secrets from it,
// - writes a non-sensitive state file consumed by the bridge (`--agent-status-file`).
//
// Modes: `managed` (default) spawns DSH + bridge; `external` only probes an existing DSH.
// State: starting | managed | external_detected | dsh_missing | error.
// Tokens: hubToken and DSH launch URL are never in argv, logs, state or API. Config and state
// files are written with mode 0600.
import { existsSync, readFileSync, statSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from './agent/args.mjs';
import { AGENT_VERSION } from './agent/constants.mjs';
import { loadConfig, pathsFor, writeAutoConfig, writeInitConfig } from './agent/config.mjs';
import { log, logError, redact, sanitizeError } from './agent/log.mjs';
import { runOnce } from './agent/once.mjs';
import { AgentHost } from './agent/supervisor.mjs';

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    logError(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  if (args.autoConfig) {
    try {
      process.exit(writeAutoConfig(args));
    } catch (error) {
      logError(`cannot auto-configure: ${sanitizeError(error?.message)}`);
      process.exit(1);
    }
  }
  if (args.initConfig) {
    try {
      process.exit(writeInitConfig(args));
    } catch (error) {
      logError(`cannot write config: ${sanitizeError(error?.message)}`);
      process.exit(1);
    }
  }
  // Install SIGINT/SIGTERM handling before loading config or spawning any child: a signal in the
  // startup window must never leave an orphaned DSH/bridge behind. Before the host exists no child
  // has been spawned, so exiting immediately is safe; afterwards shutdown is idempotent and cleans
  // up all children/timers.
  let activeHost = null;
  const onSignal = () => {
    if (activeHost) {
      void activeHost.shutdown(0);
      return;
    }
    process.exit(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (args.status) {
    const paths = pathsFor(args);
    if (!existsSync(paths.stateFile)) {
      logError(`no state file at ${paths.stateFile}`);
      process.exit(1);
    }
    try {
      const text = readFileSync(paths.stateFile, 'utf8');
      JSON.parse(text);
      process.stdout.write(redact(text));
      process.exit(0);
    } catch (error) {
      logError(`cannot read state file: ${sanitizeError(error?.message)}`);
      process.exit(1);
    }
  }
  if (args.once) {
    try {
      process.exit(await runOnce(args));
    } catch (error) {
      logError(error instanceof Error ? error.message : String(error));
      process.exit(2);
    }
  }
  let config;
  try {
    config = await loadConfig(args);
  } catch (error) {
    logError(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  for (const path of [config.paths.config, config.paths.clientConfig]) {
    try {
      if (existsSync(path) && (statSync(path).mode & 0o077)) {
        logError(`warning: ${path} is accessible by other users; chmod 600 recommended`);
      }
    } catch (_) {}
  }
  log(`starting ${AGENT_VERSION} mode=${config.mode} device=${config.deviceId} config=${config.source || config.paths.config}`);
  const host = new AgentHost(config);
  activeHost = host;
  process.on('uncaughtException', (error) => {
    logError(`uncaught: ${sanitizeError(error?.message)}`);
    void host.shutdown(1);
  });
  process.on('unhandledRejection', (error) => {
    logError(`unhandled: ${sanitizeError(error?.message)}`);
  });
  await host.run();
}

main().catch((error) => {
  logError(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
