import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_uc_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9401;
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
  await new Promise(r => setTimeout(r, 1000));

  const areas = [
    { name: 'Majestic', center: [77.571, 12.977] },
    { name: 'SilkBoard', center: [77.623, 12.917] },
    { name: 'ORR', center: [77.676, 12.927] },
    { name: 'Indiranagar', center: [77.641, 12.978] },
    { name: 'Hebbal', center: [77.597, 13.035] }
  ];
  const zooms = [12, 13, 14];
  const filters = ['all', 'express'];

  for (const flt of filters) {
    await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="${flt}"]').click();` });
    await new Promise(r => setTimeout(r, 300));
    for (const area of areas) {
      for (const z of zooms) {
        await send('Runtime.evaluate', {
          expression: `(() => { window._radarMap.map.jumpTo({ center: [${area.center[0]}, ${area.center[1]}], zoom: ${z} }); window.app.syncUnifiedCounts(false); })()`
        });
        await new Promise(r => setTimeout(r, 200));
        const res = await send('Runtime.evaluate', {
          expression: `(() => {
            const rm = window._radarMap;
            const interp = rm.interpolator;
            interp.step(performance.now(), 0.016);
            const fc = rm.declutterGeoJson(interp.geoJson);
            const ds = rm.getDeclutterStats();
            const u = window.app.lastUnifiedCounts;
            return {
              counts: u.counts,
              filteredTotal: u.filteredLiveTotal,
              inView: u.inViewLiveCount,
              declutterTotal: ds.drawn + ds.clustered,
              drawn: ds.drawn,
              clustered: ds.clustered
            };
          })()`,
          returnByValue: true
        });
        const v = res.result.value;
        const sum = v.counts.standard + v.counts.ac + v.counts.express + v.counts.feeder;
        if (sum !== v.counts.all) throw new Error(`Sum mismatch: ${sum} !== ${v.counts.all}`);
        if (v.inView > v.filteredTotal) throw new Error(`inView (${v.inView}) > filteredTotal (${v.filteredTotal})`);
        console.log(`[Unified ${flt}] ${area.name} z${z}: all=${v.counts.all} (sum=${sum}), fltTotal=${v.filteredTotal}, inView=${v.inView}, drawn+clust=${v.declutterTotal} (${v.drawn}+${v.clustered})`);
      }
    }
  }

  console.log('All 30 unified-count assertions PASSED!');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
