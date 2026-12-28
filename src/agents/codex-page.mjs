// Self-contained offline Codex page (inline CSS/JS, Chinese UI). Works both through the hub relay
// (`transport: 'hub'`, incremental polling because the relay is request/response) and on the direct
// listener (`transport: 'direct'`, SSE streaming). No external assets; output is inserted with
// textContent only.
export const CODEX_PAGE_TITLE = 'Codex · RustDevice Agent Bridge';

export function renderCodexPage({ transport = 'hub', version = '' } = {}) {
  const mode = transport === 'direct' ? 'direct' : 'hub';
  const safeVersion = String(version ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${CODEX_PAGE_TITLE}</title>
<style>
:root { color-scheme: dark; --bg:#111418; --panel:#181d23; --line:#2b323b; --text:#e7ebf0; --muted:#9aa5b1; --accent:#4f9cf9; --ok:#3fb950; --warn:#d29922; --bad:#f85149; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:14px/1.55 system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 16px 14px 28px; }
header { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; margin-bottom:10px; }
h1 { font-size:20px; margin:0; letter-spacing:.2px; }
.sub { margin:2px 0 0; color:var(--muted); font-size:12px; }
.badge { flex:0 0 auto; border:1px solid var(--line); border-radius:999px; padding:3px 10px; font-size:12px; color:var(--muted); white-space:nowrap; }
.badge.ok { color:var(--ok); border-color:#2c5a34; }
.badge.bad { color:var(--bad); border-color:#6b2a2a; }
.banner { border:1px solid var(--line); border-radius:8px; padding:8px 10px; margin:0 0 10px; font-size:13px; background:var(--panel); }
.banner.warn { border-color:#6b5320; color:#f0c674; }
.banner.error { border-color:#6b2a2a; color:#ff9a92; }
.panel { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:10px; margin-bottom:10px; }
label { display:block; font-size:12px; color:var(--muted); margin-bottom:5px; }
textarea { width:100%; resize:vertical; min-height:84px; background:#0d1014; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:8px 10px; font:14px/1.5 inherit; outline:none; }
textarea:focus { border-color:var(--accent); }
.row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:8px; }
button { border:1px solid var(--line); background:#20262e; color:var(--text); border-radius:8px; padding:7px 14px; font:inherit; cursor:pointer; }
button:hover:not(:disabled) { border-color:var(--accent); }
button:disabled { opacity:.45; cursor:not-allowed; }
button#run { background:#1d4f91; border-color:#2b6cc4; }
button#run:hover:not(:disabled) { background:#2360ad; }
button.ghost { background:transparent; color:var(--muted); }
.meta { color:var(--muted); font-size:12px; }
#meta { margin-left:auto; }
.outhead { display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; font-size:12px; color:var(--muted); }
pre.out { margin:0; background:#0b0e12; border:1px solid var(--line); border-radius:8px; padding:10px; min-height:160px; max-height:60vh; overflow:auto; white-space:pre-wrap; word-break:break-word; font:12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
@media (max-width:480px) { main { padding:12px 10px 22px; } h1 { font-size:18px; } button { padding:8px 12px; } }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Codex</h1>
      <p class="sub">RustDevice Agent Bridge · Codex 远程任务${safeVersion ? ` · v${safeVersion}` : ''}</p>
    </div>
    <div id="badge" class="badge">检测中…</div>
  </header>
  <section id="banner" class="banner" hidden></section>
  <section class="panel">
    <label for="prompt">任务内容（交给 <code>codex exec</code> 执行）</label>
    <textarea id="prompt" rows="4" placeholder="例如：只回复数字：1+1 等于几？"></textarea>
    <div class="row">
      <button id="run" type="button" disabled>运行</button>
      <button id="stop" type="button" class="secondary" disabled>停止</button>
      <button id="clear" type="button" class="ghost">清空输出</button>
      <span id="meta" class="meta">空闲</span>
    </div>
  </section>
  <section class="panel">
    <div class="outhead"><span>输出（stdout / stderr）</span><span id="bytes" class="meta">0 字节</span></div>
    <pre id="out" class="out" aria-live="polite"></pre>
  </section>
</main>
<script>
(function () {
  'use strict';
  var TRANSPORT = ${JSON.stringify(mode)};
  var outEl = document.getElementById('out');
  var promptEl = document.getElementById('prompt');
  var runBtn = document.getElementById('run');
  var stopBtn = document.getElementById('stop');
  var clearBtn = document.getElementById('clear');
  var metaEl = document.getElementById('meta');
  var bytesEl = document.getElementById('bytes');
  var badgeEl = document.getElementById('badge');
  var bannerEl = document.getElementById('banner');
  var offset = 0;
  var busy = false;
  var watching = false;
  var watchToken = 0;
  var codexInfo = null;
  var notice = '';

  function setMeta(text) { metaEl.textContent = text; }
  function setBytes() { bytesEl.textContent = offset + ' 字节'; }
  function append(text) {
    if (!text) return;
    outEl.textContent += text;
    outEl.scrollTop = outEl.scrollHeight;
  }
  function setBusy(running) {
    busy = !!running;
    runBtn.disabled = busy || !(codexInfo && codexInfo.available === true);
    stopBtn.disabled = !busy;
  }
  function updateBanner() {
    if (notice) {
      bannerEl.hidden = false;
      bannerEl.textContent = notice;
      bannerEl.className = 'banner error';
      return;
    }
    if (codexInfo && codexInfo.enabled !== false && codexInfo.available !== true) {
      bannerEl.hidden = false;
      bannerEl.textContent = 'Codex 当前不可用（未安装或无法执行：' + (codexInfo.bin || 'codex') + '）。' +
        '请确认已安装 Codex CLI 且已登录（codex login 或 CODEX_API_KEY）；工作目录：' + (codexInfo.cwd || '') + '。';
      bannerEl.className = 'banner warn';
      return;
    }
    bannerEl.hidden = true;
    bannerEl.textContent = '';
    bannerEl.className = 'banner';
  }
  function updateCodex(info) {
    if (!info) return;
    codexInfo = info;
    if (info.enabled === false) {
      badgeEl.textContent = '已禁用';
      badgeEl.className = 'badge bad';
    } else if (info.available === true) {
      badgeEl.textContent = '可用' + (info.version ? ' · ' + info.version : '');
      badgeEl.className = 'badge ok';
    } else {
      badgeEl.textContent = '不可用';
      badgeEl.className = 'badge bad';
    }
    updateBanner();
    runBtn.disabled = busy || info.available !== true;
  }
  function jobMeta(job) {
    if (!job) return '空闲';
    var labels = { running: '运行中', done: '完成', stopped: '已停止', timeout: '超时', error: '失败' };
    var parts = [labels[job.state] || job.state];
    if (job.exitCode !== null && job.exitCode !== undefined) parts.push('退出码 ' + job.exitCode);
    else if (job.running) parts.push('退出码 –');
    if (job.error) parts.push(job.error);
    if (job.truncated) parts.push('输出已截断');
    return parts.join(' · ');
  }
  function applyChunks(chunks) {
    if (!chunks || !chunks.length) return;
    for (var i = 0; i < chunks.length; i += 1) {
      var chunk = chunks[i];
      if (!chunk) continue;
      append(chunk.text || '');
      if (typeof chunk.offset === 'number' && chunk.offset > offset) offset = chunk.offset;
    }
    setBytes();
  }
  function request(path, options) {
    var init = { credentials: 'same-origin', cache: 'no-store' };
    if (options) { for (var key in options) if (Object.prototype.hasOwnProperty.call(options, key)) init[key] = options[key]; }
    return fetch(path, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) {}
        return { status: res.status, ok: res.ok, data: data, text: text };
      });
    });
  }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function applyStatus(data, chunks) {
    if (!data) return;
    if (data.codex) updateCodex(data.codex);
    if (data.job) {
      if (chunks) applyChunks(data.job.chunks || []);
      setMeta(jobMeta(data.job));
      setBusy(data.job.running === true);
    } else {
      setMeta('空闲');
      setBusy(false);
    }
  }
  function watch() {
    var token = ++watchToken;
    watching = true;
    if (TRANSPORT === 'direct') watchSse(token);
    else watchPoll(token);
  }
  function watchPoll(token) {
    function step() {
      if (token !== watchToken) return;
      request('api/status?offset=' + offset).then(function (res) {
        if (token !== watchToken) return;
        if (!res.ok || !res.data) throw new Error('HTTP ' + res.status);
        applyStatus(res.data, true);
        if (!res.data.job || !res.data.job.running) { watching = false; return; }
        return sleep(400).then(step);
      }).catch(function (err) {
        if (token !== watchToken) return;
        watching = false;
        notice = '获取运行状态失败：' + (err && err.message ? err.message : err);
        updateBanner();
        setMeta('状态获取失败');
      });
    }
    step();
  }
  function parseBlock(block) {
    var event = 'message';
    var data = '';
    block.split(/\\r?\\n/).forEach(function (line) {
      if (line.indexOf('event:') === 0) event = line.slice(6).trim();
      else if (line.indexOf('data:') === 0) data += line.slice(5).trim();
    });
    if (!data) return null;
    try { return { event: event, data: JSON.parse(data) }; } catch (e) { return null; }
  }
  function watchSse(token) {
    if (typeof AbortController === 'undefined' || typeof TextDecoder === 'undefined') { watchPoll(token); return; }
    var abort = new AbortController();
    var ended = false;
    fetch('api/stream?offset=' + offset, { credentials: 'same-origin', signal: abort.signal, headers: { accept: 'text/event-stream' } })
      .then(function (res) {
        var type = res.headers.get('content-type') || '';
        if (!res.ok || !res.body || type.indexOf('text/event-stream') < 0) { watchPoll(token); return; }
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';
        function pump() {
          return reader.read().then(function (step) {
            if (token !== watchToken) { ended = true; abort.abort(); return; }
            if (step.done) {
              ended = true;
              if (watching) { watching = false; refreshStatus(true); }
              return;
            }
            buffer += decoder.decode(step.value, { stream: true });
            var idx;
            while ((idx = buffer.indexOf('\\n\\n')) >= 0) {
              var block = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              var evt = parseBlock(block);
              if (!evt) continue;
              if (evt.event === 'chunk') {
                append(evt.data.text || '');
                if (typeof evt.data.offset === 'number' && evt.data.offset > offset) offset = evt.data.offset;
                setBytes();
              } else if (evt.event === 'done') {
                var job = evt.data || {};
                if (typeof job.offset === 'number' && job.offset > offset) offset = job.offset;
                setBytes();
                setMeta(jobMeta(job));
                setBusy(false);
                watching = false;
              }
            }
            return pump();
          });
        }
        return pump();
      })
      .catch(function (err) {
        if (token !== watchToken || ended) return;
        if (err && err.name === 'AbortError') return;
        watching = false;
        watchPoll(token);
      });
  }
  function refreshStatus(replay) {
    var path = 'api/status' + (replay ? '?offset=0' : '');
    return request(path).then(function (res) {
      if (!res.ok || !res.data) throw new Error('HTTP ' + res.status);
      if (replay) {
        outEl.textContent = '';
        offset = 0;
        setBytes();
      }
      applyStatus(res.data, replay);
      if (res.data.job && res.data.job.running && !watching) watch();
    }).catch(function (err) {
      notice = '无法获取状态：' + (err && err.message ? err.message : err);
      updateBanner();
    });
  }
  runBtn.addEventListener('click', function () {
    var prompt = promptEl.value;
    if (!prompt.trim()) { notice = '请输入任务内容'; updateBanner(); return; }
    notice = '';
    updateBanner();
    setMeta('提交中…');
    runBtn.disabled = true;
    request('api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: prompt }),
    }).then(function (res) {
      if (res.status === 202 && res.data && res.data.ok) {
        outEl.textContent = '';
        offset = 0;
        setBytes();
        setMeta('运行中…');
        setBusy(true);
        watch();
        return;
      }
      if (res.status === 409) {
        notice = '已有任务正在运行，请等待完成或先停止。';
        updateBanner();
        setBusy(true);
        refreshStatus(false);
        return;
      }
      if (res.status === 503) {
        notice = 'Codex 不可用：' + ((res.data && res.data.error) || 'codex_unavailable');
        updateBanner();
        setMeta('不可用');
        setBusy(false);
        return;
      }
      notice = '运行失败：' + ((res.data && (res.data.error || res.data.message)) || ('HTTP ' + res.status));
      updateBanner();
      setMeta('失败');
      setBusy(false);
    }).catch(function (err) {
      notice = '请求失败：' + (err && err.message ? err.message : err);
      updateBanner();
      setMeta('请求失败');
      setBusy(false);
    });
  });
  stopBtn.addEventListener('click', function () {
    stopBtn.disabled = true;
    request('api/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      .then(function (res) {
        if (!res.ok || !res.data || !res.data.ok) {
          notice = '停止失败：' + ((res.data && res.data.error) || ('HTTP ' + res.status));
          updateBanner();
        } else if (res.data.running !== true) {
          setMeta('已停止');
        }
      })
      .catch(function (err) {
        notice = '停止请求失败：' + (err && err.message ? err.message : err);
        updateBanner();
      });
  });
  clearBtn.addEventListener('click', function () {
    outEl.textContent = '';
  });
  setBytes();
  refreshStatus(true);
})();
</script>
</body>
</html>
`;
}
