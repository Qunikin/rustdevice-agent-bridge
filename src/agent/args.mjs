// Agent-host CLI parsing and `--help` text. The usage text is part of the user-visible CLI
// contract and intentionally mirrors README/agent docs.
import process from 'node:process';
import { AGENT_VERSION } from './constants.mjs';

function usage() {
  console.log(`rustdevice-agent-host ${AGENT_VERSION}

Host-side supervisor for RustDevice agent auto-attach (managed DSH + bridge, optional Codex).

USAGE:
  node src/agent-host.mjs [--config <path>] [options]
  node src/agent-host.mjs --init-config [--config <path>] [--force]
  node src/agent-host.mjs --auto-config [--config <path>]
  node src/agent-host.mjs --status [--state-file <path>]
  node src/agent-host.mjs --once [--config <path>] [--external-port <port>]

OPTIONS:
  --config <path>        Agent config (default $XDG_CONFIG_HOME/rustdevice/dsh-agent.json)
  --state-file <path>    State file (default $XDG_STATE_HOME/rustdevice/dsh-agent-state.json)
  --capabilities-file <path>
  --host-script <path>   Extended-display helper used for remote screen-off (default
                         /usr/share/rustdevice/scripts/rustdevice-extended-display.py)
                         Host capabilities JSON (default $XDG_STATE_HOME/rustdevice/
                         host-capabilities.json or RUSTDEVICE_HOST_CAPABILITIES_FILE)
  --mode <managed|external>
                         Override config mode. managed (default) spawns DSH+bridge;
                         external only probes an existing DSH (never attaches/kills it)
  --external-port <port> Port probed as an external DSH (default 3080, or config externalPort)
  --dsh-command <cmd>    DSH executable for managed mode (default: dsh)
  --dsh-home <dir>       DSH_HOME for the managed DSH only (default: inherit/same ~/.dsh)
  --dsh-retry-ms <ms>    Re-check interval while dsh_missing (default 10000; 100..60000)
  --agents <spec>        Agents advertised to the hub: auto (default; DSH + Codex, Codex shown
                         unavailable when missing), dsh (DSH only) or dsh,codex
  --no-codex             Disable the Codex agent (same as --agents dsh)
  --codex-cwd <dir>      Working directory for \`codex exec\` (default: /home/qunikin)
  --codex-bin <cmd>      Codex executable (default: codex)
  --hub-url <url>        Override config hubUrl (no credentials/query in URL)
  --device-id <id>       Override config deviceId
  --name <name>          Override config name
  --hub-token-stdin      Read the hub token from one stdin line (overrides config token)
  --init-config          Write a 0600 config template (never prints tokens)
  --auto-config          Generate the config from the RustDevice client options (ID server
                         host on port 2120; hub token = explicit rustdevice-dsh-token or the
                         RustDesk server \`key\`; device id from \`rustdevice --get-id\`; name from
                         the hostname or RUSTDEVICE_AGENT_NAME), or refresh a config this
                         command generated earlier. Never overwrites a manual config.
  --status               Print the current state file and exit
  --once                 Probe the external DSH once, write state and exit (no children)
  --force                With --init-config, overwrite an existing config
  -h, --help             Show this help

Config ($XDG_CONFIG_HOME/rustdevice/dsh-agent.json, 0600):
  { "hubUrl": "http://<hub>:2120", "hubToken": "<secret>", "deviceId": "<id>",
    "name": "<display name>", "port": null, "mode": "managed",
    "dshCommand": "dsh", "dshHome": null, "directListen": "auto", "externalPort": 3080,
    "dshRetryMs": 10000 }
  If the file is missing, hubUrl/hubToken are read read-only from the existing RustDevice
  local options ($XDG_CONFIG_HOME/rustdevice/RustDevice_local.toml [options]
  rustdevice-dsh-hub / rustdevice-dsh-token). Both hubToken and the DSH launch URL are passed
  to the bridge over stdin; they never appear in argv, logs, state or API responses.

State ($XDG_STATE_HOME/rustdevice/dsh-agent-state.json, 0600):
  { "state": "managed|starting|external_detected|dsh_missing|error", "mode": "managed|external",
    "pid": <bridge pid|null>, "dshPid": <managed DSH pid|null>, "port": <DSH port|null>,
    "since": <epoch sec>, "lastError": <string|null>, "version": "...",
    "externalDetected": <bool>, "externalPort": <detected port|null>, "updated_at": <epoch sec> }
  Never contains hubToken, DSH launch URL/token or any URL query.

Notes:
- Managed mode uses the same ~/.dsh profile (login/sessions/workspace) and never touches an
  already-running DSH (e.g. 127.0.0.1:3080); external detection is read-only HTTP GET only.
- DSH failures restart after 1s and 2s; the third consecutive DSH failure is terminal error
  until the agent host is restarted. Bridge failures restart with 1s/2s/4s backoff (capped).
- If the managed DSH executable is missing (ENOENT/EACCES) the host enters dsh_missing and
  re-checks every dshRetryMs (default 10s) while remaining in dsh_missing; as soon as the
  executable appears, managed startup proceeds automatically (probe log is rate-limited).
  Other spawn failures (e.g. ELOOP/EMFILE) count as DSH failures and use the same 1s/2s/
  terminal-error backoff, so the state never sticks in starting/managed.
- SIGINT/SIGTERM handlers are installed before any child is spawned; a signal during the
  startup window still cleans up any already-started child (no orphans).
- A managed DSH is restarted with the configured port when free, otherwise on an ephemeral port.
- --spawn-dsh stderr on the legacy bridge path is redacted and length-limited before logging.
- SIGTERM/SIGINT stops bridge then DSH, writes dsh_missing and exits 0.
`);
}

export function parseArgs(argv) {
  const args = {
    config: null,
    stateFile: null,
    capabilitiesFile: null,
    hostScript: null,
    mode: null,
    externalPort: null,
    dshCommand: null,
    dshHome: null,
    dshRetryMs: null,
    hubUrl: null,
    deviceId: null,
    name: null,
    agents: null,
    noCodex: false,
    codexCwd: null,
    codexBin: null,
    hubTokenStdin: false,
    initConfig: false,
    autoConfig: false,
    status: false,
    once: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    const takeValue = () => {
      const value = argv[++i];
      if (value === undefined || value === '') throw new Error(`${option} requires a value`);
      return value;
    };
    switch (option) {
      case '-h':
      case '--help':
        usage();
        process.exit(0);
        break;
      case '--config':
        args.config = takeValue();
        break;
      case '--state-file':
        args.stateFile = takeValue();
        break;
      case '--capabilities-file':
        args.capabilitiesFile = takeValue();
        break;
      case '--host-script':
        args.hostScript = takeValue();
        break;
      case '--mode': {
        const value = takeValue();
        if (value !== 'managed' && value !== 'external') {
          throw new Error('--mode must be managed or external');
        }
        args.mode = value;
        break;
      }
      case '--external-port': {
        const value = Number(takeValue());
        if (!Number.isInteger(value) || value < 1 || value > 65535) {
          throw new Error('--external-port must be 1..65535');
        }
        args.externalPort = value;
        break;
      }
      case '--dsh-command':
        args.dshCommand = takeValue();
        break;
      case '--dsh-home':
        args.dshHome = takeValue();
        break;
      case '--dsh-retry-ms': {
        const value = Number(takeValue());
        if (!Number.isInteger(value) || value < 100 || value > 60000) {
          throw new Error('--dsh-retry-ms must be an integer in 100..60000');
        }
        args.dshRetryMs = value;
        break;
      }
      case '--agents':
        args.agents = takeValue();
        break;
      case '--no-codex':
        args.noCodex = true;
        break;
      case '--codex-cwd':
        args.codexCwd = takeValue();
        break;
      case '--codex-bin':
        args.codexBin = takeValue();
        break;
      case '--hub-url':
        args.hubUrl = takeValue();
        break;
      case '--device-id':
        args.deviceId = takeValue();
        break;
      case '--name':
        args.name = takeValue();
        break;
      case '--hub-token-stdin':
        args.hubTokenStdin = true;
        break;
      case '--init-config':
        args.initConfig = true;
        break;
      case '--auto-config':
        args.autoConfig = true;
        break;
      case '--status':
        args.status = true;
        break;
      case '--once':
        args.once = true;
        break;
      case '--force':
        args.force = true;
        break;
      default:
        throw new Error(`unknown argument: ${option}`);
    }
  }
  return args;
}
