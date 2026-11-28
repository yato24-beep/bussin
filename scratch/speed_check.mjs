import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'spdchk_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9491;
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

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.interpolator?.busTracks?.size > 200) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  // Sample over 60s (after 20s warmup) for 200+ moving buses
  await new Promise(r => setTimeout(r, 20000));
  const durationMs = Number(process.env.SPEED_MS || 60000);
  const res = await send('Runtime.evaluate', {
    expression: `new Promise(resolve => {
      const tracks = window._radarMap.interpolator.busTracks;
      const meta = window._radarMap.activeBusMetadata;
      const hav = (a,b,c,d) => Math.hypot((c-a)*110574, (d-b)*111320*0.974);
      const samples = new Map();
      const ratios = [];
      const offenders = [];
      let gt60 = 0, gt80 = 0, totalSamples = 0, near59Count = 0;
      const t0 = Date.now();

      const timer = setInterval(() => {
        const now = Date.now();
        for (const [bid, t] of tracks.entries()) {
          if (t.isStopped || t.isWaitingUpdate || t.respawnFadeAt || (t.fixBuffer?.length || 0) < 2) continue;
          const prev = samples.get(bid);
          if (prev) {
            const dt = (now - prev.t) / 1000;
            if (dt >= 0.8) {
              const distM = hav(prev.lat, prev.lng, t.lat, t.lng);
              const dispKmH = (distM / dt) * 3.6;
              const repKmH = Math.max(1, (meta?.get(bid)?.speed || (t.v * 3.6) || 0));
              // Also compute real fix-implied speed from last 2 fixes in fixBuffer
              const buf = t.fixBuffer;
              const f0 = buf[buf.length - 2], f1 = buf[buf.length - 1];
              const fDt = Math.max(1, (f1.ts - f0.ts) / 1000);
              const realKmH = Math.max(1, (hav(f0.lat, f0.lng, f1.lat, f1.lng) / fDt) * 3.6);
              if (dispKmH > 1) {
                totalSamples++;
                const ratio = dispKmH / realKmH;
                ratios.push(ratio);
                if (dispKmH >= 57 && dispKmH <= 61) near59Count++;
                if (dispKmH > 60) gt60++;
                if (dispKmH > 80) gt80++;
                if ((ratio > 1.3 || dispKmH > 60) && offenders.length < 25) {
                  offenders.push({ route: t.route, plate: t.plate, dispKmH: Math.round(dispKmH * 10)/10, realKmH: Math.round(realKmH * 10)/10, repKmH: Math.round(repKmH), ratio: Math.round(ratio * 100)/100 });
                }
              }
            }
          }
          samples.set(bid, { lat: t.lat, lng: t.lng, t: now });
          if (samples.size > 400 && !samples.has(bid)) continue;
        }
        if (now - t0 >= ${durationMs}) {
          clearInterval(timer);
          ratios.sort((a,b)=>a-b);
          const pct = p => ratios.length ? Math.round(ratios[Math.min(ratios.length-1, Math.floor(ratios.length*p))] * 100)/100 : null;
          resolve({
            distinctBusesSampled: samples.size,
            totalMovingSamples: totalSamples,
            ratioP50: pct(0.5),
            ratioP90: pct(0.9),
            gt60Count: gt60,
            gt80Count: gt80,
            near59Count,
            offenders: offenders.slice(0, 15)
          });
        }
      }, 1000);
    })`,
    awaitPromise: true,
    returnByValue: true
  });
  console.log('SPEED CHECK:', res.result.value);
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
