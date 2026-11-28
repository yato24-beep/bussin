import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const ARTIFACT_DIR = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';

// Minimal PNG decoder to raw RGBA for cropped map-area pixel diff
function decodePngRgba(buf) {
  let pos = 8, width = 0, height = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = Buffer.allocUnsafe(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  };
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const rowIn = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const rowOut = out.subarray(y * stride, (y + 1) * stride);
    const prevOut = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? rowOut[x - 4] : 0;
      const b = prevOut ? prevOut[x] : 0;
      const c = (prevOut && x >= 4) ? prevOut[x - 4] : 0;
      let val = rowIn[x];
      if (f === 1) val = (val + a) & 0xff;
      else if (f === 2) val = (val + b) & 0xff;
      else if (f === 3) val = (val + ((a + b) >> 1)) & 0xff;
      else if (f === 4) val = (val + paeth(a, b, c)) & 0xff;
      rowOut[x] = val;
    }
  }
  return { width, height, data: out };
}

function analyzeFrames(frames) {
  // Crop to central map region (avoid top bar & bottom status bar): x in [100..1340], y in [140..780]
  // Partition into 16x16px grid cells to approximate icon regions and detect per-cell motion
  const x0 = 100, x1 = 1340, y0 = 140, y1 = 780, cell = 16;
  const cols = Math.floor((x1 - x0) / cell);
  const rows = Math.floor((y1 - y0) / cell);
  const decoded = frames.map(decodePngRgba);
  const cellChangedShares = [];
  for (let t = 1; t < decoded.length; t++) {
    const prev = decoded[t - 1];
    const curr = decoded[t];
    let activeCells = 0, movedCells = 0;
    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        let diffSum = 0, nonBg = 0;
        for (let dy = 0; dy < cell; dy += 2) {
          const py = y0 + gy * cell + dy;
          for (let dx = 0; dx < cell; dx += 2) {
            const px = x0 + gx * cell + dx;
            const idx = (py * curr.width + px) * 4;
            const dr = Math.abs(curr.data[idx] - prev.data[idx]);
            const dg = Math.abs(curr.data[idx + 1] - prev.data[idx + 1]);
            const db = Math.abs(curr.data[idx + 2] - prev.data[idx + 2]);
            if (dr + dg + db > 35) diffSum++;
            // Saturated/dark/icon pixel heuristic
            const maxC = Math.max(curr.data[idx], curr.data[idx + 1], curr.data[idx + 2]);
            const minC = Math.min(curr.data[idx], curr.data[idx + 1], curr.data[idx + 2]);
            if (maxC - minC > 45 || maxC < 110) nonBg++;
          }
        }
        if (nonBg >= 4) {
          activeCells++;
          if (diffSum >= 2) movedCells++;
        }
      }
    }
    cellChangedShares.push(activeCells ? (movedCells * 100 / activeCells) : 0);
  }
  const avgMovedPct = cellChangedShares.length
    ? Math.round((cellChangedShares.reduce((a, b) => a + b, 0) / cellChangedShares.length) * 10) / 10
    : 0;
  return { avgMovedIconCellPctPerSec: avgMovedPct, samples: cellChangedShares.length };
}

async function captureSite(url, outPrefix, isOurs) {
  const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', `ref1fps_${outPrefix}_` + Date.now());
  fs.mkdirSync(tempDir, { recursive: true });
  const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const port = isOurs ? 9485 : 9486;
  const proc = spawn(chromeExe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${tempDir}`,
    '--window-size=1440,900',
    '--no-first-run',
    '--no-default-browser-check',
    url
  ], { stdio: 'ignore' });

  try {
    let tab = null;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (r.ok) {
          const l = await r.json();
          tab = l.find(t => t.type === 'page');
          if (tab) break;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 400));
    }
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    let id = 1; const pending = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
    const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
    await new Promise(r => ws.onopen = r);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    await new Promise(r => setTimeout(r, 12000));
    // Jump both sites to ORR Agara z14 if MapLibre instance is reachable; for reference site try URL hash or map._map if exposed
    if (isOurs) {
      await send('Runtime.evaluate', {
        expression: `window._radarMap?.map?.jumpTo({ center: [77.6412, 12.9226], zoom: 14 }); window.app?.syncUnifiedCounts(false);`
      });
      await new Promise(r => setTimeout(r, 1000));
    }

    // 1 fps for 60s = 60 frames
    const frames = [];
    for (let s = 0; s < 60; s++) {
      const t0 = Date.now();
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(shot.data, 'base64');
      frames.push(buf);
      if (s === 0) fs.writeFileSync(path.join(ARTIFACT_DIR, `ref1fps_${outPrefix}_t0.png`), buf);
      if (s === 59) fs.writeFileSync(path.join(ARTIFACT_DIR, `ref1fps_${outPrefix}_t60.png`), buf);
      const waitMs = Math.max(0, 1000 - (Date.now() - t0));
      if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
    }

    const motion = analyzeFrames(frames);
    const domInfo = await send('Runtime.evaluate', {
      expression: isOurs
        ? `({ iconsVisible: window._radarMap?.declutterStats?.drawn || 0, activeAll: document.getElementById('count-all')?.innerText })`
        : `(() => {
            const markers = document.querySelectorAll('.maplibregl-marker, .mapboxgl-marker').length;
            return { domMarkers: markers, title: document.title };
          })()`,
      returnByValue: true
    });
    return { site: outPrefix, ...motion, ...domInfo.result.value };
  } finally {
    proc.kill();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

const [refRes, ourRes] = await Promise.all([
  captureSite('https://bengalurubus.one/#14/12.9226/77.6412', 'reference', false),
  captureSite('http://localhost:5173/', 'ours', true)
]);
console.log('REFERENCE 1FPS 60s:', refRes);
console.log('OURS 1FPS 60s:', ourRes);
