// Direct WebSocket relay: RFC 6455 server-side peers, authentication/handshake hardening and
// bidirectional frame forwarding to the DSH upstream WebSocket.
import { createHash } from 'node:crypto';
import { withTimeout } from '../lib/timeout.mjs';
import { isUnsafeUpstreamPath } from '../lib/upstream-path.mjs';
import { MAX_SOCKET_BUFFER, MAX_WS_MESSAGE, OPEN_TIMEOUT_MS, WS_GUID } from './constants.mjs';
import { queryWithoutToken, requestAuthorized } from './auth.mjs';
import { rejectUpgrade } from './http.mjs';

function sendableCloseCode(code) {
  if (
    code === 1000 ||
    code === 1001 ||
    code === 1002 ||
    code === 1003 ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  // 1005/1006 and other reserved or out-of-range codes must never appear on the wire.
  return 1011;
}

function truncateUtf8(value, limit) {
  const buffer = Buffer.from(String(value ?? ''), 'utf8');
  if (buffer.length <= limit) return buffer;
  let end = limit;
  // Step back over the tail of a multi-byte character cut by the limit.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end);
}

class WsPeer {
  constructor(socket, onMessage) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.fragmentSize = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('close', () => {
      this.closed = true;
    });
    socket.on('error', () => {
      this.closed = true;
    });
  }

  feed(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      while (this.parseFrame()) {
        if (this.closed) break;
      }
    } catch (_) {
      this.close(1002, 'protocol error');
    }
  }

  buildFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, payload]);
  }

  sendFrame(opcode, payload) {
    if (this.closed) return;
    if (this.socket.writableLength > MAX_SOCKET_BUFFER) {
      // A peer that stops reading must not make the bridge buffer without bound.
      this.close(1008, 'too much buffered data');
      return;
    }
    try {
      this.socket.write(this.buildFrame(opcode, payload));
    } catch (_) {
      this.closed = true;
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    const text = truncateUtf8(reason, 123);
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(sendableCloseCode(code), 0);
    text.copy(payload, 2);
    try {
      this.socket.write(this.buildFrame(0x8, payload));
      this.socket.end();
    } catch (_) {}
  }

  parseFrame() {
    const buffer = this.buffer;
    if (buffer.length < 2) return false;
    const first = buffer[0];
    const second = buffer[1];
    if (first & 0x70) throw new Error('reserved bits set');
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) return false;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return false;
      const big = buffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_WS_MESSAGE)) throw new Error('frame too large');
      length = Number(big);
      offset = 10;
    }
    if (!masked) throw new Error('client frame must be masked');
    if (buffer.length < offset + 4 + length) return false;
    const mask = buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) {
      payload[i] = buffer[offset + i] ^ mask[i & 3];
    }
    this.buffer = buffer.subarray(offset + length);
    if (opcode >= 0x8) {
      if (!fin || length > 125) throw new Error('invalid control frame');
      if (opcode === 0x8) {
        if (length === 1) throw new Error('invalid close frame payload');
        const code = length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
      } else if (opcode === 0x9) {
        this.sendFrame(0xa, payload);
      } else if (opcode !== 0xa) {
        throw new Error('unknown control frame');
      }
      return true;
    }
    if (opcode === 0x0) {
      if (this.fragmentOpcode === null) throw new Error('unexpected continuation');
      this.fragmentSize += payload.length;
      if (this.fragmentSize > MAX_WS_MESSAGE) throw new Error('message too large');
      this.fragments.push(payload);
      if (fin) {
        const message = Buffer.concat(this.fragments);
        const originalOpcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = null;
        this.fragmentSize = 0;
        this.onMessage(originalOpcode, message);
      }
      return true;
    }
    if (opcode !== 0x1 && opcode !== 0x2) throw new Error('unsupported data frame');
    if (this.fragmentOpcode !== null) throw new Error('data frame during fragmented message');
    if (fin) {
      this.onMessage(opcode, payload);
    } else {
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      this.fragmentSize = payload.length;
      if (this.fragmentSize > MAX_WS_MESSAGE) throw new Error('message too large');
    }
    return true;
  }
}

function waitForOpen(ws, timeoutMs = OPEN_TIMEOUT_MS) {
  if (ws.readyState === 1) return Promise.resolve();
  if (ws.readyState !== 0) return Promise.reject(new Error('upstream websocket closed'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onOpen = () => finish(resolve);
    const onError = () => finish(reject, new Error('upstream websocket error'));
    const onClose = () => finish(reject, new Error('upstream websocket closed'));
    const timer = setTimeout(() => {
      finish(reject, new Error('upstream websocket timeout'));
      try {
        ws.close();
      } catch (_) {}
    }, timeoutMs);
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
    ws.addEventListener('close', onClose, { once: true });
  });
}

export async function handleUpgrade(state, req, socket, head) {
  socket.on('error', () => {});
  state.sockets.add(socket);
  let ws = null;
  let peer = null;
  let clientClosed = false;
  let handshakeSent = false;
  let rejected = false;
  const pending = [];
  const closeUpstream = () => {
    if (ws && ws.readyState < 2) {
      try {
        ws.close();
      } catch (_) {}
    }
  };
  socket.on('close', () => {
    clientClosed = true;
    state.sockets.delete(socket);
    closeUpstream();
  });
  const failUpgrade = (status, text) => {
    if (handshakeSent || rejected) return;
    rejected = true;
    closeUpstream();
    rejectUpgrade(socket, status, text);
  };

  let url;
  try {
    url = new URL(req.url ?? '/', 'http://direct.local');
  } catch (_) {
    failUpgrade(400, 'Bad request');
    return;
  }
  if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    failUpgrade(400, 'Expected websocket upgrade');
    return;
  }
  const match = /^\/dsh\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!match) {
    failUpgrade(404, 'Not found');
    return;
  }
  let segment;
  try {
    segment = decodeURIComponent(match[1]);
  } catch (_) {
    failUpgrade(400, 'Bad request');
    return;
  }
  const auth = requestAuthorized(state, req.headers, url);
  if (!(auth.query || auth.cookie || auth.bearer)) {
    failUpgrade(401, 'RustDevice DSH direct: unauthorized');
    return;
  }
  if (segment !== state.deviceId) {
    failUpgrade(404, 'Unknown device');
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !key) {
    failUpgrade(400, 'Missing websocket key');
    return;
  }
  const upstreamPath = `${match[2] || '/'}${queryWithoutToken(url.search)}`;
  // P3: never hand protocol-relative / `@`-authority / backslash paths to the upstream opener.
  if (isUnsafeUpstreamPath(upstreamPath)) {
    failUpgrade(404, 'Not found');
    return;
  }

  // Bound the whole open (cookie exchange included); close a socket that resolves after a timeout
  // instead of leaving it orphaned.
  const startedAt = Date.now();
  const opening = state.auth.openWebSocket(upstreamPath);
  try {
    ws = await withTimeout(opening, OPEN_TIMEOUT_MS, 'DSH websocket open timed out');
  } catch (error) {
    opening.then(
      (late) => {
        try {
          late.close();
        } catch (_) {}
      },
      () => {},
    );
    if (error && error.code === 'E_TIMEOUT') {
      failUpgrade(504, 'DSH host timed out');
    } else {
      failUpgrade(503, 'DSH host is not ready');
    }
    return;
  }
  if (clientClosed || socket.destroyed || rejected) {
    closeUpstream();
    return;
  }
  if (ws.readyState > 1) {
    failUpgrade(503, 'DSH websocket unavailable');
    return;
  }
  ws.binaryType = 'arraybuffer';

  ws.addEventListener('message', (event) => {
    let opcode = 0x1;
    let payload;
    const data = event.data;
    if (typeof data === 'string') {
      payload = Buffer.from(data, 'utf8');
    } else if (data instanceof ArrayBuffer) {
      opcode = 0x2;
      payload = Buffer.from(data);
    } else if (ArrayBuffer.isView(data)) {
      opcode = 0x2;
      payload = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    } else if (data && typeof data.arrayBuffer === 'function') {
      // Fallback for runtimes that ignore binaryType and deliver a Blob.
      data.arrayBuffer().then(
        (buffer) => {
          const binary = Buffer.from(buffer);
          if (peer) peer.sendFrame(0x2, binary);
          else if (!handshakeSent) pending.push([0x2, binary]);
        },
        () => {},
      );
      return;
    } else {
      return;
    }
    if (peer) peer.sendFrame(opcode, payload);
    else if (!handshakeSent) pending.push([opcode, payload]);
  });
  ws.addEventListener('close', (event) => {
    if (peer) {
      peer.close(event.code || 1000, event.reason || '');
    } else {
      failUpgrade(503, 'DSH websocket closed');
    }
  });
  ws.addEventListener('error', () => {
    if (peer) {
      peer.close(1011, 'DSH websocket error');
    } else {
      failUpgrade(503, 'DSH websocket unavailable');
    }
  });
  const remaining = Math.max(1, OPEN_TIMEOUT_MS - (Date.now() - startedAt));
  try {
    await waitForOpen(ws, remaining);
  } catch (_) {
    failUpgrade(503, 'DSH websocket unavailable');
    return;
  }
  if (clientClosed || socket.destroyed || !socket.writable || rejected) {
    closeUpstream();
    return;
  }
  if (ws.readyState !== 1) {
    failUpgrade(503, 'DSH websocket unavailable');
    return;
  }

  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  handshakeSent = true;
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  peer = new WsPeer(socket, (opcode, payload) => {
    if (ws.readyState !== 1) {
      peer.close(1001, 'DSH websocket closed');
      return;
    }
    try {
      if (opcode === 0x1) {
        ws.send(payload.toString('utf8'));
      } else if (opcode === 0x2) {
        ws.send(payload);
      }
    } catch (_) {
      peer.close(1011, 'DSH websocket send failed');
    }
  });
  for (const [opcode, payload] of pending) {
    peer.sendFrame(opcode, payload);
  }
  pending.length = 0;
  if (head && head.length) peer.feed(head);
}
