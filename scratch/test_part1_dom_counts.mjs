import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_p1b_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9411;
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
  await new Promise(r => setTimeout(r, 1200));

  const areas = [
    { name: 'Majestic', center: [77.571, 12.977] },
    { name: 'SilkBoard', center: [77.623, 12.917] },
    { name: 'ORR', center: [77.676, 12.927] },
    { name: 'Indiranagar', center: [77.641, 12.978] },
    { name: 'Hebbal', center: [77.597, 13.035] }
  ];
  const zooms = [12, 13, 14];

  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="express"]').click();` });
  await new Promise(r => setTimeout(r, 1200));

  for (const area of areas) {
    for (const z of zooms) {
      await send('Runtime.evaluate', {
        expression: `window._radarMap.map.jumpTo({ center: [${area.center[0]}, ${area.center[1]}], zoom: ${z} }); window.app.syncUnifiedCounts(false);`
      });
      // Wait >1s so updateStatusDisplay() 1s interval also runs
      await new Promise(r => setTimeout(r, 1150));
      const dom = await send('Runtime.evaluate', {
        expression: `(() => {
          const busCount = Number((document.getElementById('bus-count')?.innerText || '0').replace(/,/g, ''));
          const inViewDom = Number((document.getElementById('in-view-count')?.innerText || '0').replace(/,/g, ''));
          const chipExpress = Number((document.getElementById('count-express')?.innerText || '0').replace(/,/g, ''));
          const fc = window._radarMap.cachedDeclutteredGeoJson?.features || [];
          let drawnPlusCluster = 0;
          for (const f of fc) drawnPlusCluster += (f.properties.clusterCount || 1);
          const b = window._radarMap.map.getBounds();
          let strictLiveInFeatures = 0;
          for (const f of (window._radarMap.interpolator.geoJson?.features || [])) {
            const [lng, lat] = f.geometry.coordinates;
            if (lng >= b.getWest() && lng <= b.getEast() && lat >= b.getSouth() && lat <= b.getNorth()) {
              // Live only (opacity > 0.6 or not muted)
              const t = window._radarMap.interpolator.busTracks.get(f.properties.id);
              const age = t ? (t.ageSec + (performance.now() - t.lastFixReceivedTime) / 1000) : 0;
              if (age <= 120) strictLiveInFeatures++;
            }
          }
          return { busCount, inViewDom, chipExpress, drawnPlusCluster, strictLiveInFeatures };
        })()`,
        returnByValue: true
      });
      const v = dom.result.value;
      console.log(`[DOM Express] ${area.name} z${z}: busCount=${v.busCount}, inViewDom=${v.inViewDom}, chip=${v.chipExpress}, drawn+clust=${v.drawnPlusCluster}, strictLive=${v.strictLiveInFeatures}`);
      if (v.inViewDom > v.busCount) {
        throw new Error(`BUG REPRODUCED: DOM inView (${v.inViewDom}) > filtered busCount (${v.busCount}) at ${area.name} z${z}`);
      }
      if (v.inViewDom !== v.strictLiveInFeatures) {
        throw new Error(`DOM mismatch: inViewDom (${v.inViewDom}) !== strictLiveInFeatures (${v.strictLiveInFeatures}) at ${area.name} z${z}`);
      }
    }
  }

  console.log('Part 1b DOM count regression test PASSED!');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
