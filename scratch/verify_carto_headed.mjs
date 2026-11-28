import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_carto_headed_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9381;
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
        const list = await r.json();
        if (list.length > 0) return list[0];
      }
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('Headed Chrome CDP failed');
}

try {
  const tab = await waitCdp();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  let id = 1;
  const pending = new Map();
  const mapErrors = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    if (m.method === 'Runtime.consoleAPICalled') {
      const txt = m.params.args.map(a => a.value || a.description).join(' ');
      if (m.params.type === 'error' || txt.includes('MAP_ERROR')) mapErrors.push(txt);
    }
  };
  const send = (method, params = {}) => new Promise(res => {
    const mid = id++;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  await new Promise(r => ws.onopen = r);
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // Ensure light mode first, wait for map idle event
  await send('Runtime.evaluate', {
    expression: `localStorage.setItem('bussin_theme', 'light');`
  });
  await send('Page.reload');
  await new Promise(r => setTimeout(r, 3500));

  await send('Runtime.evaluate', {
    expression: `new Promise((resolve, reject) => {
      const m = window._radarMap?.map;
      if (!m) return reject(new Error('Map not initialized'));
      m.on('error', e => console.error('MAP_ERROR:', e?.error?.message || e));
      if (m.loaded()) return resolve('already_loaded');
      const timer = setTimeout(() => reject(new Error('Map idle timeout')), 15000);
      m.once('idle', () => { clearTimeout(timer); resolve('idle'); });
    })`,
    awaitPromise: true
  });

  // Measure CARTO assets via headed Chrome fetch
  const assetCheck = await send('Runtime.evaluate', {
    expression: `(async () => {
      async function tf(url) {
        const t0 = performance.now();
        const r = await fetch(url, { cache: 'no-store' });
        const buf = await r.arrayBuffer();
        return { url: url.replace('http://localhost:3001', ''), status: r.status, bytes: buf.byteLength, ms: Math.round(performance.now() - t0) };
      }
      const style = await tf('http://localhost:3001/api/map/carto/style.json?theme=light');
      const coords = [[13,5860,3797],[13,5861,3797],[13,5862,3797],[13,5860,3798],[13,5861,3798],[13,5862,3798],[13,5860,3799],[13,5861,3799],[13,5862,3799],[12,2930,1899]];
      const tiles = await Promise.all(coords.map(([z,x,y]) => tf('http://localhost:3001/api/map/carto/tiles/' + z + '/' + x + '/' + y + '.mvt')));
      const spriteJson = await tf('http://localhost:3001/api/map/carto/sprite.json?theme=light');
      const spritePng = await tf('http://localhost:3001/api/map/carto/sprite.png?theme=light');
      const glyphs = await Promise.all([
        tf('http://localhost:3001/api/map/carto/fonts/Open%20Sans%20Bold/0-255.pbf'),
        tf('http://localhost:3001/api/map/carto/fonts/Montserrat%20SemiBold/0-255.pbf'),
        tf('http://localhost:3001/api/map/carto/fonts/Noto%20Sans%20Regular/3072-3327.pbf')
      ]);
      return { style, tiles, spriteJson, spritePng, glyphs };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });

  const assets = assetCheck.result.value;
  console.log('=== CARTO Headed Chrome Asset Verification ===');
  console.log('Style:', assets.style);
  console.log('Sprites:', assets.spriteJson, assets.spritePng);
  console.log('Glyphs (incl. Kannada 3072-3327):', assets.glyphs);
  console.log('10 Tiles:', assets.tiles);

  const allOk = assets.style.status === 200 &&
    assets.spriteJson.status === 200 &&
    assets.spritePng.status === 200 &&
    assets.tiles.every(t => t.status === 200) &&
    assets.glyphs.every(g => g.status === 200);
  if (!allOk) throw new Error('One or more CARTO assets did not return HTTP 200');
  if (mapErrors.length > 0) throw new Error('Map errors detected: ' + mapErrors.join('; '));

  const shotLight = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'part1_carto_light.png'), Buffer.from(shotLight.data, 'base64'));

  // Switch to dark mode and wait for idle
  await send('Runtime.evaluate', {
    expression: `new Promise((resolve, reject) => {
      window.app.toggleTheme();
      const m = window._radarMap.map;
      const timer = setTimeout(() => reject(new Error('Dark idle timeout')), 15000);
      m.once('idle', () => { clearTimeout(timer); resolve('dark_idle'); });
    })`,
    awaitPromise: true
  });
  const shotDark = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(artifactDir, 'part1_carto_dark.png'), Buffer.from(shotDark.data, 'base64'));
  console.log('Saved part1_carto_light.png and part1_carto_dark.png with zero map errors.');

  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
