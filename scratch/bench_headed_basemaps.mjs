import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_headed_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9380;
// Real headed Chrome (no --headless)
const proc = spawn(chromeExe, [
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${tempDir}`,
  '--window-size=1280,800',
  '--no-first-run',
  '--no-default-browser-check',
  'http://localhost:5173/'
], { stdio: 'ignore' });

async function waitCdp() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const list = await r.json();
        if (list.length > 0) return list[0];
      }
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('Headed Chrome CDP did not start');
}

function stats(arr) {
  const ok = arr.filter(x => x.ok).map(x => x.ms).sort((a, b) => a - b);
  const fails = arr.filter(x => !x.ok).map(x => ({ url: x.url, status: x.status, err: x.err }));
  const p50 = ok.length ? ok[Math.floor(ok.length * 0.5)] : null;
  const p95 = ok.length ? ok[Math.floor(ok.length * 0.95)] : null;
  return { count: arr.length, okCount: ok.length, failCount: fails.length, p50Ms: p50, p95Ms: p95, fails: fails.slice(0, 3) };
}

try {
  const tab = await waitCdp();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  let id = 1;
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise(res => {
    const mid = id++;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  await new Promise(r => ws.onopen = r);
  await send('Runtime.enable');

  console.log('Running headed Chrome basemap benchmark...');
  const result = await send('Runtime.evaluate', {
    expression: `(async () => {
      async function timeFetch(url, timeoutMs = 15000) {
        const t0 = performance.now();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const r = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
          const buf = await r.arrayBuffer();
          clearTimeout(timer);
          return { url, ok: r.ok, status: r.status, bytes: buf.byteLength, ms: Math.round(performance.now() - t0) };
        } catch (e) {
          clearTimeout(timer);
          return { url, ok: false, status: 0, err: e.name + ': ' + e.message, ms: Math.round(performance.now() - t0) };
        }
      }

      // 1. OpenFreeMap style + TileJSON
      const ofmStyleRes = await timeFetch('https://tiles.openfreemap.org/styles/positron');
      const styleJson = await (await fetch('https://tiles.openfreemap.org/styles/positron')).json();
      const tjUrl = styleJson.sources?.openmaptiles?.url;
      const ofmTjRes = await timeFetch(tjUrl);
      const tjJson = await (await fetch(tjUrl)).json();
      const tileTemplate = tjJson.tiles?.[0] || '';
      const planetTemplate = tileTemplate.replace('/backup_planet/', '/planet/');

      // 10 Bengaluru tiles around z=13, x=5861, y=3798
      const coords = [
        [13,5860,3797],[13,5861,3797],[13,5862,3797],
        [13,5860,3798],[13,5861,3798],[13,5862,3798],
        [13,5860,3799],[13,5861,3799],[13,5862,3799],
        [12,2930,1899]
      ];

      const ofmTileJsonTiles = await Promise.all(coords.map(([z,x,y]) => timeFetch(tileTemplate.replace('{z}',z).replace('{x}',x).replace('{y}',y), 15000)));
      const ofmPlanetTiles = await Promise.all(coords.map(([z,x,y]) => timeFetch(planetTemplate.replace('{z}',z).replace('{x}',x).replace('{y}',y), 15000)));
      const ofmSprites = await Promise.all([
        timeFetch(styleJson.sprite + '.json'),
        timeFetch(styleJson.sprite + '.png')
      ]);
      const ofmGlyphs = await Promise.all([
        timeFetch('https://tiles.openfreemap.org/fonts/Noto%20Sans%20Regular/0-255.pbf'),
        timeFetch('https://tiles.openfreemap.org/fonts/Noto%20Sans%20Bold/0-255.pbf')
      ]);

      // 2. CARTO via backend proxy
      const cartoStyleRes = await timeFetch('http://localhost:3001/api/map/style.json?theme=light&provider=carto');
      const cartoTiles = await Promise.all(coords.map(([z,x,y]) => timeFetch('http://localhost:3001/api/map/tiles/' + z + '/' + x + '/' + y + '.mvt')));
      const cartoSprites = await Promise.all([
        timeFetch('http://localhost:3001/api/map/sprite.json'),
        timeFetch('http://localhost:3001/api/map/sprite.png')
      ]);
      const cartoGlyphs = await Promise.all([
        timeFetch('http://localhost:3001/api/map/fonts/Open%20Sans%20Bold/0-255.pbf'),
        timeFetch('http://localhost:3001/api/map/fonts/Montserrat%20SemiBold/0-255.pbf')
      ]);

      return {
        tileJsonUrl: tjUrl,
        tileTemplate,
        planetTemplate,
        ofmStyle: ofmStyleRes,
        ofmTileJson: ofmTjRes,
        ofmTileJsonTiles,
        ofmPlanetTiles,
        ofmSprites,
        ofmGlyphs,
        cartoStyle: cartoStyleRes,
        cartoTiles,
        cartoSprites,
        cartoGlyphs
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });

  const d = result.result.value;
  const summary = {
    tileJsonUrl: d.tileJsonUrl,
    tileTemplate: d.tileTemplate,
    openFreeMap: {
      styleMs: d.ofmStyle.ms,
      tileJsonMs: d.ofmTileJson.ms,
      tileJsonPathTiles: stats(d.ofmTileJsonTiles),
      planetPathTiles: stats(d.ofmPlanetTiles),
      sprites: stats(d.ofmSprites),
      glyphs: stats(d.ofmGlyphs)
    },
    cartoProxy: {
      styleMs: d.cartoStyle.ms,
      tiles: stats(d.cartoTiles),
      sprites: stats(d.cartoSprites),
      glyphs: stats(d.cartoGlyphs)
    }
  };
  console.log(JSON.stringify(summary, null, 2));
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('Benchmark error:', err);
  proc.kill();
  process.exit(1);
}
