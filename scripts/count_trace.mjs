import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const DURATION_SEC = Number(process.env.TRACE_SEC || 120);
const INTERVAL_SEC = 10;

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_trace_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9425;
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
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const l = await r.json();
        const page = l.find(t => t.type === 'page' && t.url.includes('5173')) || l.find(t => t.type === 'page');
        if (page) return page;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('CDP failed');
}

try {
  const tab = await waitCdp();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  let id = 1; const pending = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });

  await new Promise(r => ws.onopen = r);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 50) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  console.log(`=== COUNT TRACE (${DURATION_SEC}s @ ${INTERVAL_SEC}s) ===`);
  const startMs = Date.now();
  const rows = [];

  while ((Date.now() - startMs) / 1000 < DURATION_SEC) {
    const [wf, health, buses] = await Promise.all([
      fetch('http://localhost:3001/api/debug/waterfall').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:3001/health').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:3001/api/buses').then(r => r.json()).catch(() => ({ buses: [] }))
    ]);

    const fe = await send('Runtime.evaluate', {
      expression: `(() => {
        if (window.__busDebug) return window.__busDebug;
        const app = window.app;
        const rm = window._radarMap;
        const interp = rm?.interpolator;
        const tracks = interp?.busTracks;
        const now = performance.now();
        let afterAge = 0;
        const seen = new Set();
        if (tracks) {
          for (const t of tracks.values()) {
            const pk = String(t.plate || t.id).toUpperCase().trim();
            if (seen.has(pk)) continue;
            seen.add(pk);
            const age = (t.ageSec || 0) + Math.max(0, (now - (t.lastFixReceivedTime || now)) / 1000);
            if (age <= 120) afterAge++;
          }
        }
        const domAll = Number((document.getElementById('count-all')?.innerText || '0').replace(/,/g, ''));
        const domStatus = Number((document.getElementById('bus-count')?.innerText || '0').replace(/,/g, ''));
        const inViewDom = Number((document.getElementById('in-view-count')?.innerText || '0').replace(/,/g, ''));
        const drawn = rm?.declutterStats?.drawn || 0;
        const clustered = rm?.declutterStats?.clustered || 0;
        return {
          received: app?.currentBuses?.length || 0,
          tracksSize: tracks?.size || 0,
          afterDedupe: seen.size,
          afterAge,
          domAll,
          domStatus,
          inViewDom,
          drawn,
          clustered
        };
      })()`,
      returnByValue: true
    });
    const f = fe.result?.value || {};
    const tSec = Math.round((Date.now() - startMs) / 1000);
    const tc = health.tierCounts || {};
    const line = `t=${String(tSec).padStart(3)}s | store=${wf.rawStoreSize || 0} onDuty=${wf.onDuty || 0} health=${health.activeBuses || 0} api=${buses.buses?.length || 0} lt20=${health.busesFixLt20s || 0} | tiers(L=${tc.live ?? '?'} H=${tc.hot ?? '?'} D=${tc.demoted ?? '?'} C=${tc.cold ?? '?'}) | polls=${health.pollCount || 0} req/s=${health.requestsPerSec || 0} rpP50=${health.routePollP50Sec || 0}s rpP90=${health.routePollP90Sec || 0}s rpP99=${health.routePollP99Sec || 0}s | cpu=${health.cpuSecPerMin || 0} rss=${health.memory?.rssMB || 0} err=${health.errorCount || 0}`;
    console.log(line);
    rows.push({ tSec, store: wf.rawStoreSize, onDuty: wf.onDuty, health: health.activeBuses, api: buses.buses?.length, lt20: health.busesFixLt20s, ...tc, reqPerSec: health.requestsPerSec, cpu: health.cpuSecPerMin, rss: health.memory?.rssMB, err: health.errorCount });
    await new Promise(r => setTimeout(r, INTERVAL_SEC * 1000));
  }

  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
