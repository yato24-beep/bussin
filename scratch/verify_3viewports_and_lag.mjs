import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'vp3_lag_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9462;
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

async function sampleViewport(send, center, zoom, durationMs) {
  await send('Runtime.evaluate', {
    expression: `window._radarMap.map.jumpTo({ center: [${center[0]}, ${center[1]}], zoom: ${zoom} }); window.app.syncUnifiedCounts(false);`
  });
  await new Promise(r => setTimeout(r, 700));
  const res = await send('Runtime.evaluate', {
    expression: `new Promise(resolve => {
      const rm = window._radarMap;
      const interp = rm.interpolator;
      interp.jumpLog = [];
      const prevFrame = new Map();
      const prevSec = new Map();
      const frameTimes = [];
      const lags = [];
      let jumpsContGt15 = 0;
      let nonStoppedLe120 = 0, nonStoppedMoved = 0;
      let allLe120 = 0, stopped = 0, waiting = 0, lt2 = 0;
      let lastSec = performance.now();
      const t0 = performance.now();
      let lastT = t0;
      const hav = (a,b,c,d) => Math.hypot((c-a)*110574, (d-b)*111320*0.974);

      function tick(now) {
        frameTimes.push(now - lastT);
        lastT = now;
        const b = rm.map.getBounds();
        const doSec = (now - lastSec) >= 1000;
        if (doSec) lastSec = now;

        for (const [bid, t] of interp.busTracks.entries()) {
          if (t.lng < b.getWest() || t.lng > b.getEast() || t.lat < b.getSouth() || t.lat > b.getNorth()) continue;
          const bufLen = t.fixBuffer?.length || 0;
          const pf = prevFrame.get(bid);
          if (pf && !t.isRespawnFrame && pf.bufLen >= 2 && bufLen >= 2) {
            const d = hav(pf.lat, pf.lng, t.lat, t.lng);
            if (d > 15) jumpsContGt15++;
          }
          prevFrame.set(bid, { lat: t.lat, lng: t.lng, bufLen });

          if (doSec) {
            const age = (t.ageSec || 0) + Math.max(0, (now - (t.lastFixReceivedTime || now)) / 1000);
            if (age <= 120) {
              if (Number.isFinite(t.renderLagSec)) lags.push(t.renderLagSec);
              const ps = prevSec.get(bid);
              if (ps) {
                allLe120++;
                const dSec = hav(ps.lat, ps.lng, t.lat, t.lng);
                if (t.isStopped) stopped++;
                else {
                  nonStoppedLe120++;
                  if (dSec > 0.05) nonStoppedMoved++;
                  else if (t.isWaitingUpdate) waiting++;
                  else if (bufLen < 2) lt2++;
                }
              }
              prevSec.set(bid, { lat: t.lat, lng: t.lng });
            }
          }
        }

        if (now - t0 < ${durationMs}) requestAnimationFrame(tick);
        else {
          const ft = frameTimes.slice(2).sort((a,b)=>a-b);
          const p95 = ft.length ? ft[Math.min(ft.length-1, Math.floor(ft.length*0.95))] : 0;
          lags.sort((a,b)=>a-b);
          const pct = (arr, p) => arr.length ? Math.round(arr[Math.min(arr.length-1, Math.floor(arr.length*p))] * 10) / 10 : null;
          resolve({
            zoom: ${zoom},
            allLe120,
            nonStoppedLe120,
            nonStoppedMovedPct: nonStoppedLe120 ? Math.round(nonStoppedMoved * 1000 / nonStoppedLe120) / 10 : 0,
            stoppedSharePct: allLe120 ? Math.round(stopped * 1000 / allLe120) / 10 : 0,
            waitingSharePct: allLe120 ? Math.round(waiting * 1000 / allLe120) / 10 : 0,
            lt2SharePct: allLe120 ? Math.round(lt2 * 1000 / allLe120) / 10 : 0,
            lagP50Sec: pct(lags, 0.5),
            lagP90Sec: pct(lags, 0.9),
            jumpsContGt15,
            frameP95Ms: Math.round(p95 * 10) / 10,
            drawn: rm.declutterStats?.drawn || 0
          });
        }
      }
      requestAnimationFrame(tick);
    })`,
    awaitPromise: true,
    returnByValue: true
  });
  return res?.result?.value || { error: 'no_result' };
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 200) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  console.log('Warming up 60s...');
  await new Promise(r => setTimeout(r, 60000));

  // 1. Lag trade-off table for GLIDE_MAX_SEC = 15, 30, 60, 90 at ORR Agara z14 (20s each)
  console.log('--- LAG TRADE-OFF (ORR Agara z14, 20s each) ---');
  for (const clampSec of [15, 30, 60, 90]) {
    await send('Runtime.evaluate', {
      expression: `window._radarMap.interpolator.setGlideMaxSec(${clampSec});`
    });
    const r = await sampleViewport(send, [77.6412, 12.9226], 14, 20000);
    console.log(`CLAMP_${clampSec}s:`, r);
  }
  // Reset to 60s (or keep 90s for 3-viewport sweep)
  await send('Runtime.evaluate', { expression: `window._radarMap.interpolator.setGlideMaxSec(60);` });

  // 2. Three viewports x three zooms (20s each)
  const viewports = [
    { name: 'Majestic', center: [77.5713, 12.9767] },
    { name: 'ORR_Agara', center: [77.6412, 12.9226] },
    { name: 'Silk_Board', center: [77.6229, 12.9177] }
  ];
  for (const vp of viewports) {
    console.log(`--- VIEWPORT: ${vp.name} ---`);
    for (const z of [12, 14, 16]) {
      const r = await sampleViewport(send, vp.center, z, 20000);
      console.log(`${vp.name} z${z}:`, r);
    }
  }

  const health = await fetch('http://127.0.0.1:3001/health').then(r => r.json());
  console.log('POLLING & CPU HEALTH:', {
    liveRoutesCount: health.liveRoutesCount,
    routePollP50Sec: health.routePollP50Sec,
    routePollP90Sec: health.routePollP90Sec,
    routePollP99Sec: health.routePollP99Sec,
    requestsPerSec: health.requestsPerSec,
    httpStatusCounts: health.httpStatusCounts,
    cpuSecPerMin: health.cpuSecPerMin,
    rssMB: health.memory?.rssMB,
    activeBuses: health.activeBuses,
    errorCount: health.errorCount
  });
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
