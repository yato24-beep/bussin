import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'jlag_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9481;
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

async function sample(send, center, zoom, durationMs) {
  await send('Runtime.evaluate', {
    expression: `window._radarMap.map.jumpTo({ center: [${center[0]}, ${center[1]}], zoom: ${zoom} }); window.app.syncUnifiedCounts(false);`
  });
  await new Promise(r => setTimeout(r, 800));
  const res = await send('Runtime.evaluate', {
    expression: `new Promise(resolve => {
      const rm = window._radarMap;
      const interp = rm.interpolator;
      interp.jumpLog = [];
      const prevFrame = new Map();
      const prevSec = new Map();
      const lags = [];
      const externalJumps = [];
      let nonStoppedLe120 = 0, nonStoppedMoved = 0;
      let lastSec = performance.now();
      const t0 = performance.now();
      const hav = (a,b,c,d) => Math.hypot((c-a)*110574, (d-b)*111320*0.974);

      function tick(now) {
        const b = rm.map.getBounds();
        const doSec = (now - lastSec) >= 1000;
        if (doSec) lastSec = now;

        for (const [bid, t] of interp.busTracks.entries()) {
          if (t.lng < b.getWest() || t.lng > b.getEast() || t.lat < b.getSouth() || t.lat > b.getNorth()) continue;
          const bufLen = t.fixBuffer?.length || 0;
          const pf = prevFrame.get(bid);
          if (pf && !t.isRespawnFrame && pf.bufLen >= 2 && bufLen >= 2) {
            const d = hav(pf.lat, pf.lng, t.lat, t.lng);
            if (d > 15 && externalJumps.length < 15) {
              externalJumps.push({ route: t.route, plate: t.plate, d: Math.round(d * 10) / 10, stopped: t.isStopped, waiting: t.isWaitingUpdate, respawnFade: !!t.respawnFadeAt });
            }
          }
          prevFrame.set(bid, { lat: t.lat, lng: t.lng, bufLen });

          if (doSec) {
            const age = (t.ageSec || 0) + Math.max(0, (now - (t.lastFixReceivedTime || now)) / 1000);
            if (age <= 120) {
              if (Number.isFinite(t.renderLagSec)) lags.push(t.renderLagSec);
              const ps = prevSec.get(bid);
              if (ps && !t.isStopped) {
                nonStoppedLe120++;
                if (hav(ps.lat, ps.lng, t.lat, t.lng) > 0.05) nonStoppedMoved++;
              }
              prevSec.set(bid, { lat: t.lat, lng: t.lng });
            }
          }
        }
        if (now - t0 < ${durationMs}) requestAnimationFrame(tick);
        else {
          lags.sort((a,b)=>a-b);
          const pct = (arr, p) => arr.length ? Math.round(arr[Math.min(arr.length-1, Math.floor(arr.length*p))] * 10) / 10 : null;
          resolve({
            nonStoppedMovedPct: nonStoppedLe120 ? Math.round(nonStoppedMoved * 1000 / nonStoppedLe120) / 10 : 0,
            lagP50Sec: pct(lags, 0.5),
            lagP90Sec: pct(lags, 0.9),
            externalJumpsCount: externalJumps.length,
            externalJumpsSample: externalJumps.slice(0, 5),
            internalJumpLog: (interp.jumpLog || []).slice(0, 5)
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

  // 1. Jumps check at Majestic z12-z16, ORR z12, Silk Board z12
  for (const [name, center, z] of [
    ['Majestic', [77.5713, 12.9767], 12],
    ['Majestic', [77.5713, 12.9767], 14],
    ['Majestic', [77.5713, 12.9767], 16],
    ['ORR_Agara', [77.6412, 12.9226], 12],
    ['Silk_Board', [77.6229, 12.9177], 12]
  ]) {
    const r = await sample(send, center, z, 20000);
    console.log(`JUMP CHECK ${name} z${z}:`, r);
  }

  // 2. Lag clamp 15/30/60/90s x 3 repeats at ORR z14 (20s per repeat)
  for (const clampSec of [15, 30, 60, 90]) {
    await send('Runtime.evaluate', { expression: `window._radarMap.interpolator.setGlideMaxSec(${clampSec});` });
    const reps = [];
    for (let rep = 1; rep <= 3; rep++) {
      const r = await sample(send, [77.6412, 12.9226], 14, 20000);
      reps.push(r);
    }
    const movs = reps.map(x => x.nonStoppedMovedPct).filter(Number.isFinite);
    const lags = reps.map(x => x.lagP50Sec).filter(Number.isFinite);
    const mean = arr => Math.round((arr.reduce((a,b)=>a+b,0) / arr.length) * 10) / 10;
    const spread = arr => Math.round((Math.max(...arr) - Math.min(...arr)) * 10) / 10;
    console.log(`CLAMP ${clampSec}s (3 reps):`, {
      movedMean: mean(movs), movedSpread: spread(movs),
      lagP50Mean: mean(lags), lagP50Spread: spread(lags),
      reps
    });
  }
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
