// Outbound hub connection (`/ws/agent?role=dsh`): registration (direct listener + agents list),
// agent_status forwarding, HTTP (DSH relay or headless CLI agent sessions via /<agent>/...) and
// WebSocket relay, session cleanup and reconnect/backoff.
import { AGENT_POLL_MS, WS_OPEN_TIMEOUT_MS } from './constants.mjs';
import { buildAgentStatusPayload, readAgentStatus } from './agent-status.mjs';
import { withTimeout } from '../lib/timeout.mjs';
import {
  buildAgents,
  buildRegisterPayload,
  dshStateFromHostState,
  resolveBridgeAgentIds,
} from '../agents/catalog.mjs';
import { matchCliAgentPath } from '../agents/route.mjs';
import { handleCodexRelay } from '../agents/codex-http.mjs';
import { runHostAction } from './host-actions.mjs';

// Builds the registration message for each hub connection: unchanged `direct` field plus the
// `agents` list. DSH state comes from --agent-status-file (managed/external/offline); Codex state
// comes from the live availability probe. When no Codex service exists (standalone bridge without
// codex), only DSH is advertised. Invalid agents are omitted as a whole by buildRegisterPayload.
export function registerPayload(args, direct, codex = null) {
  const ids = resolveBridgeAgentIds(args).filter((id) => id === 'dsh' || (id === 'codex' && codex));
  const status = args.agentStatusFile ? readAgentStatus(args.agentStatusFile) : null;
  const dshState = dshStateFromHostState(status?.state, { spawnDsh: args.spawnDsh === true });
  const codexAvailable = typeof codex?.agentAvailable === 'function'
    ? codex.agentAvailable('codex')
    : codex?.available === true;
  const agents = buildAgents({ ids, dshState, codexAvailable });
  return buildRegisterPayload({
    direct: direct
      ? { hosts: direct.hosts, port: direct.port, token: direct.token }
      : null,
    agents,
  });
}

export function connectHub(args, auth, direct, codex = null) {
  const hubUrl = new URL('/ws/agent', args.hub);
  hubUrl.protocol = hubUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  hubUrl.searchParams.set('device_id', args.deviceId);
  hubUrl.searchParams.set('role', 'dsh');
  if (args.token) hubUrl.searchParams.set('token', args.token);
  hubUrl.searchParams.set('name', args.name);

  let retryDelay = 500;
  let stopped = false;
  let retryTimer = null;
  let currentSocket = null;
  const wsSessions = new Map();
  let lastAgentStatus = null;
  let agentTimer = null;

  // Forwards the agent-host state and host-capabilities files as `agent_status` messages. The
  // payload is derived only from the whitelisted non-sensitive fields; secrets from params are
  // never included. Sends on every hub open and whenever the derived payload changes.
  function sendAgentStatus(force = false) {
    if (!args.agentStatusFile && !args.capabilitiesFile) return;
    const payload = buildAgentStatusPayload(args);
    if (!payload) return;
    const socket = currentSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (!force && payload === lastAgentStatus) return;
    lastAgentStatus = payload;
    try {
      socket.send(payload);
    } catch (_) {}
  }

  function closeAllSessions() {
    for (const entry of wsSessions.values()) {
      // Mark pending opens as closed so they cannot attach to an upstream that outlives the hub
      // connection (otherwise a reconnect would leak the previous DSH WebSocket).
      entry.closed = true;
      try {
        entry.ws?.close(1001, 'bridge reconnecting');
      } catch (_) {}
    }
    wsSessions.clear();
  }

  async function handleHttp(message, socket) {
    try {
      const body = message.body ? Buffer.from(message.body, 'base64') : undefined;
      let result;
      const agentRoute = matchCliAgentPath(message.path);
      if (agentRoute) {
        // Headless CLI agent sessions are served by this bridge under /dsh/<id>/<agent>/...;
        // everything else stays the legacy DSH proxy.
        result = await handleCodexRelay(codex, {
          method: message.method,
          route: agentRoute,
          basePath: `/dsh/${encodeURIComponent(args.deviceId)}`,
          body,
          headers: Array.isArray(message.headers) ? message.headers : [],
        });
      } else {
        result = await auth.request(message.method, message.path, message.headers ?? [], body);
      }
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'http_response',
          requestId: message.requestId,
          status: result.status,
          headers: result.headers,
          body: result.body,
        }));
      }
    } catch (error) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'http_error',
          requestId: message.requestId,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
  }

  // Remote host actions forwarded by the hub (`POST /api/host-action`): screen off/on and
  // mute/unmute. Best-effort: failures are logged, the hub relay keeps running.
  async function handleHostAction(message) {
    const result = await runHostAction(message.action, { script: args.hostScript || undefined });
    if (result.ok) {
      console.log(`[bridge] host action ${result.action} ok`);
    } else {
      console.error(
        `[bridge] host action ${result.action || '?'} failed: ${result.error}${result.detail ? ` (${result.detail})` : ''}`,
      );
    }
  }

  function handleWsOpen(message, socket) {
    const session = { ws: null, closed: false };
    wsSessions.set(message.requestId, session);
    const opening = auth.openWebSocket(message.path);
    withTimeout(opening, WS_OPEN_TIMEOUT_MS, 'DSH WebSocket open timed out').then((ws) => {
      if (session.closed || socket.readyState !== WebSocket.OPEN) {
        wsSessions.delete(message.requestId);
        try {
          ws.close();
        } catch (_) {}
        return;
      }
      session.ws = ws;
      ws.binaryType = 'arraybuffer';
      ws.addEventListener('open', () => {
        if (session.closed) return;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'ws_opened', requestId: message.requestId }));
        }
      });
      ws.addEventListener('message', (event) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (typeof event.data === 'string') {
          socket.send(JSON.stringify({
            type: 'ws_frame',
            requestId: message.requestId,
            data: event.data,
            binary: false,
          }));
        } else {
          const bytes = Buffer.from(event.data);
          socket.send(JSON.stringify({
            type: 'ws_frame',
            requestId: message.requestId,
            data: bytes.toString('base64'),
            binary: true,
          }));
        }
      });
      ws.addEventListener('close', (event) => {
        wsSessions.delete(message.requestId);
        if (session.closed) return;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: 'ws_close',
            requestId: message.requestId,
            code: event.code,
            reason: event.reason,
          }));
        }
      });
      ws.addEventListener('error', () => {
        if (session.closed) return;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: 'ws_error',
            requestId: message.requestId,
            error: 'DSH WebSocket connection failed',
          }));
        }
      });
    }).catch((error) => {
      // A WebSocket that finishes opening after the timeout must not stay alive unattached.
      opening.then(
        (late) => {
          try {
            late.close();
          } catch (_) {}
        },
        () => {},
      );
      wsSessions.delete(message.requestId);
      if (session.closed) return;
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'ws_error',
          requestId: message.requestId,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    });
  }

  function connect() {
    if (stopped) return;
    const socket = new WebSocket(hubUrl.href);
    currentSocket = socket;

    socket.addEventListener('open', () => {
      retryDelay = 500;
      console.log(`[bridge] connected to hub as ${args.deviceId} (${args.name})`);
      try {
        // Built per connection so agents reflect the current state (DSH state file, Codex probe).
        const registration = registerPayload(args, direct, codex);
        socket.send(JSON.stringify(registration));
        if (direct) {
          console.log(
            `[bridge] registered direct listener hosts=${direct.hosts.join(',')} port=${direct.port}`,
          );
        } else {
          console.log('[bridge] registered direct listener disabled');
        }
        if (Array.isArray(registration.agents) && registration.agents.length) {
          console.log(
            `[bridge] registered agents ${registration.agents.map((agent) => `${agent.id}=${agent.state}`).join(' ')}`,
          );
        }
      } catch (error) {
        console.error(
          `[bridge] failed to send registration: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      sendAgentStatus(true);
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      switch (message.type) {
        case 'hello_ack':
          console.log(`[bridge] hub acknowledged role=${message.role} connection=${message.connectionId}`);
          break;
        case 'host_action':
          void handleHostAction(message);
          break;
        case 'http_request':
          void handleHttp(message, socket);
          break;
        case 'ws_open':
          handleWsOpen(message, socket);
          break;
        case 'ws_frame': {
          const session = wsSessions.get(message.requestId);
          const ws = session?.ws;
          if (!ws || ws.readyState !== WebSocket.OPEN) return;
          try {
            if (message.binary) {
              ws.send(Buffer.from(message.data, 'base64'));
            } else {
              ws.send(message.data);
            }
          } catch (_) {}
          break;
        }
        case 'ws_close': {
          const session = wsSessions.get(message.requestId);
          if (session) {
            session.closed = true;
            try {
              session.ws?.close(1000);
            } catch (_) {}
            wsSessions.delete(message.requestId);
          }
          break;
        }
        default:
          break;
      }
    });

    socket.addEventListener('close', (event) => {
      if (currentSocket === socket) currentSocket = null;
      closeAllSessions();
      if (stopped) return;
      console.log(`[bridge] hub connection closed code=${event.code}; reconnecting in ${retryDelay}ms`);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 10000);
    });

    socket.addEventListener('error', () => {
      // close will follow; avoid noisy duplicate logging
    });

    return socket;
  }

  return {
    start() {
      connect();
      if ((args.agentStatusFile || args.capabilitiesFile) && !agentTimer) {
        agentTimer = setInterval(() => sendAgentStatus(false), AGENT_POLL_MS);
        agentTimer.unref?.();
      }
    },
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (agentTimer) {
        clearInterval(agentTimer);
        agentTimer = null;
      }
      const socket = currentSocket;
      currentSocket = null;
      closeAllSessions();
      try {
        socket?.close(1000, 'bridge shutting down');
      } catch (_) {}
    },
  };
}
