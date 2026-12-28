// Codex HTTP adapter for both transports:
// - handleCodexDirect: the direct listener (Node req/res) can stream SSE and set the direct cookie.
// - handleCodexRelay: the hub relay (single request/response message, 30s hub timeout) returns a
//   buffered response for the page and JSON APIs; `/api/stream` answers 501 with a poll hint.
// The page uses SSE on the direct listener and incremental `/api/status?offset=N` polling through
// the hub, because the relay protocol cannot stream one request.
import { renderCodexPage } from './codex-page.mjs';
import { MAX_PROMPT_CHARS } from './codex-runner.mjs';

export const MAX_RUN_BODY = 256 * 1024;
const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';

function offsetParam(search) {
  let raw = null;
  try {
    raw = new URLSearchParams(search || '').get('offset');
  } catch (_) {}
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export function parseRunBody(buffer, contentType) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer ?? '');
  const type = String(contentType || '').toLowerCase();
  let prompt;
  if (type.includes('application/x-www-form-urlencoded')) {
    prompt = new URLSearchParams(text).get('prompt');
  } else if (type.includes('application/json') || text.trim().startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      return { error: 'invalid_json' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'invalid_body' };
    prompt = parsed.prompt;
  } else {
    prompt = text;
  }
  if (typeof prompt !== 'string' || !prompt.trim()) return { error: 'prompt_required' };
  if ([...prompt].length > MAX_PROMPT_CHARS) return { error: 'prompt_too_long' };
  return { prompt };
}

function readBodyLimited(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error = new Error('body too large');
        error.code = 'E_TOO_LARGE';
        reject(error);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
  });
}

function enabledService(service) {
  return Boolean(service && service.enabled);
}

function base64Response(status, headers, body) {
  return { status, headers, body: (Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''))).toString('base64') };
}

function jsonResult(status, obj, extraHeaders = []) {
  const body = Buffer.from(JSON.stringify(obj));
  return {
    status,
    headers: [['content-type', JSON_TYPE], ['cache-control', 'no-store'], ...extraHeaders, ['content-length', String(body.length)]],
    body,
  };
}

function pageResult(service, transport) {
  const html = Buffer.from(renderCodexPage({ transport, version: service?.version ?? '' }));
  return {
    status: 200,
    headers: [['content-type', 'text/html; charset=utf-8'], ['cache-control', 'no-store'], ['content-length', String(html.length)]],
    body: html,
  };
}

function redirectResult(location, extraHeaders = []) {
  return {
    status: 302,
    headers: [['location', location], ['cache-control', 'no-store'], ['referrer-policy', 'no-referrer'], ['content-length', '0'], ...extraHeaders],
    body: Buffer.alloc(0),
  };
}

function notFoundResult(service) {
  if (!enabledService(service)) {
    return jsonResult(404, { ok: false, error: 'codex_disabled' });
  }
  return jsonResult(404, { ok: false, error: 'not_found' });
}

// ---- SSE (direct listener only) ----

function streamSse(service, req, res, { search, extra = [] } = {}) {
  const runner = service.runner;
  const startOffset = offsetParam(search) ?? 0;
  const headers = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  };
  for (const [name, value] of extra) headers[name.toLowerCase()] = value;
  res.writeHead(200, headers);
  let closed = false;
  let lastEnd = startOffset;
  let unsub = null;
  let heartbeat = null;
  let live = false;
  const queued = [];

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    if (unsub) {
      try {
        unsub();
      } catch (_) {}
    }
    try {
      res.end();
    } catch (_) {}
  };
  const write = (event, data) => {
    if (closed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (_) {
      cleanup();
    }
  };
  const sendChunk = (chunk) => {
    if (closed || !chunk || typeof chunk.end !== 'number' || chunk.end <= lastEnd) return;
    let text = chunk.text;
    if (typeof chunk.start === 'number' && chunk.start < lastEnd) {
      text = Buffer.from(chunk.text, 'utf8').subarray(lastEnd - chunk.start).toString('utf8');
    }
    lastEnd = chunk.end;
    write('chunk', { seq: chunk.seq, stream: chunk.stream, text, offset: chunk.end, at: chunk.at });
  };
  const finish = (job) => {
    if (closed) return;
    write('done', {
      jobId: job?.id ?? null,
      state: job?.state ?? 'idle',
      exitCode: job?.exitCode ?? null,
      signal: job?.signal ?? null,
      offset: lastEnd,
      error: job?.error ?? null,
      truncated: job?.truncated === true,
    });
    cleanup();
  };
  const processEvent = (event) => {
    if (closed || !event) return;
    if (event.type === 'chunk') sendChunk(event.chunk);
    else if (event.type === 'done') finish(event.job);
  };

  res.on('close', cleanup);
  req.on('close', () => {
    if (!res.writableEnded) cleanup();
  });
  unsub = runner.subscribe((event) => {
    if (!live) {
      queued.push(event);
      return;
    }
    processEvent(event);
  });
  const snapshot = runner.snapshot(startOffset);
  if (!snapshot) {
    write('done', { jobId: null, state: 'idle', exitCode: null, signal: null, offset: lastEnd, error: null, truncated: false });
    cleanup();
    return;
  }
  for (const chunk of snapshot.chunks) sendChunk(chunk);
  if (closed) return;
  live = true;
  for (const event of queued.splice(0)) processEvent(event);
  if (closed) return;
  if (!snapshot.running) {
    finish(snapshot);
    return;
  }
  heartbeat = setInterval(() => {
    if (closed) return;
    try {
      res.write(': keep-alive\n\n');
    } catch (_) {
      cleanup();
    }
  }, 10000);
  heartbeat.unref?.();
}

// ---- direct listener adapter ----

export async function handleCodexDirect(service, ctx) {
  const { req, res, method, route, basePath, search, setCookie } = ctx;
  const extra = setCookie ? [['set-cookie', setCookie]] : [];
  const sendResult = (result) => {
    if (res.headersSent) {
      try {
        res.end();
      } catch (_) {}
      return;
    }
    try {
      res.writeHead(result.status, result.headers);
      res.end(method === 'HEAD' ? undefined : result.body);
    } catch (_) {
      if (!res.headersSent) {
        try {
          res.writeHead(500, { 'content-type': TEXT_TYPE });
        } catch (__) {}
      }
      try {
        res.end();
      } catch (__) {}
    }
  };
  const sendJson = (status, obj) => sendResult(jsonResult(status, obj, extra));

  if (!enabledService(service)) {
    sendJson(404, { ok: false, error: 'codex_disabled' });
    return;
  }
  if (route.bare) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    sendResult(redirectResult(`${basePath}/codex/${route.search || search || ''}`, extra));
    return;
  }
  const sub = route.sub;
  if (sub === '/' || sub === '') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    sendResult(pageResult(service, 'direct'));
    return;
  }
  if (sub === '/favicon.ico') {
    if (res.headersSent) return;
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  if (sub === '/api/run') {
    if (method !== 'POST') {
      sendJson(405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    if (!service.available) {
      sendJson(503, { ok: false, error: 'codex_unavailable', codex: service.info() });
      return;
    }
    let body;
    try {
      body = await readBodyLimited(req, MAX_RUN_BODY);
    } catch (error) {
      sendJson(error?.code === 'E_TOO_LARGE' ? 413 : 400, { ok: false, error: error?.code === 'E_TOO_LARGE' ? 'body_too_large' : 'bad_body' });
      return;
    }
    const parsed = parseRunBody(body, req.headers['content-type']);
    if (parsed.error) {
      sendJson(400, { ok: false, error: parsed.error });
      return;
    }
    const result = service.run(parsed.prompt);
    if (result.ok) {
      sendJson(202, { ok: true, jobId: result.jobId, state: result.state, offset: result.offset ?? 0 });
    } else if (result.busy) {
      sendJson(409, { ok: false, error: 'busy', jobId: result.jobId, state: 'running' });
    } else {
      sendJson(result.error === 'empty_prompt' || result.error === 'prompt_too_long' ? 400 : 500, { ok: false, error: result.error || 'run_failed' });
    }
    return;
  }
  if (sub === '/api/stop') {
    if (method !== 'POST') {
      sendJson(405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    // Drain any small body so keep-alive connections stay healthy.
    try {
      await readBodyLimited(req, 16 * 1024);
    } catch (_) {}
    sendJson(200, service.stop());
    return;
  }
  if (sub === '/api/status') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    sendJson(200, service.status(offsetParam(route.search)));
    return;
  }
  if (sub === '/api/stream') {
    if (method !== 'GET') {
      sendJson(405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    streamSse(service, req, res, { search: route.search, extra });
    return;
  }
  sendJson(404, { ok: false, error: 'not_found' });
}

// ---- hub relay adapter (buffered; no streaming) ----

export async function handleCodexRelay(service, ctx) {
  const { method, route, basePath, body, headers = [] } = ctx;
  const asResult = (status, obj) => {
    const result = jsonResult(status, obj);
    return base64Response(result.status, result.headers, result.body);
  };
  const headerValue = (name) => {
    const lower = name.toLowerCase();
    for (const [key, value] of headers) {
      if (String(key).toLowerCase() === lower) return value;
    }
    return '';
  };
  if (!enabledService(service)) {
    return asResult(404, { ok: false, error: 'codex_disabled' });
  }
  if (route.bare) {
    if (method !== 'GET' && method !== 'HEAD') return asResult(405, { ok: false, error: 'method_not_allowed' });
    const target = `${basePath}/codex/${route.search || ''}`;
    return base64Response(302, [['location', target], ['cache-control', 'no-store'], ['referrer-policy', 'no-referrer'], ['content-length', '0']], Buffer.alloc(0));
  }
  const sub = route.sub;
  if (sub === '/' || sub === '') {
    if (method !== 'GET' && method !== 'HEAD') return asResult(405, { ok: false, error: 'method_not_allowed' });
    const page = pageResult(service, 'hub');
    return base64Response(page.status, page.headers, page.body);
  }
  if (sub === '/favicon.ico') {
    return base64Response(204, [['cache-control', 'no-store']], Buffer.alloc(0));
  }
  if (sub === '/api/run') {
    if (method !== 'POST') return asResult(405, { ok: false, error: 'method_not_allowed' });
    if (!service.available) return asResult(503, { ok: false, error: 'codex_unavailable', codex: service.info() });
    const parsed = parseRunBody(body ?? Buffer.alloc(0), headerValue('content-type'));
    if (parsed.error) return asResult(400, { ok: false, error: parsed.error });
    const result = service.run(parsed.prompt);
    if (result.ok) return asResult(202, { ok: true, jobId: result.jobId, state: result.state, offset: result.offset ?? 0 });
    if (result.busy) return asResult(409, { ok: false, error: 'busy', jobId: result.jobId, state: 'running' });
    return asResult(result.error === 'empty_prompt' || result.error === 'prompt_too_long' ? 400 : 500, { ok: false, error: result.error || 'run_failed' });
  }
  if (sub === '/api/stop') {
    if (method !== 'POST') return asResult(405, { ok: false, error: 'method_not_allowed' });
    return asResult(200, service.stop());
  }
  if (sub === '/api/status') {
    if (method !== 'GET' && method !== 'HEAD') return asResult(405, { ok: false, error: 'method_not_allowed' });
    return asResult(200, service.status(offsetParam(route.search)));
  }
  if (sub === '/api/stream') {
    return asResult(501, { ok: false, error: 'streaming_unsupported_via_hub', hint: 'use GET api/status?offset=N polling' });
  }
  return asResult(404, { ok: false, error: 'not_found' });
}
