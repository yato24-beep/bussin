import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_final_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9385;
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

  await send('Runtime.evaluate', { expression: `localStorage.setItem('bussin_theme', 'light');` });
  await send('Page.reload');
  await new Promise(r => setTimeout(r, 4000));

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map) { clearInterval(t); const m = window._radarMap.map; if (m.loaded()) return res(); m.once('idle', res); setTimeout(res, 12000); } }, 200); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 1500));
  console.log('Capturing 1440 light...');

  // 1. Default Light 1440x900
  const s1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'final_1440_light.png'), Buffer.from(s1.data, 'base64'));

  // Measure road alignment & verified buses in water
  const roadAndWater = await send('Runtime.evaluate', {
    expression: `(() => {
      const rm = window._radarMap;
      const m = rm.map;
      const align = rm.measureRoadAlignment();
      const waterLayers = (m.getStyle()?.layers || []).filter(l => l.type === 'fill' && l.id.toLowerCase().includes('water')).map(l => l.id);
      const roadLayers = (m.getStyle()?.layers || []).filter(l => l.type === 'line' && l.id.toLowerCase().includes('road')).map(l => l.id);
      const bounds = m.getBounds();
      let inWater = 0;
      for (const t of rm.interpolator.busTracks.values()) {
        if (!t.isSnapped || t.isOffRoute) continue;
        if (t.lng < bounds.getWest() || t.lng > bounds.getEast() || t.lat < bounds.getSouth() || t.lat > bounds.getNorth()) continue;
        const pt = m.project([t.lng, t.lat]);
        const w = waterLayers.length ? m.queryRenderedFeatures(pt, { layers: waterLayers }).length > 0 : false;
        const r = roadLayers.length ? m.queryRenderedFeatures([[pt.x-4,pt.y-4],[pt.x+4,pt.y+4]], { layers: roadLayers }).length > 0 : false;
        if (w && !r) inWater++;
      }
      return { align, verifiedInWaterCount: inWater };
    })()`,
    returnByValue: true
  });
  console.log('[Road & Water Check]:', JSON.stringify(roadAndWater.result.value));

  // 2. Filter notice (click AC)
  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="ac"]').click();` });
  await new Promise(r => setTimeout(r, 800));
  const sFilter = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'final_filter_notice.png'), Buffer.from(sFilter.data, 'base64'));
  await send('Runtime.evaluate', { expression: `document.getElementById('btn-filter-show-all').click();` });
  await new Promise(r => setTimeout(r, 500));

  // 3. Route Highlight
  await send('Runtime.evaluate', {
    expression: `(() => {
      const tracks = Array.from(window._radarMap.interpolator.busTracks.values());
      const b = tracks.find(t => t.isSnapped && !t.isOffRoute && t.routeParentId > 0);
      if (b) window.app.selectRouteById(b.routeParentId);
    })()`
  });
  await new Promise(r => setTimeout(r, 3000));
  const sRoute = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'final_route_highlight.png'), Buffer.from(sRoute.data, 'base64'));
  await send('Runtime.evaluate', { expression: `window.app.clearRouteSelection(); window.app.closeDrawer();` });

  // 4. Declutter at z12 (+N clusters)
  await send('Runtime.evaluate', { expression: `window._radarMap.map.setZoom(11.8);` });
  await new Promise(r => setTimeout(r, 1500));
  const sCluster = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'final_declutter_z12.png'), Buffer.from(sCluster.data, 'base64'));
  await send('Runtime.evaluate', { expression: `window._radarMap.map.setZoom(13);` });

  // 5. Dark 1440x900
  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window.app.toggleTheme(); window._radarMap.map.once('idle', res); setTimeout(res, 6000); })`,
    awaitPromise: true
  });
  const sDark = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'final_1440_dark.png'), Buffer.from(sDark.data, 'base64'));

  // 6. Mobile 390x844 Dark & Light
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await new Promise(r => setTimeout(r, 1000));
  const sMobDark = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'final_390_dark.png'), Buffer.from(sMobDark.data, 'base64'));

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window.app.toggleTheme(); window._radarMap.map.once('idle', res); setTimeout(res, 6000); })`,
    awaitPromise: true
  });
  const sMobLight = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'final_390_light.png'), Buffer.from(sMobLight.data, 'base64'));

  console.log('All Part 5 screenshots saved.');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
