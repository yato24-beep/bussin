import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_i3_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9420;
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 100) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 1500));

  // Sample moving buses (>5 km/h) over 30s (10 x 3s windows) comparing rendered heading vs screen displacement vector
  await send('Runtime.evaluate', {
    expression: `(() => {
      const rm = window._radarMap;
      const map = rm.map;
      const interp = rm.interpolator;
      const prev = new Map();
      const errors = [];
      const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

      window._arrowSamples = [];
      window._arrowTimer = setInterval(() => {
        const fc = rm.cachedDeclutteredGeoJson?.features || [];
        const bearing = map.getBearing();
        for (const f of fc) {
          const bid = f.properties.id;
          const t = interp.busTracks.get(bid);
          if (!t || (t.v * 3.6) <= 5) continue;
          const pt = map.project(f.geometry.coordinates);
          const renderedRot = ((Number(f.properties.heading || 0) - bearing) % 360 + 360) % 360;
          const p = prev.get(bid);
          if (p) {
            const dx = pt.x - p.x;
            const dy = pt.y - p.y; // screen y points down
            const distPx = Math.hypot(dx, dy);
            if (distPx >= 4) {
              // Screen bearing: 0=up(-y), 90=right(+x), 180=down(+y), 270=left(-x)
              const moveAngle = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360;
              const err = angDiff(renderedRot, moveAngle);
              window._arrowSamples.push({
                id: bid, route: t.route, speedKmh: Math.round(t.v * 3.6),
                renderedRot: Math.round(renderedRot), moveAngle: Math.round(moveAngle),
                err: Math.round(err), distPx: Math.round(distPx), isSnapped: t.isSnapped
              });
            }
          }
          prev.set(bid, { x: pt.x, y: pt.y });
        }
      }, 3000);
    })()`
  });

  await new Promise(r => setTimeout(r, 32000));
  const res = await send('Runtime.evaluate', {
    expression: `(() => {
      clearInterval(window._arrowTimer);
      const s = window._arrowSamples || [];
      const errs = s.map(x => x.err).sort((a, b) => a - b);
      const pct = (p) => errs.length ? errs[Math.min(errs.length - 1, Math.floor(errs.length * p))] : null;
      const worst = [...s].sort((a, b) => b.err - a.err).slice(0, 10);
      return { totalSamples: s.length, uniqueBuses: new Set(s.map(x => x.id)).size, medianErr: pct(0.5), p90Err: pct(0.9), worst };
    })()`,
    returnByValue: true
  });
  console.log('ISSUE 3 ARROW ERROR:', JSON.stringify(res.result.value, null, 2));

  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
