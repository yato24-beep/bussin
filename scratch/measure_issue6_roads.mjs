import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_i6_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9421;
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

  const hubs = [
    [77.571, 12.977], // Majestic
    [77.623, 12.917], // Silk Board
    [77.641, 12.978], // Indiranagar
    [77.597, 13.035], // Hebbal
    [77.676, 12.927], // Bellandur ORR
    [77.583, 12.930]  // Jayanagar
  ];

  const allSamples = [];
  for (const center of hubs) {
    await send('Runtime.evaluate', {
      expression: `new Promise(res => {
        const m = window._radarMap.map;
        m.jumpTo({ center: [${center[0]}, ${center[1]}], zoom: 15.5 });
        m.once('idle', () => setTimeout(res, 400));
        setTimeout(res, 5000);
      })`,
      awaitPromise: true
    });

    const chunk = await send('Runtime.evaluate', {
      expression: `(() => {
        const rm = window._radarMap;
        const m = rm.map;
        const styleLayers = (m.getStyle()?.layers || []).filter(l => l.type === 'line' && (l.id.includes('road') || l.id.includes('street') || l.id.includes('pri') || l.id.includes('sec') || l.id.includes('mot') || l.id.includes('trunk') || l.id.includes('minor') || l.id.includes('service'))).map(l => l.id);
        const mPerLat = 110574;
        const mPerLng = 111320 * Math.cos(12.97 * Math.PI / 180);
        const pointToSegM = (plat, plng, alat, alng, blat, blng) => {
          const ax = (alng - plng) * mPerLng, ay = (alat - plat) * mPerLat;
          const bx = (blng - alng) * mPerLng, by = (blat - alng * 0 - alng * 0); // fix below
          return 0;
        };
        const segDistM = (plat, plng, alat, alng, blat, blng) => {
          const px = plng * mPerLng, py = plat * mPerLat;
          const ax = alng * mPerLng, ay = alat * mPerLat;
          const bx = blng * mPerLng, by = blat * mPerLat;
          const dx = bx - ax, dy = by - ay;
          const lenSq = dx * dx + dy * dy;
          if (lenSq === 0) return Math.hypot(px - ax, py - ay);
          const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
          return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        };

        const b = m.getBounds();
        const out = [];
        for (const [id, t] of rm.interpolator.busTracks.entries()) {
          if (t.lng < b.getWest() || t.lng > b.getEast() || t.lat < b.getSouth() || t.lat > b.getNorth()) continue;
          const pt = m.project([t.lng, t.lat]);
          const feats = m.queryRenderedFeatures([[pt.x - 45, pt.y - 45], [pt.x + 45, pt.y + 45]], { layers: styleLayers });
          let minD = Infinity;
          for (const f of feats) {
            const lines = f.geometry?.type === 'LineString' ? [f.geometry.coordinates] : (f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates : []);
            for (const line of lines) {
              for (let i = 0; i < line.length - 1; i++) {
                const d = segDistM(t.lat, t.lng, line[i][1], line[i][0], line[i + 1][1], line[i + 1][0]);
                if (d < minD) minD = d;
              }
            }
          }
          out.push({ id, isSnapped: !!t.isSnapped, speedKmh: Math.round(t.v * 3.6), distToRoadM: isFinite(minD) ? Math.round(minD * 10) / 10 : 999 });
        }
        return { layerCount: styleLayers.length, samples: out };
      })()`,
      returnByValue: true
    });
    allSamples.push(...(chunk.result.value?.samples || []));
  }

  const dedup = new Map();
  for (const s of allSamples) dedup.set(s.id, s);
  const arr = [...dedup.values()];
  const matched = arr.filter(x => x.isSnapped).map(x => x.distToRoadM).sort((a, b) => a - b);
  const unmatched = arr.filter(x => !x.isSnapped).map(x => x.distToRoadM).sort((a, b) => a - b);
  const allD = arr.map(x => x.distToRoadM).sort((a, b) => a - b);
  const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : null;
  const within25 = arr.filter(x => x.distToRoadM <= 25).length;

  console.log('ISSUE 6 ROAD ALIGNMENT:', {
    totalUniqueBuses: arr.length,
    matchedCount: matched.length,
    unmatchedCount: unmatched.length,
    unmatchedPct: arr.length ? Math.round((unmatched.length / arr.length) * 1000) / 10 : 0,
    within25mPct: arr.length ? Math.round((within25 / arr.length) * 1000) / 10 : 0,
    all: { p50: pct(allD, 0.5), p90: pct(allD, 0.9), p99: pct(allD, 0.99) },
    matched: { p50: pct(matched, 0.5), p90: pct(matched, 0.9), p99: pct(matched, 0.99) },
    unmatched: { p50: pct(unmatched, 0.5), p90: pct(unmatched, 0.9), p99: pct(unmatched, 0.99) }
  });

  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
