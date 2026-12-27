// Shared child-process environment hygiene for managed/legacy DSH and bridge children.
//
// Managed DSH, legacy `--spawn-dsh` DSH and bridge children must never inherit RustDevice
// config/secrets (hub token, DSH launch URL, state paths) or the parent shell's DSH session
// pointers: secrets reach the bridge only via stdin, and each process reads its own config/args.
import process from 'node:process';

export function sanitizedChildEnv(base = process.env, extra = {}) {
  const env = { ...base };
  delete env.DSH_PROFILE_DIR;
  delete env.DSH_WEB_URL;
  delete env.DSH_SESSION_ID;
  for (const key of Object.keys(env)) {
    if (/^RUSTDEVICE_/i.test(key) || /^DSH_.*(TOKEN|SECRET|PASSWORD|URL)/i.test(key)) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) env[key] = value;
  }
  return env;
}
