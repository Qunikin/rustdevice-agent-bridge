// Session HTTP API for headless CLI agents (Codex today), served by the bridge under
// `/dsh/<device>/<agent>/api/...` on both transports:
// - handleCodexDirect: the direct listener (Node req/res), sets the direct cookie on responses.
// - handleCodexRelay: the hub relay (buffered single request/response, 30s hub timeout). Every
//   call is short; while a turn runs the client polls `GET api/sessions/<id>?since=<rev>` for
//   incremental output, so no streaming request is needed over the relay.
//
// Routes (agent = profile id, e.g. `codex`):
//   GET    /api/status                     agent availability/version
//   GET    /api/sessions                   session summaries + agent info
//   POST   /api/sessions                   create session {title?}
//   GET    /api/sessions/<id>[?since=rev]  full session snapshot, or {unchanged:true}
//   POST   /api/sessions/<id>/messages     send {text} (202; 409 busy; 503 unavailable)
//   POST   /api/sessions/<id>/stop         interrupt the running turn
//   POST   /api/sessions/<id>/rename       {title}
//   DELETE /api/sessions/<id>              delete the session
// The old Codex HTML page and one-shot run/stream endpoints are removed: the app renders the
// generic agent panel itself.
import { SESSION_ID_RE } from './session-service.mjs';

export const MAX_BODY_BYTES = 256 * 1024;
export const DEFAULT_AGENT = 'codex';
const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';
const SESSION_PATH_RE = /^\/api\/sessions\/([^/]+)(?:\/(messages|stop|rename))?$/;

function jsonResult(status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  return {
    status,
    headers: [['content-type', JSON_TYPE], ['cache-control', 'no-store'], ['content-length', String(body.length)]],
    body,
  };
}

function base64Response(status, headers, body) {
  return {
    status,
    headers,
    body: (Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''))).toString('base64'),
  };
}

function statusForError(error) {
  switch (error) {
    case 'not_found':
    case 'agent_disabled':
    case 'agent_unknown':
      return 404;
    case 'empty_message':
    case 'message_too_long':
    case 'invalid_title':
    case 'invalid_body':
    case 'invalid_json':
      return 400;
    case 'busy':
    case 'too_many_sessions':
      return 409;
    case 'agent_unavailable':
      return 503;
    default:
      return 500;
  }
}

function failResult(result) {
  const body = { ok: false, error: result.error || 'failed' };
  if (result.session) body.session = result.session;
  if (result.agent) body.agent = result.agent;
  return jsonResult(statusForError(result.error), body);
}

function queryParam(search, name) {
  try {
    const value = new URLSearchParams(search || '').get(name);
    return value === null || value === '' ? undefined : value;
  } catch (_) {
    return undefined;
  }
}

export function parseJsonBody(buffer, contentType) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer ?? '');
  if (!text.trim()) return { value: {} };
  if (!String(contentType || '').toLowerCase().includes('application/json') && !text.trim().startsWith('{')) {
    return { error: 'invalid_body' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return { error: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'invalid_body' };
  return { value: parsed };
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

function serviceHasAgent(service, agentId) {
  return Boolean(service && typeof service.hasAgent === 'function' && service.hasAgent(agentId));
}

function parseMessageText(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.prompt === 'string') return value.prompt;
  return null;
}

// Transport-neutral request handler: returns `{status, headers, body: Buffer}`.
export async function handleAgentRequest(service, ctx = {}) {
  const method = String(ctx.method || 'GET').toUpperCase();
  const agentId = typeof ctx.agentId === 'string' && ctx.agentId ? ctx.agentId : DEFAULT_AGENT;
  const sub = typeof ctx.sub === 'string' && ctx.sub ? ctx.sub : '/';
  const search = typeof ctx.search === 'string' ? ctx.search : '';
  const body = ctx.body;

  if (!serviceHasAgent(service, agentId)) {
    return jsonResult(404, { ok: false, error: 'agent_disabled' });
  }
  if (sub === '/' || sub === '') {
    // The Codex web page was removed; the controller renders the generic agent panel instead.
    return method === 'GET' || method === 'HEAD'
      ? jsonResult(404, { ok: false, error: 'not_found' })
      : jsonResult(405, { ok: false, error: 'method_not_allowed' });
  }
  if (sub === '/api/status') {
    if (method !== 'GET' && method !== 'HEAD') return jsonResult(405, { ok: false, error: 'method_not_allowed' });
    const agent = service.agentInfo(agentId);
    if (!agent) return jsonResult(404, { ok: false, error: 'agent_disabled' });
    return jsonResult(200, { ok: true, agent });
  }
  if (sub === '/api/sessions') {
    if (method === 'GET' || method === 'HEAD') {
      const result = service.listSessions(agentId);
      return result.ok ? jsonResult(200, result) : failResult(result);
    }
    if (method === 'POST') {
      const parsed = parseJsonBody(body, ctx.contentType);
      if (parsed.error) return jsonResult(400, { ok: false, error: parsed.error });
      const result = service.createSession(agentId, { title: parsed.value.title });
      return result.ok ? jsonResult(201, result) : failResult(result);
    }
    return jsonResult(405, { ok: false, error: 'method_not_allowed' });
  }
  const match = SESSION_PATH_RE.exec(sub);
  if (!match) return jsonResult(404, { ok: false, error: 'not_found' });
  let sessionId = '';
  try {
    sessionId = decodeURIComponent(match[1]);
  } catch (_) {
    return jsonResult(404, { ok: false, error: 'not_found' });
  }
  if (!SESSION_ID_RE.test(sessionId)) return jsonResult(404, { ok: false, error: 'not_found' });
  const action = match[2] || '';
  if (!action) {
    if (method === 'GET' || method === 'HEAD') {
      const since = queryParam(search, 'since');
      const result = service.getSession(agentId, sessionId, { since });
      return result.ok ? jsonResult(200, result) : failResult(result);
    }
    if (method === 'DELETE') {
      const result = service.deleteSession(agentId, sessionId);
      return result.ok ? jsonResult(200, result) : failResult(result);
    }
    return jsonResult(405, { ok: false, error: 'method_not_allowed' });
  }
  if (action === 'messages') {
    if (method !== 'POST') return jsonResult(405, { ok: false, error: 'method_not_allowed' });
    const parsed = parseJsonBody(body, ctx.contentType);
    if (parsed.error) return jsonResult(400, { ok: false, error: parsed.error });
    const text = parseMessageText(parsed.value);
    if (text === null) return jsonResult(400, { ok: false, error: 'empty_message' });
    const result = service.sendMessage(agentId, sessionId, text);
    return result.ok ? jsonResult(202, result) : failResult(result);
  }
  if (action === 'stop') {
    if (method !== 'POST') return jsonResult(405, { ok: false, error: 'method_not_allowed' });
    const result = await service.stopSession(agentId, sessionId);
    return result.ok ? jsonResult(200, result) : failResult(result);
  }
  if (action === 'rename') {
    if (method !== 'POST') return jsonResult(405, { ok: false, error: 'method_not_allowed' });
    const parsed = parseJsonBody(body, ctx.contentType);
    if (parsed.error) return jsonResult(400, { ok: false, error: parsed.error });
    const result = service.renameSession(agentId, sessionId, parsed.value.title);
    return result.ok ? jsonResult(200, result) : failResult(result);
  }
  return jsonResult(404, { ok: false, error: 'not_found' });
}

// ---- direct listener adapter ----

function redirectResult(location, extraHeaders = []) {
  return {
    status: 302,
    headers: [['location', location], ['cache-control', 'no-store'], ['referrer-policy', 'no-referrer'], ['content-length', '0'], ...extraHeaders],
    body: Buffer.alloc(0),
  };
}

export async function handleCodexDirect(service, ctx) {
  const { req, res, method, route, basePath, search, setCookie } = ctx;
  const extra = setCookie ? [['set-cookie', setCookie]] : [];
  const agentId = (typeof ctx.agentId === 'string' && ctx.agentId) ||
    (typeof route?.agentId === 'string' && route.agentId) || DEFAULT_AGENT;
  const sendResult = (result) => {
    if (res.headersSent) {
      try {
        res.end();
      } catch (_) {}
      return;
    }
    try {
      res.writeHead(result.status, [...result.headers, ...extra]);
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
  if (!serviceHasAgent(service, agentId)) {
    sendResult(jsonResult(404, { ok: false, error: 'agent_disabled' }));
    return;
  }
  if (route?.bare) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendResult(jsonResult(405, { ok: false, error: 'method_not_allowed' }));
      return;
    }
    sendResult(redirectResult(`${basePath}/${agentId}/${route.search || search || ''}`, extra));
    return;
  }
  const sub = route?.sub || '/';
  if (sub === '/favicon.ico') {
    if (!res.headersSent) {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
    }
    return;
  }
  let body = Buffer.alloc(0);
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    try {
      body = await readBodyLimited(req, MAX_BODY_BYTES);
    } catch (error) {
      sendResult(jsonResult(error?.code === 'E_TOO_LARGE' ? 413 : 400, {
        ok: false,
        error: error?.code === 'E_TOO_LARGE' ? 'body_too_large' : 'bad_body',
      }));
      return;
    }
  } else if (method === 'DELETE') {
    try {
      await readBodyLimited(req, 16 * 1024);
    } catch (_) {}
  }
  let result;
  try {
    result = await handleAgentRequest(service, {
      method,
      agentId,
      sub,
      search: route?.search || '',
      body,
      contentType: req.headers?.['content-type'] || '',
    });
  } catch (_) {
    result = jsonResult(500, { ok: false, error: 'internal_error' });
  }
  sendResult(result);
}

// ---- hub relay adapter (buffered; every call is short) ----

export async function handleCodexRelay(service, ctx) {
  const { method, route, basePath, body, headers = [] } = ctx;
  const agentId = (typeof ctx.agentId === 'string' && ctx.agentId) ||
    (typeof route?.agentId === 'string' && route.agentId) || DEFAULT_AGENT;
  const headerValue = (name) => {
    const lower = name.toLowerCase();
    for (const [key, value] of headers) {
      if (String(key).toLowerCase() === lower) return value;
    }
    return '';
  };
  const asResult = (result) => base64Response(result.status, result.headers, result.body);
  if (route?.bare) {
    if (method !== 'GET' && method !== 'HEAD') {
      return asResult(jsonResult(405, { ok: false, error: 'method_not_allowed' }));
    }
    const target = `${basePath}/${agentId}/${route.search || ''}`;
    return base64Response(302, [
      ['location', target],
      ['cache-control', 'no-store'],
      ['referrer-policy', 'no-referrer'],
      ['content-length', '0'],
    ], Buffer.alloc(0));
  }
  let result;
  try {
    result = await handleAgentRequest(service, {
      method,
      agentId,
      sub: route?.sub || '/',
      search: route?.search || '',
      body: Buffer.isBuffer(body) ? body : Buffer.from(body ?? ''),
      contentType: headerValue('content-type'),
    });
  } catch (_) {
    result = jsonResult(500, { ok: false, error: 'internal_error' });
  }
  return asResult(result);
}
