import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_uov_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9399;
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

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 50 && window._radarMap.map.loaded()) { clearInterval(t); window._radarMap.map.once('idle', res); setTimeout(res, 10000); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 18000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 1500));

  const areas = [
    { name: 'Majestic', center: [77.571, 12.977] },
    { name: 'SilkBoard', center: [77.623, 12.917] },
    { name: 'ORR_Bellandur', center: [77.676, 12.927] },
    { name: 'Indiranagar', center: [77.641, 12.978] },
    { name: 'Hebbal', center: [77.597, 13.035] }
  ];
  const zooms = [11, 12, 13, 14, 15];
  let maxUnionOverlap = 0;
  let maxMaskOverlapPx = 0;

  for (const area of areas) {
    for (const z of zooms) {
      await send('Runtime.evaluate', {
        expression: `(() => { window._radarMap.map.jumpTo({ center: [${area.center[0]}, ${area.center[1]}], zoom: ${z} }); window._radarMap.cachedDeclutteredGeoJson = null; })()`
      });
      await new Promise(r => setTimeout(r, 400));
      const ov = await send('Runtime.evaluate', {
        expression: `(() => {
          const fc = window._radarMap.declutterGeoJson(window._radarMap.interpolator.geoJson);
          const units = (fc.features || []).map(f => ({
            x: f.properties.unitX, y: f.properties.unitY, w: f.properties.unitW, h: f.properties.unitH
          })).filter(r => Number.isFinite(r.x));

          let overlapArea = 0, overlapPairs = 0;
          for (let i = 0; i < units.length; i++) {
            for (let j = i + 1; j < units.length; j++) {
              const a = units[i], b = units[j];
              const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
              const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
              if (ix > 0 && iy > 0) { overlapArea += ix * iy; overlapPairs++; }
            }
          }

          // Pixel-mask check: rasterize each unit's rectangle into a 1440x900 mask and count pixels hit >1 time
          const mask = new Uint8Array(1440 * 900);
          let maskOverlapPx = 0;
          for (const u of units) {
            const x0 = Math.max(0, u.x), x1 = Math.min(1440, u.x + u.w);
            const y0 = Math.max(0, u.y), y1 = Math.min(900, u.y + u.h);
            for (let py = y0; py < y1; py++) {
              const row = py * 1440;
              for (let px = x0; px < x1; px++) {
                if (mask[row + px] === 1) maskOverlapPx++;
                mask[row + px]++;
              }
            }
          }
          return { units: units.length, overlapPairs, overlapArea: Math.round(overlapArea), maskOverlapPx };
        })()`,
        returnByValue: true
      });
      const r = ov.result.value;
      console.log(`[UnionOverlap] ${area.name} z${z}: units=${r.units}, pairs=${r.overlapPairs}, rectArea=${r.overlapArea}px2, maskOverlap=${r.maskOverlapPx}px`);
      if (z >= 12) {
        if (r.overlapArea > maxUnionOverlap) maxUnionOverlap = r.overlapArea;
        if (r.maskOverlapPx > maxMaskOverlapPx) maxMaskOverlapPx = r.maskOverlapPx;
      }
    }
  }

  if (maxUnionOverlap > 0 || maxMaskOverlapPx > 0) {
    throw new Error(`Union overlap detected at z>=12: rectArea=${maxUnionOverlap}px2, maskPx=${maxMaskOverlapPx}px`);
  }
  console.log('Union-footprint & pixel-mask overlap PASSED (0px2 & 0px at z>=12)!');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
