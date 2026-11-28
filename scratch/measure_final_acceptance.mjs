import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_facc_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9450;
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 200) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  console.log('Warming up 90s for real fix buffers & per-bus intervals...');
  await new Promise(r => setTimeout(r, 90000));

  const freshness = await send('Runtime.evaluate', {
    expression: `(() => {
      const tracks = [...window._radarMap.interpolator.busTracks.values()];
      const gaps = [], lags = [];
      let lt20 = 0, totalLive = 0;
      const now = performance.now();
      for (const t of tracks) {
        const age = (t.ageSec || 0) + Math.max(0, (now - (t.lastFixReceivedTime || now)) / 1000);
        if (age <= 150) {
          totalLive++;
          if (age < 20) lt20++;
          if (Number.isFinite(t.renderLagSec)) lags.push(Math.round(t.renderLagSec));
        }
        const buf = t.fixBuffer || [];
        for (let i = 1; i < buf.length; i++) {
          const g = Math.round((buf[i].ts - buf[i - 1].ts) / 1000);
          if (g > 0 && g <= 300) gaps.push(g);
        }
      }
      gaps.sort((a, b) => a - b);
      lags.sort((a, b) => a - b);
      const pct = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : null;
      return {
        totalLive,
        pctFixLt20s: totalLive ? Math.round(lt20 * 1000 / totalLive) / 10 : 0,
        observedGaps: gaps.length,
        gapP50: pct(gaps, 0.5), gapP90: pct(gaps, 0.9), gapP99: pct(gaps, 0.99),
        lagP50: pct(lags, 0.5), lagP90: pct(lags, 0.9)
      };
    })()`,
    returnByValue: true
  });
  console.log('1. FRESHNESS & LAG:', freshness.result.value);

  for (const z of [12, 14, 16]) {
    await send('Runtime.evaluate', {
      expression: `window._radarMap.map.jumpTo({ center: [77.5946, 12.9716], zoom: ${z} }); window.app.syncUnifiedCounts(false);`
    });
    await new Promise(r => setTimeout(r, 800));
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
        let secEligible = 0, secMoved = 0, secStopped = 0, secWaiting = 0, secLt2 = 0, secOther = 0;
        let lastSecCheck = performance.now();
        const t0 = performance.now();
        let lastT = t0;
        const hav = (a,b,c,d) => Math.hypot((c-a)*110574, (d-b)*111320*0.974);

        function tick(now) {
          frameTimes.push(now - lastT);
          lastT = now;
          const b = rm.map.getBounds();
          const doSecSample = (now - lastSecCheck) >= 1000;
          if (doSecSample) lastSecCheck = now;

          for (const [bid, t] of interp.busTracks.entries()) {
            if (t.lng < b.getWest() || t.lng > b.getEast() || t.lat < b.getSouth() || t.lat > b.getNorth()) continue;
            const bufLen = t.fixBuffer?.length || 0;
            const pf = prevFrame.get(bid);
            if (pf) {
              const d = hav(pf.lat, pf.lng, t.lat, t.lng);
              if (d > 15 && !t.respawnFadeAt && pf.bufLen >= 2 && bufLen >= 2) jumpsContGt15++;
            }
            prevFrame.set(bid, { lat: t.lat, lng: t.lng, bufLen });

            if (doSecSample) {
              const age = (t.ageSec || 0) + Math.max(0, (now - (t.lastFixReceivedTime || now)) / 1000);
              if (age <= 120) {
                if (Number.isFinite(t.renderLagSec)) lags.push(t.renderLagSec);
                const ps = prevSec.get(bid);
                if (ps) {
                  secEligible++;
                  const dSec = hav(ps.lat, ps.lng, t.lat, t.lng);
                  if (dSec > 0.05) secMoved++;
                  else if (t.isStopped) secStopped++;
                  else if (t.isWaitingUpdate) secWaiting++;
                  else if (bufLen < 2) secLt2++;
                  else secOther++;
                }
                prevSec.set(bid, { lat: t.lat, lng: t.lng });
              }
            }
          }

          if (now - t0 < 60000) requestAnimationFrame(tick);
          else {
            const ft = frameTimes.slice(2).sort((a,b)=>a-b);
            const p95 = ft.length ? ft[Math.min(ft.length-1, Math.floor(ft.length*0.95))] : 0;
            lags.sort((a, b) => a - b);
            const pct = (arr, p) => arr.length ? Math.round(arr[Math.min(arr.length-1, Math.floor(arr.length*p))] * 10) / 10 : null;
            resolve({
              zoom: ${z},
              secEligibleFixesLe120: secEligible,
              movedEachSecPct: secEligible ? Math.round(secMoved * 1000 / secEligible) / 10 : 0,
              restBreakdown: {
                stopped: secStopped,
                waiting: secWaiting,
                lt2Fixes: secLt2,
                other: secOther,
                stoppedPct: secEligible ? Math.round(secStopped * 1000 / secEligible) / 10 : 0,
                waitingPct: secEligible ? Math.round(secWaiting * 1000 / secEligible) / 10 : 0,
                lt2Pct: secEligible ? Math.round(secLt2 * 1000 / secEligible) / 10 : 0
              },
              lagP50Sec: pct(lags, 0.5),
              lagP90Sec: pct(lags, 0.9),
              jumpsContGt15,
              jumpLogSample: (interp.jumpLog || []).slice(0, 10),
              frameP95Ms: Math.round(p95 * 10) / 10,
              drawn: rm.declutterStats?.drawn || 0,
              clustered: rm.declutterStats?.clustered || 0
            });
          }
        }
        requestAnimationFrame(tick);
      })`,
      awaitPromise: true,
      returnByValue: true
    });
    console.log(`ZOOM ${z} (60s):`, res.result.value);

    if (z === 14) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(ARTIFACT_DIR, 'final_acceptance_z14.png'), Buffer.from(shot.data, 'base64'));
    }
  }

  const health = await fetch('http://127.0.0.1:3001/health').then(r => r.json());
  console.log('BACKEND HEALTH:', {
    cpuSecPerMin: health?.cpuSecPerMin,
    rssMB: health?.memory?.rssMB,
    activeBuses: health?.activeBuses,
    storeSize: health?.storeSize,
    pollCount: health?.pollCount,
    errorCount: health?.errorCount
  });
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
