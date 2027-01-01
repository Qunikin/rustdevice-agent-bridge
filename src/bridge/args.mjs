// Bridge CLI parsing and `--help` text (user-visible CLI contract; keep the usage output stable).
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { AGENT_IDS, validateAgents } from '../agents/catalog.mjs';
import { VERSION } from './constants.mjs';

function usage() {
  console.log(`rustdevice-agent-bridge ${VERSION}

Expose a local DeepSeek Harness web UI and headless CLI agent chat sessions (Codex today) through
a RustDevice 21122 hub, optionally with an additional direct listener for controllers on the same
LAN/Tailscale network.

Routing under /dsh/<device-id>/ (hub or direct listener):
  /dsh/<id>/...          relayed to the local DeepSeek Harness web UI (legacy behaviour)
  /dsh/<id>/codex        redirects to /dsh/<id>/codex/
  /dsh/<id>/codex/api/{status,sessions}
                         headless CLI agent session API used by the RustDevice agent panel:
                         list/create/rename/delete sessions, send a message, stop a turn and
                         poll \`api/sessions/<id>?since=<rev>\` for streamed output

USAGE:
  node src/bridge.mjs --hub <url> --token <hub-token> --device-id <id> [options]

OPTIONS:
  --hub <url>          Hub URL, e.g. http://192.168.1.10:21122 (required)
  --token <secret>     Hub shared token (required unless the hub runs without a token)
  --device-id <id>     Device ID registered on the hub (default: local hostname or DSH device)
  --name <name>        Display name registered on the hub
  --dsh-url <url>      Full DSH startup URL including ?token=... (printed by \`dsh web\`)
  --dsh-token <token>  DSH launch token (with --dsh-origin, default http://127.0.0.1:3080)
  --dsh-origin <url>   Local DSH origin when using --dsh-token (default http://127.0.0.1:3080)
  --spawn-dsh          Start \`dsh web --no-open --host 127.0.0.1 --port 0\` and use its launch URL
  --dsh-command <cmd>  DSH executable for --spawn-dsh (default: dsh)
  --hub-token-stdin    Read the hub token from stdin instead of --token (keeps argv clean)
  --dsh-url-stdin      Read the DSH launch URL from stdin (after the hub token line when both
                       --hub-token-stdin and --dsh-url-stdin are given)
  --agent-status-file <path>
                       Agent-host state file forwarded to the hub as agent_status (non-sensitive)
  --capabilities-file <path>
                       Host capabilities JSON forwarded to the hub (default
                       $XDG_STATE_HOME/rustdevice/host-capabilities.json)
  --host-script <path>
                       Extended-display helper used for the remote screen-off action (default
                       /usr/share/rustdevice/scripts/rustdevice-extended-display.py)
  --direct-listen <spec>
                       Direct listener: "auto" (default; 0.0.0.0:21123, ephemeral fallback when
                       busy), "off", or host:port
  --direct-advertise <hosts>
                       Additional host/IP(s) to advertise for direct access; repeatable or
                       comma-separated (auto-detected LAN/Tailscale IPv4 interfaces and 127.0.0.1
                       are always included)
  --direct-token <token>
                       Direct listener token, 16..256 characters (default: random per run)
  --agents-json <json>
                       Agent catalog from agent-host: JSON array of {id,name,kind,state,path}.
                       Its ids decide which agents this bridge advertises/runs; states are
                       recomputed live (DSH from --agent-status-file, Codex from probing).
  --no-codex           Disable the Codex agent and its /codex/ routes (same as --agents dsh)
  --codex-bin <cmd>    Codex CLI executable (its app-server hosts the sessions; default: codex)
  --codex-cwd <dir>    Working directory for agent sessions (default: /home/qunikin)
  --codex-timeout <s>  Agent turn timeout in seconds, 1..600 (default: 180)
  --sessions-file <path>
                       Persisted agent session records (default: agent-sessions.json beside
                       --agent-status-file, or $XDG_STATE_HOME/rustdevice/agent-sessions.json)
  -h, --help           Show this help

The local DSH must be reachable by the bridge. With --spawn-dsh the bridge owns the DSH process and
recreates it when the launch token is no longer valid. Without it, pass --dsh-url/--dsh-token; a
DSH restart changes the token and requires restarting the bridge.

The direct listener is plain HTTP/WebSocket protected by its token (a query token is exchanged for
an HttpOnly cookie; Bearer is also accepted). Use it only on trusted LAN/Tailscale links, bind it to
a private interface when possible, and pass --direct-listen off to disable it. Tokens are never
printed.

Secrets without argv exposure: --hub-token-stdin reads the hub token from the first stdin line;
--dsh-url-stdin reads the DSH launch URL from the next stdin line (order: hub token, then DSH URL
when both are given). RUSTDEVICE_HUB_TOKEN and RUSTDEVICE_DSH_URL are accepted as environment
fallbacks. --token/--dsh-url/--dsh-token remain for manual use but are visible in the process list.
`);
}

function defaultCapabilitiesPath() {
  if (process.env.RUSTDEVICE_HOST_CAPABILITIES_FILE) {
    return process.env.RUSTDEVICE_HOST_CAPABILITIES_FILE;
  }
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(stateHome, 'rustdevice', 'host-capabilities.json');
}

export function parseArgs(argv) {
  const args = {
    spawnDsh: false,
    dshOrigin: 'http://127.0.0.1:3080',
    dshCommand: 'dsh',
    directListen: 'auto',
    directAdvertise: [],
    hubTokenStdin: false,
    dshUrlStdin: false,
    agentStatusFile: null,
    capabilitiesFile: defaultCapabilitiesPath(),
    hostScript: process.env.RUSTDEVICE_HOST_SCRIPT || '',
    agentsCatalog: null,
    noCodex: false,
    codexBin: 'codex',
    codexCwd: null,
    codexTimeoutSec: 180,
    sessionsFile: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    switch (option) {
      case '-h':
      case '--help':
        usage();
        process.exit(0);
        break;
      case '--hub':
        args.hub = argv[++i];
        break;
      case '--token':
        args.token = argv[++i];
        break;
      case '--device-id':
        args.deviceId = argv[++i];
        break;
      case '--name':
        args.name = argv[++i];
        break;
      case '--dsh-url':
        args.dshUrl = argv[++i];
        break;
      case '--dsh-token':
        args.dshToken = argv[++i];
        break;
      case '--dsh-origin':
        args.dshOrigin = (argv[++i] ?? '').replace(/\/+$/, '');
        break;
      case '--spawn-dsh':
        args.spawnDsh = true;
        break;
      case '--dsh-command':
        args.dshCommand = argv[++i];
        break;
      case '--hub-token-stdin':
        args.hubTokenStdin = true;
        break;
      case '--dsh-url-stdin':
        args.dshUrlStdin = true;
        break;
      case '--agent-status-file': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--agent-status-file requires a path');
        }
        args.agentStatusFile = value;
        break;
      }
      case '--capabilities-file': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--capabilities-file requires a path');
        }
        args.capabilitiesFile = value;
        break;
      }
      case '--host-script': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--host-script requires a path');
        }
        args.hostScript = value;
        break;
      }
      case '--direct-listen': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--direct-listen requires a value (auto, off or host:port)');
        }
        args.directListen = value;
        break;
      }
      case '--direct-advertise': {
        const value = argv[++i];
        if (value === undefined || value === '') {
          throw new Error('--direct-advertise requires a host');
        }
        args.directAdvertise.push(value);
        break;
      }
      case '--direct-token': {
        const value = argv[++i];
        if (value === undefined || value.trim() === '') {
          throw new Error('--direct-token requires a non-empty value');
        }
        args.directToken = value;
        break;
      }
      case '--agents-json': {
        const value = argv[++i];
        if (value === undefined || value === '') throw new Error('--agents-json requires a JSON value');
        let parsed;
        try {
          parsed = JSON.parse(value);
        } catch (_) {
          throw new Error('--agents-json must be valid JSON');
        }
        const valid = validateAgents(parsed);
        if (!valid || valid.some((agent) => !AGENT_IDS.includes(agent.id))) {
          throw new Error('--agents-json must be an array of valid known agents');
        }
        args.agentsCatalog = valid;
        break;
      }
      case '--no-codex':
        args.noCodex = true;
        break;
      case '--codex-bin': {
        const value = argv[++i];
        if (value === undefined || value.trim() === '') throw new Error('--codex-bin requires a value');
        args.codexBin = value.trim();
        break;
      }
      case '--codex-cwd': {
        const value = argv[++i];
        if (value === undefined || value.trim() === '') throw new Error('--codex-cwd requires a directory');
        args.codexCwd = value.trim();
        break;
      }
      case '--codex-timeout': {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1 || value > 600) {
          throw new Error('--codex-timeout must be an integer in 1..600 seconds');
        }
        args.codexTimeoutSec = value;
        break;
      }
      case '--sessions-file': {
        const value = argv[++i];
        if (value === undefined || value.trim() === '') throw new Error('--sessions-file requires a path');
        args.sessionsFile = value.trim();
        break;
      }
      default:
        throw new Error(`unknown argument: ${option}`);
    }
  }
  if (!args.hub) throw new Error('--hub is required');
  if (!args.deviceId) {
    args.deviceId = basename(process.env.HOSTNAME ?? 'rustdevice-dsh');
  }
  args.name ||= args.deviceId;
  if (args.hubTokenStdin && args.token) {
    throw new Error('use either --token or --hub-token-stdin, not both');
  }
  if (args.dshUrlStdin && (args.dshUrl || args.dshToken)) {
    throw new Error('use either --dsh-url/--dsh-token or --dsh-url-stdin, not both');
  }
  if (!args.token && !args.hubTokenStdin && process.env.RUSTDEVICE_HUB_TOKEN) {
    args.token = process.env.RUSTDEVICE_HUB_TOKEN;
  }
  if (!args.dshUrl && !args.dshToken && !args.dshUrlStdin && process.env.RUSTDEVICE_DSH_URL) {
    args.dshUrl = process.env.RUSTDEVICE_DSH_URL;
  }
  if (args.spawnDsh && (args.dshUrl || args.dshToken || args.dshUrlStdin)) {
    throw new Error('use either --spawn-dsh or --dsh-url/--dsh-token/--dsh-url-stdin, not both');
  }
  if (!args.spawnDsh && !args.dshUrl && !args.dshToken && !args.dshUrlStdin) {
    throw new Error(
      'one of --spawn-dsh, --dsh-url, --dsh-token or --dsh-url-stdin is required',
    );
  }
  args.hub = args.hub.replace(/\/+$/, '');
  return args;
}
