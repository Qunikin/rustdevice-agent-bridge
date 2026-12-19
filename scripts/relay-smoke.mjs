// End-to-end relay smoke test against a running hub and DSH bridge.
//   node scripts/relay-smoke.mjs http://127.0.0.1:21122 <hub-token> <dsh-device-id>
// It checks device presence, the relayed page, one static asset and the /api/remote.mux
// WebSocket handshake. For full UI rendering verification use headless Chrome (see README).
const hub = (process.argv[2] ?? 'http://127.0.0.1:21122').replace(/\/+$/, '');
const token = process.argv[3] ?? '';
const deviceId = process.argv[4] ?? 'dsh-host';
const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : '';

function fail(message) {
  console.error(`relay smoke failed: ${message}`);
  process.exit(1);
}

const health = await (await fetch(`${hub}/health`)).json();
if (!health.ok) fail('hub health is not ok');

const dsh = await (await fetch(`${hub}/api/dsh`, { headers: authHeaders })).json();
if (!dsh.devices?.some((device) => device.deviceId === deviceId)) {
  fail(`device ${deviceId} is not registered as a DSH bridge`);
}

// The first request exchanges the hub token for the relay cookie. Model the browser and keep
// that cookie (HttpOnly) for the following asset and WebSocket requests.
const pageUrl = `${hub}/dsh/${encodeURIComponent(deviceId)}/${tokenQuery}`;
let pageResponse = await fetch(pageUrl, { redirect: 'manual' });
const setCookie = pageResponse.headers.getSetCookie?.()[0] ?? '';
const relayCookie = setCookie.split(';')[0];
if (token && !relayCookie.startsWith('rustdevice_dsh=')) {
  fail('hub did not issue a DSH relay cookie');
}
if (pageResponse.status === 303) {
  // The hub exchanges the token for the relay cookie and redirects to the clean device path.
  const location = pageResponse.headers.get('location');
  if (!location || location.includes('token=')) {
    fail(`relay token exchange returned an unexpected location: ${location}`);
  }
  pageResponse = await fetch(new URL(location, `${hub}/`).href, {
    headers: relayCookie ? { cookie: relayCookie } : {},
    redirect: 'manual',
  });
}
if (pageResponse.status !== 200) {
  fail(`relay page returned HTTP ${pageResponse.status}`);
}
const html = await pageResponse.text();
if (!html.includes('DeepSeek Harness') || !html.includes('<base href="./">')) {
  fail('relayed page does not look like the DSH web app');
}

const assetMatch = html.match(/src="\.\/(assets\/[^"]+\.js)"/);
if (!assetMatch) fail('could not find a DSH static asset in the page');
const assetResponse = await fetch(`${hub}/dsh/${encodeURIComponent(deviceId)}/${assetMatch[1]}`, {
  headers: relayCookie ? { cookie: relayCookie } : {},
});
if (assetResponse.status !== 200 || (await assetResponse.arrayBuffer()).byteLength < 1000) {
  fail(`relayed asset failed (HTTP ${assetResponse.status})`);
}

const wsUrl = `${hub.replace(/^http/, 'ws')}/dsh/${encodeURIComponent(deviceId)}/api/remote.mux${tokenQuery}`;
const ws = new WebSocket(wsUrl);
const wsOpened = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 5000);
  ws.addEventListener('open', () => { clearTimeout(timer); resolve(true); }, { once: true });
  ws.addEventListener('error', () => { clearTimeout(timer); resolve(false); }, { once: true });
  ws.addEventListener('close', () => { clearTimeout(timer); resolve(false); }, { once: true });
});
if (!wsOpened) fail('DSH WebSocket relay did not open');
ws.close();

console.log(`relay smoke ok: ${deviceId} page+asset+websocket through ${hub}`);
process.exit(0);
