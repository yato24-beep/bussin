import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const polylines = JSON.parse(fs.readFileSync('scratch/audited_polylines.json', 'utf8'));
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_water_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9382;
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
      if (r.ok) { const l = await r.json(); if (l.length) return l[0]; }
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('CDP failed');
}

const tab = await waitCdp();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
let id = 1; const pending = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
await new Promise(r => ws.onopen = r);
await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: 'http://localhost:5173/' });
await new Promise(r => setTimeout(r, 7000));

// Wait for CARTO idle
await send('Runtime.evaluate', {
  expression: `new Promise(res => { const m = window._radarMap?.map; if (!m || m.loaded()) return res(); m.once('idle', res); setTimeout(res, 12000); })`,
  awaitPromise: true
});

const waterAudit = await send('Runtime.evaluate', {
  expression: `(() => {
    const m = window._radarMap?.map;
    if (!m) return { error: 'no map' };
    const polylines = ${JSON.stringify(polylines.slice(0, 60).map(p => ({ ...p, pts: p.pts.filter((_, idx) => idx % 4 === 0) })))};
    const styleLayers = m.getStyle()?.layers || [];
    const waterLayers = styleLayers.filter(l => l.type === 'fill' && l.id.toLowerCase().includes('water')).map(l => l.id);
    const roadLayers = styleLayers.filter(l => l.type === 'line' && (l.id.toLowerCase().includes('road') || l.id.toLowerCase().includes('bridge'))).map(l => l.id);
    const bounds = m.getBounds();
    const crossingRoutes = [];

    for (const r of polylines) {
      let waterRunM = 0;
      let maxWaterRunM = 0;
      const pts = r.pts;
      for (let i = 0; i < pts.length - 1; i++) {
        const [lat1, lng1] = pts[i];
        const [lat2, lng2] = pts[i + 1];
        const segLen = Math.hypot((lng2 - lng1) * 108500, (lat2 - lat1) * 110574);
        const steps = Math.max(1, Math.min(20, Math.ceil(segLen / 10)));
        for (let k = 0; k < steps; k++) {
          const t = k / steps;
          const lat = lat1 + t * (lat2 - lat1);
          const lng = lng1 + t * (lng2 - lng1);
          if (lng < bounds.getWest() || lng > bounds.getEast() || lat < bounds.getSouth() || lat > bounds.getNorth()) {
            waterRunM = 0;
            continue;
          }
          const pt = m.project([lng, lat]);
          const inWater = waterLayers.length ? m.queryRenderedFeatures(pt, { layers: waterLayers }).length > 0 : false;
          const onBridge = roadLayers.length ? m.queryRenderedFeatures([[pt.x-4, pt.y-4],[pt.x+4, pt.y+4]], { layers: roadLayers }).length > 0 : false;
          if (inWater && !onBridge) {
            waterRunM += segLen / steps;
            if (waterRunM > maxWaterRunM) maxWaterRunM = waterRunM;
          } else {
            waterRunM = 0;
          }
        }
      }
      if (maxWaterRunM > 30) {
        crossingRoutes.push({ routeNo: r.routeNo, dir: r.dir, dirRouteId: r.dirRouteId, maxWaterCrossM: Math.round(maxWaterRunM) });
      }
    }
    return { auditedInCityView: polylines.length, waterLayersCount: waterLayers.length, crossingGt30mCount: crossingRoutes.length, crossingRoutes: crossingRoutes.slice(0, 20) };
  })()`,
  returnByValue: true
});

console.log('=== WATER CROSSING AUDIT (CARTO water polygons, excluding bridges) ===');
console.log(JSON.stringify(waterAudit.result?.value || waterAudit, null, 2));

ws.close();
proc.kill();
try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
process.exit(0);
