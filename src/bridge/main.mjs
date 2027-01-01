// Bridge process lifecycle: parse CLI/secrets, probe the CLI agents, optionally spawn DSH,
// authenticate, start the direct listener and the hub relay, then shut down on SIGINT/SIGTERM.
import process from 'node:process';
import { parseArgs } from './args.mjs';
import { DshAuth } from './auth.mjs';
import { VERSION } from './constants.mjs';
import { connectHub } from './hub.mjs';
import { readSecretStdin } from './secrets.mjs';
import { DshSpawner } from './spawner.mjs';
import { startDirectServer } from '../direct.mjs';
import { AgentSessionService } from '../agents/session-service.mjs';
import { buildCliProfiles, defaultSessionsFile } from '../agents/cli-profiles.mjs';
import { resolveBridgeAgentIds } from '../agents/catalog.mjs';

export async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`rustdevice-agent-bridge: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  if (args.hubTokenStdin || args.dshUrlStdin) {
    try {
      const lines = await readSecretStdin(args.hubTokenStdin, args.dshUrlStdin);
      let index = 0;
      if (args.hubTokenStdin) {
        args.token = lines[index++].trim();
        args.hubTokenStdin = false;
        if (!args.token) throw new Error('stdin hub token is empty');
      }
      if (args.dshUrlStdin) {
        args.dshUrl = lines[index++].trim();
        args.dshUrlStdin = false;
        if (!args.dshUrl) throw new Error('stdin DSH launch URL is empty');
      }
    } catch (error) {
      console.error(
        `rustdevice-agent-bridge: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(2);
    }
  }

  // Probe the CLI agents before the hub connection so the first `register` already carries their
  // real state.
  let codex;
  try {
    const ids = resolveBridgeAgentIds(args);
    codex = new AgentSessionService({
      profiles: buildCliProfiles(args, ids),
      sessionsFile: defaultSessionsFile(args),
    });
    if (codex.enabled) {
      await codex.probe();
      console.log(
        `[bridge] codex ${codex.available ? `available (${codex.version})` : 'unavailable'} bin=${codex.bin} cwd=${codex.cwd}`,
      );
      codex.startAutoRefresh();
    } else {
      console.log('[bridge] codex disabled');
    }
  } catch (error) {
    console.error(`rustdevice-agent-bridge: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  const spawner = args.spawnDsh ? new DshSpawner(args) : null;
  if (spawner) {
    const started = await spawner.ensureStarted();
    console.log(`[bridge] DSH listening at ${started.origin}`);
  }
  const auth = new DshAuth(args, spawner);
  if (!args.spawnDsh) {
    await auth.ensureCookie();
  }

  let direct = null;
  try {
    direct = await startDirectServer({ ...args, version: VERSION }, auth, codex);
    if (direct) {
      console.log(`[bridge] direct listener ready: ${direct.urls.join(', ')}`);
    } else {
      console.log('[bridge] direct listener disabled');
    }
  } catch (error) {
    // A direct listener failure must never stop the hub relay.
    console.error(
      `[bridge] direct listener disabled: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const hub = connectHub(args, auth, direct, codex);
  hub.start();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      direct?.close();
    } catch (_) {}
    hub.stop();
    try {
      codex?.dispose();
    } catch (_) {}
    if (spawner) await spawner.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  console.log(`[bridge] RustDevice agent bridge ${VERSION} device=${args.deviceId} hub=${args.hub}`);
}
