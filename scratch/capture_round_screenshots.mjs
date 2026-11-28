import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_v4_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9405;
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
  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 100 && window._radarMap.map.loaded()) { clearInterval(t); window._radarMap.map.once('idle', res); setTimeout(res, 10000); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 18000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 1500));

  // Print in-view fix age p50/p90 & >500m segment counts
  const ageStats = await send('Runtime.evaluate', {
    expression: `(() => {
      const rm = window._radarMap;
      const b = rm.map.getBounds();
      const now = performance.now();
      const ages = [];
      for (const t of rm.interpolator.busTracks.values()) {
        if (t.lng < b.getWest() || t.lng > b.getEast() || t.lat < b.getSouth() || t.lat > b.getNorth()) continue;
        ages.push(t.ageSec + (now - t.lastFixReceivedTime) / 1000);
      }
      ages.sort((x,y) => x - y);
      const dm = rm.interpolator.getDebugMetrics();
      return {
        inViewTracked: ages.length,
        p50InViewAgeSec: ages.length ? +ages[Math.floor(ages.length * 0.5)].toFixed(1) : 0,
        p90InViewAgeSec: ages.length ? +ages[Math.floor(ages.length * 0.9)].toFixed(1) : 0,
        segGt500Polyline: dm.segGt500Polyline,
        segGt500Curve: dm.segGt500Curve
      };
    })()`,
    returnByValue: true
  });
  console.log('[In-View Age & >500m Segments]:', JSON.stringify(ageStats.result.value));

  // 1. Default All Light
  const s1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_1440_light.png'), Buffer.from(s1.data, 'base64'));

  // 2. Express / Ring Road selected
  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="express"]').click();` });
  await new Promise(r => setTimeout(r, 600));
  const sExp = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_express_light.png'), Buffer.from(sExp.data, 'base64'));

  // 3. Feeder selected
  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="feeder"]').click();` });
  await new Promise(r => setTimeout(r, 600));
  const sFeed = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_feeder_light.png'), Buffer.from(sFeed.data, 'base64'));

  // 4. Filter with 0 in view -> fly-to + toast (zoom to outer corner z15, then click Feeder)
  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="all"]').click(); window._radarMap.map.jumpTo({ center: [77.42, 12.82], zoom: 15 });` });
  await new Promise(r => setTimeout(r, 500));
  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="feeder"]').click();` });
  await new Promise(r => setTimeout(r, 900));
  const sFly = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_flyto_toast.png'), Buffer.from(sFly.data, 'base64'));

  // Reset to All & Majestic z14
  await send('Runtime.evaluate', { expression: `document.querySelector('[data-filter="all"]').click(); window._radarMap.map.jumpTo({ center: [77.571, 12.977], zoom: 14 }); window._radarMap.cachedDeclutteredGeoJson = null;` });
  await new Promise(r => setTimeout(r, 900));
  const sMaj = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_majestic_z14.png'), Buffer.from(sMaj.data, 'base64'));

  // 5. Bus selected
  await send('Runtime.evaluate', {
    expression: `(() => {
      const f = (window._radarMap.cachedDeclutteredGeoJson?.features || [])[0];
      if (f) {
        const meta = window._radarMap.activeBusMetadata.get(f.properties.id);
        if (meta) { window._radarMap.selectBus(meta.id); window.app.showBusTelemetry(meta); }
      }
    })()`
  });
  await new Promise(r => setTimeout(r, 1200));
  const sSel = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_bus_selected.png'), Buffer.from(sSel.data, 'base64'));
  await send('Runtime.evaluate', { expression: `window.app.clearRouteSelection(); window.app.closeDrawer();` });

  // 6. Dark 1440x900
  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window._radarMap.map.jumpTo({ center: [77.5946, 12.9716], zoom: 13 }); window.app.toggleTheme(); window._radarMap.map.once('idle', res); setTimeout(res, 6000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 800));
  const sDark = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_1440_dark.png'), Buffer.from(sDark.data, 'base64'));

  // 7. Mobile 390x844 Dark & Light
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await new Promise(r => setTimeout(r, 800));
  const sMobDark = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_390_dark.png'), Buffer.from(sMobDark.data, 'base64'));

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window.app.toggleTheme(); window._radarMap.map.once('idle', res); setTimeout(res, 6000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 800));
  const sMobLight = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v4_390_light.png'), Buffer.from(sMobLight.data, 'base64'));

  console.log('All v4 screenshots saved.');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
