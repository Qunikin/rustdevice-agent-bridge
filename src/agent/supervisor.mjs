// Managed DSH + bridge supervisor. Owns child processes, state transitions, failure/backoff
// handling, external-DSH probing and the state file; CLI/config live in sibling modules.
import { spawn } from 'node:child_process';
import net from 'node:net';
import process from 'node:process';
import {
  AGENT_VERSION,
  CHILD_STABLE_MS,
  DSH_MISSING_LOG_MS,
  DSH_START_TIMEOUT_MS,
  EXTERNAL_PROBE_INTERVAL_MS,
} from './constants.mjs';
import { writeFile0600 } from './fs.mjs';
import { addSecret, log, logError, nowSec, redact, sanitizeError } from './log.mjs';
import { BRIDGE_PATH, executableAvailable, waitForExit } from './process.mjs';
import { probeExternalPorts } from './probe.mjs';
import { sanitizedChildEnv } from '../lib/env.mjs';
import { buildAgents, dshStateFromHostState } from '../agents/catalog.mjs';
import { probeCodex } from '../agents/codex-probe.mjs';

export class AgentHost {
  constructor(config) {
    this.config = config;
    this.version = AGENT_VERSION;
    this.state = 'starting';
    this.since = nowSec();
    this.lastError = null;
    this.bridgePid = null;
    this.dshPid = null;
    this.dshPort = null;
    this.externalDetected = false;
    this.externalPort = null;
    this.shuttingDown = false;
    this.terminal = false;
    this.dshChild = null;
    this.bridgeChild = null;
    this.dshUrl = null;
    this.dshFailures = 0;
    this.bridgeFailures = 0;
    this.dshMissingTimer = null;
    this.dshMissingLoggedAt = 0;
    this.expectedBridgeStop = null;
    this.timers = new Set();
    this.dshStartTimer = null;
    this.dshStableTimer = null;
    this.bridgeStableTimer = null;
    this.probeTimer = null;
    this.probing = false;
    this.expectedDshStop = null;
    this.dshTimeoutFlag = false;
    this.codexProbe = null;
  }

  // One-shot Codex availability probe used to seed the agent catalog handed to the bridge. The
  // bridge re-probes on its own (for the page and later hub connections), so a Codex binary that
  // appears later is picked up without restarting agent-host. Never fatal.
  async probeCodexOnce() {
    if (!Array.isArray(this.config.agentIds) || !this.config.agentIds.includes('codex')) return;
    let result;
    try {
      result = await probeCodex(this.config.codexBin);
    } catch (_) {
      result = { available: false, version: null, error: 'probe_failed' };
    }
    this.codexProbe = result;
    log(
      `codex ${result.available ? `available (${result.version})` : 'unavailable'} bin=${this.config.codexBin} cwd=${this.config.codexCwd}`,
    );
  }

  stateDocument() {
    return {
      state: this.state,
      mode: this.config.mode,
      pid: this.bridgePid,
      dshPid: this.dshPid,
      port: this.dshPort,
      since: this.since,
      lastError: this.lastError,
      version: this.version,
      externalDetected: this.externalDetected,
      externalPort: this.externalPort,
      updated_at: nowSec(),
    };
  }

  writeState() {
    try {
      writeFile0600(this.config.paths.stateFile, `${JSON.stringify(this.stateDocument(), null, 2)}\n`);
    } catch (error) {
      logError(`cannot write state file: ${sanitizeError(error?.message)}`);
    }
  }

  setState(next, error = null) {
    if (this.state !== next) this.since = nowSec();
    this.state = next;
    this.lastError = error === null || error === undefined ? null : sanitizeError(error);
    this.writeState();
  }

  addTimer(timer) {
    this.timers.add(timer);
    return timer;
  }

  clearTimer(timer) {
    if (timer) {
      clearTimeout(timer);
      clearInterval(timer);
      this.timers.delete(timer);
    }
    return null;
  }

  externalCandidates() {
    const ports = new Set();
    ports.add(this.config.externalPort);
    if (this.config.port) ports.add(this.config.port);
    // Never mistake the managed DSH for an external instance.
    if (this.config.mode === 'managed' && this.dshPort) ports.delete(this.dshPort);
    return [...ports];
  }

  probeExternalOnce() {
    return probeExternalPorts(this.externalCandidates());
  }

  async refreshExternal() {
    if (this.probing || this.shuttingDown) return;
    this.probing = true;
    try {
      const result = await this.probeExternalOnce();
      if (result.found !== this.externalDetected || result.port !== this.externalPort) {
        this.externalDetected = result.found;
        this.externalPort = result.port;
        this.writeState();
      }
    } finally {
      this.probing = false;
    }
  }

  startProbing() {
    void this.refreshExternal();
    this.probeTimer = this.addTimer(
      setInterval(() => {
        void this.refreshExternal();
      }, EXTERNAL_PROBE_INTERVAL_MS),
    );
  }

  childEnv() {
    // Secrets reach children only via stdin; see lib/env.mjs for the sanitization rules.
    return sanitizedChildEnv(process.env, this.config.dshHome ? { DSH_HOME: this.config.dshHome } : {});
  }

  async canListen(port) {
    if (!port) return true;
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => {
        server.close(() => resolve(true));
      });
    });
  }

  logChildLines(prefix, chunk, sink) {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      sink(`${prefix} ${line}`);
    }
  }

  async startManaged() {
    if (this.shuttingDown || this.terminal) return;
    this.setState('starting', null);
    this.startProbing();
    await this.spawnDsh();
  }

  async spawnDsh() {
    if (this.shuttingDown || this.terminal || this.dshChild) return;
    let port = this.config.port;
    if (port && !(await this.canListen(port))) {
      log(`configured DSH port ${port} is busy; using an ephemeral port for the managed DSH`);
      port = 0;
    }
    // A signal may have arrived while awaiting the port probe; never spawn after shutdown begins.
    if (this.shuttingDown || this.terminal || this.dshChild) return;
    const targetPort = port || 0;
    let child;
    try {
      child = spawn(this.config.dshCommand, ['web', '--no-open', '--host', '127.0.0.1', '--port', String(targetPort)], {
        env: this.childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      void this.handleDshSpawnError(error);
      return;
    }
    this.dshChild = child;
    this.dshPid = child.pid ?? null;
    this.dshUrl = null;
    this.dshPort = null;
    this.dshStartTimer = this.addTimer(
      setTimeout(() => {
        this.dshStartTimer = null;
        if (this.dshChild === child && !this.dshUrl) {
          this.dshTimeoutFlag = true;
          try {
            child.kill('SIGTERM');
          } catch (_) {}
        }
      }, DSH_START_TIMEOUT_MS),
    );
    let captured = false;
    let stdoutBuffer = '';
    child.stdout.on('data', (chunk) => {
      if (captured) return; // Never log managed DSH stdout (it contains the launch token URL).
      stdoutBuffer += chunk.toString();
      const match = /dsh web:\s+(http:\/\/[^\s]+token=[A-Za-z0-9_-]+)/.exec(stdoutBuffer);
      if (!match) return;
      captured = true;
      const launchUrl = match[1];
      addSecret(launchUrl);
      try {
        addSecret(new URL(launchUrl).searchParams.get('token') ?? '');
      } catch (_) {}
      this.dshUrl = launchUrl;
      try {
        this.dshPort = Number(new URL(launchUrl).port) || null;
      } catch (_) {
        this.dshPort = null;
      }
      this.clearTimer(this.dshStartTimer);
      this.dshStartTimer = null;
      this.dshTimeoutFlag = false;
      log(`managed DSH ready on 127.0.0.1:${this.dshPort ?? '?'} (pid ${child.pid})`);
      this.dshStableTimer = this.addTimer(
        setTimeout(() => {
          this.dshStableTimer = null;
          this.dshFailures = 0;
        }, CHILD_STABLE_MS),
      );
      this.writeState();
      void this.spawnBridge();
    });
    child.stderr.on('data', (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.trim()) logError(`dsh: ${redact(line)}`);
      }
    });
    child.on('error', (error) => {
      if (this.dshChild !== child) return;
      void this.handleDshSpawnError(error);
    });
    child.on('exit', (code, signal) => {
      void this.handleDshExit(child, code, signal);
    });
  }

  async handleDshSpawnError(error) {
    if (this.shuttingDown || this.terminal) return;
    const code = error?.code;
    if (code === 'ENOENT' || code === 'EACCES') {
      this.enterDshMissing();
      if (error?.message) logError(`managed DSH cannot start: ${sanitizeError(error.message)}`);
      return;
    }
    // Any other spawn error (ELOOP, EMFILE, ENOEXEC, ...) must never leave the state stuck in
    // starting/managed: count it as a DSH failure, back off 1s/2s and make the third consecutive
    // failure terminal (error + sanitized lastError).
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    this.dshUrl = null;
    this.expectedDshStop = null;
    this.clearTimer(this.dshStartTimer);
    this.dshStartTimer = null;
    this.clearTimer(this.dshStableTimer);
    this.dshStableTimer = null;
    await this.stopBridge();
    if (this.shuttingDown || this.terminal) return;
    const reason = `managed DSH could not start (${code || 'spawn error'})`;
    logError(`${reason}: ${sanitizeError(error?.message)}`);
    this.dshFailures += 1;
    if (this.dshFailures >= 3) {
      this.terminal = true;
      this.setState('error', `${reason}; giving up after 3 consecutive DSH failures`);
      logError(`DSH failed ${this.dshFailures} consecutive times; entering terminal error state`);
      return;
    }
    const delay = this.dshFailures === 1 ? 1000 : 2000;
    this.setState('starting', `${reason}; restarting in ${delay}ms`);
    log(`DSH failed to start; retrying in ${delay}ms (failure ${this.dshFailures}/3)`);
    this.addTimer(
      setTimeout(() => {
        if (!this.shuttingDown && !this.terminal) void this.spawnDsh();
      }, delay),
    );
  }

  enterDshMissing() {
    if (this.shuttingDown || this.terminal) return;
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    this.dshUrl = null;
    this.expectedDshStop = null;
    this.clearTimer(this.dshStartTimer);
    this.dshStartTimer = null;
    this.clearTimer(this.dshStableTimer);
    this.dshStableTimer = null;
    this.clearTimer(this.dshMissingTimer);
    this.dshMissingTimer = null;
    this.dshFailures = 0; // missing executable is an environment condition, not a crash loop
    this.dshMissingLoggedAt = Date.now();
    this.setState('dsh_missing', `dsh executable not available (${this.config.dshCommand})`);
    logError(
      `managed DSH executable not available (${this.config.dshCommand}); entering dsh_missing, re-checking every ${this.config.dshRetryMs}ms`,
    );
    void this.stopBridge();
    this.startMissingRetry();
  }

  startMissingRetry() {
    if (this.dshMissingTimer || this.shuttingDown || this.terminal) return;
    this.dshMissingTimer = this.addTimer(
      setInterval(() => {
        if (this.shuttingDown || this.terminal) return;
        if (this.dshChild) {
          this.clearTimer(this.dshMissingTimer);
          this.dshMissingTimer = null;
          return;
        }
        if (!executableAvailable(this.config.dshCommand)) {
          const now = Date.now();
          if (now - this.dshMissingLoggedAt >= DSH_MISSING_LOG_MS) {
            this.dshMissingLoggedAt = now;
            log(
              `managed DSH executable still not available (${this.config.dshCommand}); still re-checking every ${this.config.dshRetryMs}ms`,
            );
          }
          return;
        }
        this.clearTimer(this.dshMissingTimer);
        this.dshMissingTimer = null;
        this.dshFailures = 0;
        log('managed DSH executable is now available; starting managed DSH');
        this.setState('starting', null);
        void this.spawnDsh();
      }, this.config.dshRetryMs),
    );
  }

  async handleDshExit(child, code, signal) {
    if (this.dshChild !== child) return;
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    this.dshUrl = null;
    this.clearTimer(this.dshStartTimer);
    this.dshStartTimer = null;
    this.clearTimer(this.dshStableTimer);
    this.dshStableTimer = null;
    const expected = this.expectedDshStop === child;
    this.expectedDshStop = null;
    if (this.shuttingDown) return;
    await this.stopBridge();
    if (expected && this.terminal) return;
    const timedOut = this.dshTimeoutFlag;
    this.dshTimeoutFlag = false;
    const reason = timedOut
      ? 'managed DSH did not print its launch URL in time'
      : `managed DSH exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`;
    this.dshFailures += 1;
    if (this.dshFailures >= 3) {
      this.terminal = true;
      this.setState('error', `${reason}; giving up after 3 consecutive DSH failures`);
      logError(`DSH failed ${this.dshFailures} consecutive times; entering terminal error state`);
      return;
    }
    const delay = this.dshFailures === 1 ? 1000 : 2000;
    this.setState('starting', `${reason}; restarting in ${delay}ms`);
    log(`DSH exited; retrying in ${delay}ms (failure ${this.dshFailures}/3)`);
    this.addTimer(
      setTimeout(() => {
        if (!this.shuttingDown && !this.terminal) void this.spawnDsh();
      }, delay),
    );
  }

  bridgeArgs() {
    const ids = Array.isArray(this.config.agentIds) ? this.config.agentIds : ['dsh'];
    // Agent catalog decided here; the bridge recomputes live states (DSH from the state file,
    // Codex from its own probe) while keeping these ids/order.
    const agents = buildAgents({
      ids,
      dshState: dshStateFromHostState(this.state, { spawnDsh: this.config.mode === 'managed' }),
      codexAvailable: this.codexProbe?.available === true,
    });
    const args = [
      '--hub',
      this.config.hubUrl,
      '--device-id',
      this.config.deviceId,
      '--name',
      this.config.name,
      '--agent-status-file',
      this.config.paths.stateFile,
      '--capabilities-file',
      this.config.paths.capabilitiesFile,
      '--host-script',
      this.config.hostScript,
      '--direct-listen',
      this.config.directListen,
      '--agents-json',
      JSON.stringify(agents),
    ];
    if (ids.includes('codex')) {
      args.push('--codex-bin', this.config.codexBin);
      args.push('--codex-cwd', this.config.codexCwd);
    } else {
      args.push('--no-codex');
    }
    if (this.config.hubToken) args.push('--hub-token-stdin');
    args.push('--dsh-url-stdin');
    return args;
  }

  async spawnBridge() {
    if (this.shuttingDown || this.terminal || this.bridgeChild) return;
    if (!this.dshUrl) return;
    const child = spawn(process.execPath, [BRIDGE_PATH, ...this.bridgeArgs()], {
      env: this.childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.bridgeChild = child;
    this.bridgePid = child.pid ?? null;
    child.stdin.on('error', () => {});
    const lines = [];
    if (this.config.hubToken) lines.push(this.config.hubToken);
    lines.push(this.dshUrl);
    try {
      child.stdin.write(`${lines.join('\n')}\n`);
      child.stdin.end();
    } catch (_) {}
    child.stdout.on('data', (chunk) => {
      this.logChildLines('bridge:', chunk, (line) => log(line));
    });
    child.stderr.on('data', (chunk) => {
      this.logChildLines('bridge:', chunk, (line) => logError(line));
    });
    child.on('error', (error) => {
      if (this.bridgeChild !== child) return;
      logError(`bridge spawn error: ${sanitizeError(error?.message)}`);
    });
    child.on('exit', (code, signal) => {
      void this.handleBridgeExit(child, code, signal);
    });
    this.bridgeStableTimer = this.addTimer(
      setTimeout(() => {
        this.bridgeStableTimer = null;
        this.bridgeFailures = 0;
      }, CHILD_STABLE_MS),
    );
    this.setState('managed', null);
    log(`bridge started (pid ${child.pid}) for device ${this.config.deviceId}`);
  }

  async stopBridge() {
    const child = this.bridgeChild;
    if (!child) return;
    this.expectedBridgeStop = child;
    this.bridgeChild = null;
    this.bridgePid = null;
    this.clearTimer(this.bridgeStableTimer);
    this.bridgeStableTimer = null;
    try {
      child.kill('SIGTERM');
    } catch (_) {}
    await waitForExit(child, 3000);
    try {
      child.kill('SIGKILL');
    } catch (_) {}
  }

  async handleBridgeExit(child, code, signal) {
    if (this.expectedBridgeStop === child) {
      this.expectedBridgeStop = null;
      return;
    }
    if (this.bridgeChild !== child) return;
    this.bridgeChild = null;
    this.bridgePid = null;
    this.clearTimer(this.bridgeStableTimer);
    this.bridgeStableTimer = null;
    if (this.shuttingDown) return;
    if (!this.dshChild || !this.dshUrl) return; // DSH is restarting; bridge will be respawned with it.
    this.bridgeFailures += 1;
    const delay = [1000, 2000, 4000][Math.min(this.bridgeFailures - 1, 2)];
    const reason = `bridge exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''}); restarting in ${delay}ms`;
    log(reason);
    this.setState('starting', reason);
    const expectedDsh = this.dshChild;
    this.addTimer(
      setTimeout(() => {
        if (!this.shuttingDown && !this.terminal && this.dshChild === expectedDsh && this.dshUrl && !this.bridgeChild) {
          void this.spawnBridge();
        }
      }, delay),
    );
  }

  async shutdown(code = 0) {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.clearTimer(this.probeTimer);
    this.probeTimer = null;
    this.clearTimer(this.dshMissingTimer);
    this.dshMissingTimer = null;
    for (const timer of [...this.timers]) this.clearTimer(timer);
    const dsh = this.dshChild;
    this.expectedDshStop = dsh;
    await this.stopBridge();
    if (dsh) {
      try {
        dsh.kill('SIGTERM');
      } catch (_) {}
      await waitForExit(dsh, 3000);
      try {
        dsh.kill('SIGKILL');
      } catch (_) {}
    }
    this.dshChild = null;
    this.dshPid = null;
    this.dshPort = null;
    if (this.config.mode === 'managed') {
      // Preserve a terminal `error` state on shutdown; a clean stop otherwise reports dsh_missing.
      if (this.state !== 'error') {
        this.state = 'dsh_missing';
        this.since = nowSec();
        this.lastError = null;
      }
      this.bridgePid = null;
      this.dshPid = null;
      this.dshPort = null;
      this.writeState();
    }
    log('stopped');
    process.exit(code);
  }

  async runExternalSupervisor() {
    const tick = async () => {
      if (this.shuttingDown) return;
      const result = await this.probeExternalOnce();
      const nextState = result.found ? 'external_detected' : 'dsh_missing';
      const changed =
        result.found !== this.externalDetected ||
        result.port !== this.externalPort ||
        nextState !== this.state;
      this.externalDetected = result.found;
      this.externalPort = result.port;
      this.dshPort = result.found ? result.port : null;
      if (changed) this.setState(nextState, null);
    };
    await tick();
    this.probeTimer = this.addTimer(setInterval(() => void tick(), EXTERNAL_PROBE_INTERVAL_MS));
  }

  async run() {
    if (this.shuttingDown) return;
    await this.probeCodexOnce();
    if (this.shuttingDown) return;
    if (this.config.mode === 'managed') {
      await this.startManaged();
    } else {
      await this.runExternalSupervisor();
    }
    // SIGINT/SIGTERM handlers are installed in main() before any child can be spawned, so a signal
    // arriving during the startup window still runs the idempotent shutdown (no orphaned children).
    // Keep alive while children/timers exist; exit naturally only in external --once (not here).
    await new Promise(() => {});
  }
}
