// `--once`: single diagnostic external-DSH probe that writes the state file and prints the same
// JSON document. Hub credentials are not required for this path.
import { AGENT_VERSION, DEFAULT_EXTERNAL_PORT } from './constants.mjs';
import { loadConfig, pathsFor } from './config.mjs';
import { writeFile0600 } from './fs.mjs';
import { nowSec } from './log.mjs';
import { probeExternalPorts } from './probe.mjs';

export async function runOnce(args) {
  const paths = pathsFor(args);
  const ports = new Set();
  // `--once` is a probe-only diagnostic; hub credentials are not required. When no config exists
  // (and --config was not forced), still probe --external-port or the default 3080.
  try {
    const config = await loadConfig(args);
    ports.add(config.externalPort);
    if (config.port) ports.add(config.port);
  } catch (error) {
    if (args.config) throw error;
    ports.add(args.externalPort ?? DEFAULT_EXTERNAL_PORT);
  }
  if (args.externalPort) ports.add(args.externalPort);
  const { found: detected, port: detectedPort } = await probeExternalPorts(ports);
  const document = {
    state: detected ? 'external_detected' : 'dsh_missing',
    mode: 'external',
    pid: null,
    dshPid: null,
    port: detectedPort,
    since: nowSec(),
    lastError: null,
    version: AGENT_VERSION,
    externalDetected: detected,
    externalPort: detectedPort,
    updated_at: nowSec(),
  };
  writeFile0600(paths.stateFile, `${JSON.stringify(document, null, 2)}\n`);
  console.log(JSON.stringify(document));
  return 0;
}
