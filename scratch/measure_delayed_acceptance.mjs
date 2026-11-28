import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_acc_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9448;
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
  // Wait 25s so buses accumulate >=2 real fixes in fixBuffer for delayed interpolation (D=16s)
  console.log('Warming up 25s to build 2+ real fixes in fixBuffer...');
  await new Promise(r => setTimeout(r, 25000));

  for (const z of [12, 14, 16]) {
    await send('Runtime.evaluate', {
      expression: `window._radarMap.map.jumpTo({ center: [77.5946, 12.9716], zoom: ${z} })`
    });
    await new Promise(r => setTimeout(r, 800));

    // Sample 10s per zoom at rAF/100ms
    const res = await send('Runtime.evaluate', {
      expression: `new Promise(resolve => {
        const rm = window._radarMap;
        const interp = rm.interpolator;
        const prev = new Map();
        const frameTimes = [];
        let interpChecks = 0, interpMoved = 0, jumpsGt15 = 0, stoppedChecks = 0, stoppedMoved = 0;
        let inViewMax = 0;
        const t0 = performance.now();
        let lastT = t0;
        const hav = (a,b,c,d) => Math.hypot((c-a)*110574, (d-b)*111320*0.974);
        function tick(now) {
          frameTimes.push(now - lastT);
          lastT = now;
          const b = rm.map.getBounds();
          let inView = 0;
          for (const [bid, t] of interp.busTracks.entries()) {
            if (t.lng < b.getWest() || t.lng > b.getEast() || t.lat < b.getSouth() || t.lat > b.getNorth()) continue;
            inView++;
            const p = prev.get(bid);
            const hasPair = (t.fixBuffer?.length >= 2) && !t.isWaitingUpdate && !t.isStopped && !t.isParked && (t.v * 3.6 > 2);
            if (p) {
              const d = hav(p.lat, p.lng, t.lat, t.lng);
              if (d > 15 && d < 500 && !t.respawnFadeAt) jumpsGt15++;
              if (hasPair) {
                interpChecks++;
                if (d > 0.001) interpMoved++;
              }
              if (t.isStopped) {
                stoppedChecks++;
                if (d > 0.1) stoppedMoved++;
              }
            }
            prev.set(bid, { lat: t.lat, lng: t.lng });
          }
          if (inView > inViewMax) inViewMax = inView;
          if (now - t0 < 10000) requestAnimationFrame(tick);
          else {
            const ft = frameTimes.slice(2).sort((a,b)=>a-b);
            const p95 = ft.length ? ft[Math.min(ft.length-1, Math.floor(ft.length*0.95))] : 0;
            resolve({
              zoom: ${z},
              inViewMax,
              interpChecks,
              interpMoved,
              movedPct: interpChecks ? Math.round(interpMoved * 1000 / interpChecks) / 10 : 0,
              jumpsGt15,
              stoppedChecks,
              stoppedMoved,
              frameP95Ms: Number(p95.toFixed(1)),
              renderDelaySec: 16.0
            });
          }
        }
        requestAnimationFrame(tick);
      })`,
      awaitPromise: true,
      returnByValue: true
    });
    console.log('ACCEPTANCE:', res.result.value);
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
