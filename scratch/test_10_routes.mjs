import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_10r_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9397;
const proc = spawn(chromeExe, [
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${tempDir}`,
  '--window-size=1440,900',
  '--no-first-run',
  '--no-default-browser-check',
  'http://localhost:5173/?debug=1'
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
  // Verify case/space/dash-insensitive search for EX213VJ and find 10 routes with live buses
  const s1 = await (await fetch('http://localhost:3001/api/routes?q=EX213VJ')).json();
  console.log('Search EX213VJ results:', s1.routes?.slice(0, 3).map(r => ({ id: r.routeParentId, no: r.routeNo })));

  const busesResp = await (await fetch('http://localhost:3001/api/buses')).json();
  const byRoute = new Map();
  for (const b of (busesResp.buses || [])) {
    const pid = b[14];
    if (!pid) continue;
    if (!byRoute.has(pid)) byRoute.set(pid, { pid, routeNo: b[2], typeClass: b[20], count: 0 });
    byRoute.get(pid).count++;
  }
  const allR = Array.from(byRoute.values());
  const ex = allR.filter(r => r.typeClass === 'express' || r.routeNo.includes('213VJ')).slice(0, 3);
  const mf = allR.filter(r => r.typeClass === 'feeder').slice(0, 3);
  const ac = allR.filter(r => r.typeClass === 'ac').slice(0, 2);
  const std = allR.filter(r => r.typeClass === 'standard').slice(0, 2);
  const testRoutes = [...ex, ...mf, ...ac, ...std];
  console.log('Testing routes:', testRoutes.map(r => `${r.routeNo}(${r.pid})`));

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
  await new Promise(r => setTimeout(r, 1500));

  // Even with Standard filter active, selecting a route must draw all of its buses
  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="standard"]').click();` });

  let failures = 0;
  for (const tr of testRoutes) {
    await send('Runtime.evaluate', {
      expression: `window.app.selectRouteById(${tr.pid})`,
      awaitPromise: true
    });
    await new Promise(r => setTimeout(r, 1200));
    const check = await send('Runtime.evaluate', {
      expression: `(() => {
        window._radarMap.cachedDeclutteredGeoJson = window._radarMap.declutterGeoJson(window._radarMap.interpolator.geoJson);
        const usable = (window.app.selectedRoute?.liveBuses || []).filter(b => b.lat && b.lng && b.ageSec <= 300);
        const usableIds = new Set(usable.map(b => b.id));
        const totalListed = (window.app.selectedRoute?.liveBuses || []).length;
        const drawnSet = new Set((window._radarMap.cachedDeclutteredGeoJson?.features || []).map(f => f.properties.id));
        let drawn = 0;
        for (const id of usableIds) if (drawnSet.has(id)) drawn++;
        return { routeNo: window.app.selectedRoute?.routeNo, totalListed, listedUsable: usableIds.size, drawn };
      })()`,
      returnByValue: true
    });
    const r = check.result.value;
    console.log(`[Route ${tr.pid}] ${r.routeNo}: listed=${r.totalListed} (usable=${r.listedUsable}), drawn=${r.drawn}`);
    if (r.drawn < r.listedUsable) failures++;
  }

  if (failures > 0) throw new Error(`${failures} routes had drawn < listedUsable`);
  console.log('All tested routes matched 100%!');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
