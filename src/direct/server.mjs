// Direct listener lifecycle: binds the HTTP server, wires HTTP/WS handlers, falls back to an
// ephemeral port for `auto`, and returns the advertised hosts/URLs/token plus a close() handle.
import http from 'node:http';
import {
  directHosts,
  directUri,
  parseListen,
  resolveDirectToken,
} from './auth.mjs';
import { handleHttp, rejectUpgrade, sendText } from './http.mjs';
import { handleUpgrade } from './ws.mjs';

export async function startDirectServer(args, auth, codex = null) {
  const spec = parseListen(args.directListen);
  if (!spec) return null;
  const token = resolveDirectToken(args);
  const state = {
    version: args.version ?? '0.2.0',
    deviceId: args.deviceId,
    token,
    auth,
    codex,
    sockets: new Set(),
  };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    handleHttp(state, req, res).catch(() => {
      if (!res.headersSent) sendText(res, 500, 'Direct relay error');
      try {
        res.end();
      } catch (_) {}
    });
  });
  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(state, req, socket, head).catch(() => {
      rejectUpgrade(socket, 502, 'Direct relay error');
    });
  });
  const listen = (host, port) => new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  let port;
  try {
    port = await listen(spec.host, spec.port);
  } catch (error) {
    if (spec.fallbackPort && error && error.code === 'EADDRINUSE') {
      port = await listen(spec.host, 0);
    } else {
      throw error;
    }
  }
  server.on('error', (error) => {
    console.error(`[direct] listener error: ${error instanceof Error ? error.message : String(error)}`);
  });
  const hosts = directHosts(args.directAdvertise, spec.host);
  const close = () => {
    for (const socket of state.sockets) {
      try {
        socket.destroy();
      } catch (_) {}
    }
    state.sockets.clear();
    try {
      server.closeAllConnections?.();
      server.close();
    } catch (_) {}
  };
  return {
    server,
    port,
    hosts,
    token,
    urls: hosts.map((host) => directUri(host, port)),
    close,
  };
}
