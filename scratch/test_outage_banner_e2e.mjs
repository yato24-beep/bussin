import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'outage_e2e_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9501;
const proc = spawn(chromeExe, [
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${tempDir}`,
  '--window-size=1440,900',
  '--no-first-run',
  '--no-default-browser-check',
  'http://localhost:5173/'
], { stdio: 'ignore' });

async function waitCdp() {
  for (let i = 0; i < 30; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/list`); if (r.ok) { const l = await r.json(); const p = l.find(t => t.type === 'page'); if (p) return p; } } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('CDP failed');
}

try {
  const tab = await waitCdp();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  let id = 1; const pending = new Map();
  const events = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    else if (m.method) events.push(m);
  };
  const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
  await new Promise(r => ws.onopen = r);
  await send('Page.enable');
  await send('Runtime.enable');

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.interpolator?.busTracks?.size > 100 && Number((document.getElementById('count-all')?.innerText||'0').replace(/,/g,'')) > 100) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 25000); })`,
    awaitPromise: true
  });

  // Grab a real payload to replay as simulated upstream_offline
  const realPayload = await fetch('http://127.0.0.1:3001/api/buses').then(r => r.json());
  const fakeOfflineBody = Buffer.from(JSON.stringify({
    ...realPayload,
    status: 'upstream_offline',
    stale: true,
    isCached: true,
    upstreamOffline: true,
    outageSinceTs: Date.now() - 420000, // 7 min ago
    cachedAgeSec: 420,
    counts: { ...realPayload.counts, stale: true }
  })).toString('base64');

  // Enable Fetch interception on /api/buses
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/buses*', requestStage: 'Request' }] });
  let interceptActive = true;
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Fetch.requestPaused') {
      if (interceptActive) {
        send('Fetch.fulfillRequest', {
          requestId: m.params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: fakeOfflineBody
        });
      } else {
        send('Fetch.continueRequest', { requestId: m.params.requestId });
      }
    }
  });

  await new Promise(r => setTimeout(r, 5000));
  const duringOutage = await send('Runtime.evaluate', {
    expression: `(() => ({
      bannerText: document.getElementById('upstream-outage-banner')?.textContent || '',
      bannerDisplay: document.getElementById('upstream-outage-banner')?.style?.display || 'none',
      statusLabel: document.getElementById('status-label')?.innerText || '',
      updateTimer: document.getElementById('update-timer')?.innerText || '',
      countAll: Number((document.getElementById('count-all')?.innerText || '0').replace(/,/g, '')),
      sampleOpacity: [...window._radarMap.interpolator.busTracks.values()][0]?.opacity
    }))()`,
    returnByValue: true
  });
  console.log('DURING SIMULATED OUTAGE:', duringOutage.result.value);
  const shot1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'outage_banner_simulated.png'), Buffer.from(shot1.data, 'base64'));

  // Disable interception -> automatic recovery without reload
  interceptActive = false;
  await send('Fetch.disable');
  await new Promise(r => setTimeout(r, 6000));

  const recovered = await send('Runtime.evaluate', {
    expression: `(() => ({
      bannerDisplay: document.getElementById('upstream-outage-banner')?.style?.display || 'none',
      statusLabel: document.getElementById('status-label')?.innerText || '',
      countAll: Number((document.getElementById('count-all')?.innerText || '0').replace(/,/g, '')),
      sampleOpacity: [...window._radarMap.interpolator.busTracks.values()][0]?.opacity
    }))()`,
    returnByValue: true
  });
  console.log('AFTER AUTOMATIC RECOVERY:', recovered.result.value);
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'outage_banner_recovered.png'), Buffer.from(shot2.data, 'base64'));

  const ok = (duringOutage.result.value.bannerDisplay === 'block') &&
    duringOutage.result.value.bannerText.includes('BMTC live data unavailable since') &&
    duringOutage.result.value.statusLabel.includes('stale') &&
    duringOutage.result.value.countAll > 100 &&
    recovered.result.value.bannerDisplay === 'none' &&
    recovered.result.value.countAll > 100;
  console.log('OUTAGE E2E PASSED:', ok);
  if (!ok) process.exitCode = 1;
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
