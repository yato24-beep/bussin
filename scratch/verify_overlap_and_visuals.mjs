import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_ov_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9393;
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 0 && window._radarMap.map.loaded()) { clearInterval(t); window._radarMap.map.once('idle', res); setTimeout(res, 10000); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 18000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 2000));

  // 1. Check declutter stats (in view / drawn / clustered / hidden) & status pill match
  const statusCheck = await send('Runtime.evaluate', {
    expression: `(() => {
      const ds = window._radarMap.getDeclutterStats();
      const pillText = document.getElementById('in-view-count')?.innerText || '';
      return { ds, pillText };
    })()`,
    returnByValue: true
  });
  console.log('[Declutter & Status Check]:', JSON.stringify(statusCheck.result.value));
  const ds = statusCheck.result.value.ds;
  if (ds.hidden.unverified !== 0 || ds.hidden.filtered !== 0) {
    throw new Error('Hidden buses include non-stale/invalid: ' + JSON.stringify(ds.hidden));
  }

  // 2. Default Light 1440x900
  const sLight = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v2_1440_light.png'), Buffer.from(sLight.data, 'base64'));

  // 3. Overlap matrix across 5 areas x 5 zooms (11..15)
  const areas = [
    { name: 'Majestic', center: [77.571, 12.977] },
    { name: 'SilkBoard', center: [77.623, 12.917] },
    { name: 'ORR_Bellandur', center: [77.676, 12.927] },
    { name: 'Indiranagar', center: [77.641, 12.978] },
    { name: 'Hebbal', center: [77.597, 13.035] }
  ];
  const zooms = [11, 12, 13, 14, 15];
  let maxOverlapZ12Plus = 0;

  for (const area of areas) {
    for (const z of zooms) {
      await send('Runtime.evaluate', {
        expression: `(() => { window._radarMap.map.jumpTo({ center: [${area.center[0]}, ${area.center[1]}], zoom: ${z} }); window._radarMap.cachedDeclutteredGeoJson = null; })()`
      });
      await new Promise(r => setTimeout(r, 400));
      const ov = await send('Runtime.evaluate', {
        expression: `(() => {
          const fc = window._radarMap.declutterGeoJson(window._radarMap.interpolator.geoJson);
          const rects = (fc.features || []).map(f => ({
            label: f.properties.routeLabel,
            x: f.properties.rectX,
            y: f.properties.rectY,
            w: f.properties.rectW,
            h: f.properties.rectH
          })).filter(r => Number.isFinite(r.x));
          let overlapArea = 0;
          let overlapPairs = 0;
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i], b = rects[j];
              const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
              const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
              if (ix > 0 && iy > 0) {
                overlapArea += ix * iy;
                overlapPairs++;
              }
            }
          }
          return { pills: rects.length, overlapPairs, overlapArea: Math.round(overlapArea) };
        })()`,
        returnByValue: true
      });
      const r = ov.result.value;
      console.log(`[Overlap] ${area.name} z${z}: pills=${r.pills}, overlapPairs=${r.overlapPairs}, overlapArea=${r.overlapArea}px2`);
      if (z >= 12 && r.overlapArea > maxOverlapZ12Plus) maxOverlapZ12Plus = r.overlapArea;
    }
  }

  // Screenshot densest area (Majestic z14)
  await send('Runtime.evaluate', {
    expression: `(() => { window._radarMap.map.jumpTo({ center: [77.571, 12.977], zoom: 14 }); window._radarMap.cachedDeclutteredGeoJson = null; })()`
  });
  await new Promise(r => setTimeout(r, 800));
  const sMaj = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v2_densest_majestic_z14.png'), Buffer.from(sMaj.data, 'base64'));

  // 4. Default Dark 1440x900
  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window._radarMap.map.jumpTo({ center: [77.5946, 12.9716], zoom: 13 }); window.app.toggleTheme(); window._radarMap.map.once('idle', res); setTimeout(res, 6000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 800));
  const sDark = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v2_1440_dark.png'), Buffer.from(sDark.data, 'base64'));

  // 5. Mobile 390x844 Dark & Light
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await new Promise(r => setTimeout(r, 800));
  const sMobDark = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v2_390_dark.png'), Buffer.from(sMobDark.data, 'base64'));

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window.app.toggleTheme(); window._radarMap.map.once('idle', res); setTimeout(res, 6000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 800));
  const sMobLight = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'v2_390_light.png'), Buffer.from(sMobLight.data, 'base64'));

  if (maxOverlapZ12Plus > 0) {
    throw new Error(`Non-zero overlap at zoom >= 12: ${maxOverlapZ12Plus}px2`);
  }

  console.log('Overlap and visual checks PASSED (0 overlap at z>=12).');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
