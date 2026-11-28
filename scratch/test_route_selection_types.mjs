import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_p7_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9418;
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

  // Pick one route per category from live tracks: express, feeder, ac, and 500-series standard
  const targets = await send('Runtime.evaluate', {
    expression: `(() => {
      const tracks = [...window._radarMap.interpolator.busTracks.values()];
      const ex = tracks.find(t => t.typeClass === 'express' && t.routeParentId > 0);
      const mf = tracks.find(t => t.typeClass === 'feeder' && t.routeParentId > 0);
      const ac = tracks.find(t => t.typeClass === 'ac' && t.routeParentId > 0);
      const std500 = tracks.find(t => t.typeClass === 'standard' && String(t.route || '').startsWith('500') && t.routeParentId > 0);
      return [ex, mf, ac, std500].filter(Boolean).map(t => ({ id: t.routeParentId, routeNo: t.route, typeClass: t.typeClass }));
    })()`,
    returnByValue: true
  });

  const list = targets.result.value || [];
  console.log(`Testing route selection across ${list.length} categories:`, list.map(x => `${x.typeClass}:${x.routeNo}`));
  for (const item of list) {
    await send('Runtime.evaluate', {
      expression: `window.app.selectRouteById(${item.id})`,
      awaitPromise: true
    });
    await new Promise(r => setTimeout(r, 1500));
    const check = await send('Runtime.evaluate', {
      expression: `(() => {
        const rm = window._radarMap;
        const routeSrc = rm.map.getSource('selected-route')?._data?.features?.length || 0;
        const stopSrc = rm.map.getSource('selected-stops')?._data?.features?.length || 0;
        const drawn = (rm.interpolator.geoJson?.features || []).filter(f => f.properties.isRouteMatch === 1).length;
        const bannerText = document.getElementById('route-banner-text')?.innerText || '';
        return { routeSrc, stopSrc, drawn, selectedRouteOk: Boolean(window.app.selectedRoute), bannerText };
      })()`,
      returnByValue: true
    });
    const v = check.result.value;
    console.log(`  [${item.typeClass}] ${item.routeNo}: routeLine=${v.routeSrc}, stops=${v.stopSrc}, drawnBuses=${v.drawn}, banner=${JSON.stringify(v.bannerText)}`);
    if (!v.selectedRouteOk || v.drawn < 1) {
      throw new Error(`Route selection failed for ${item.routeNo}: ${JSON.stringify(v)}`);
    }
  }
  console.log('Part 7 multi-category route-selection test PASSED!');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
