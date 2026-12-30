// Remote host actions triggered from a controller's device bubble: the hub forwards
// `POST /api/host-action` as a `host_action` message on this (dsh) connection. Screen off/on
// turns the physical monitors off while keeping the virtual screen (and the remote stream)
// alive via the extended-display helper's `privacy` command; mute/unmute mutes the host's
// default audio sink with PipeWire's wpctl. `sunshine-pair` asks the helper to submit a
// pending Sunshine pairing on the host, so the controller reuses the RustDevice session
// instead of holding or typing Sunshine credentials. The helper path is configured with
// --host-script (default /usr/share/rustdevice/scripts/rustdevice-extended-display.py on
// installed hosts).
import { execFile } from 'node:child_process';
import process from 'node:process';

export const HOST_ACTIONS = ['screen-off', 'screen-on', 'mute', 'unmute', 'sunshine-pair'];

export const DEFAULT_HOST_SCRIPT = '/usr/share/rustdevice/scripts/rustdevice-extended-display.py';

function compact(text, limit = 400) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

// Runs one host action and resolves { ok, action, detail? }. Never rejects: a failing or
// unknown action is reported (and logged by the caller) instead of breaking the hub relay.
export function runHostAction(action, options = {}) {
  const {
    script = DEFAULT_HOST_SCRIPT,
    python = process.env.RUSTDEVICE_PYTHON || 'python3',
    wpctl = 'wpctl',
    timeoutMs = 15000,
  } = options;
  return new Promise((resolve) => {
    if (!HOST_ACTIONS.includes(action)) {
      resolve({ ok: false, action: String(action ?? ''), error: 'unknown_action' });
      return;
    }
    let command;
    let args;
    if (action === 'mute' || action === 'unmute') {
      command = wpctl;
      args = ['set-mute', '@DEFAULT_AUDIO_SINK@', action === 'mute' ? '1' : '0'];
    } else {
      if (!script) {
        resolve({ ok: false, action, error: 'host_script_missing' });
        return;
      }
      command = python;
      args =
        action === 'sunshine-pair'
          ? [script, 'sunshine-pair']
          : [script, 'privacy', action === 'screen-off' ? 'on' : 'off'];
    }
    try {
      execFile(command, args, { timeout: timeoutMs, env: process.env }, (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            action,
            error: 'command_failed',
            detail: compact(stderr || stdout || error.message),
          });
          return;
        }
        resolve({ ok: true, action, detail: compact(stdout) });
      });
    } catch (error) {
      resolve({ ok: false, action, error: 'command_failed', detail: compact(error?.message) });
    }
  });
}
