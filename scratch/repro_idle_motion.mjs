import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_idle_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9440;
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 200) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 8000));

  async function sampleMoving(label, durationSec) {
    const pick = await send('Runtime.evaluate', {
      expression: `(() => {
        const rm = window._radarMap;
        const moving = [];
        for (const hb of (rm.overlayHitBoxes || [])) {
          const t = rm.interpolator.busTracks.get(hb.id);
          if (t && (t.v * 3.6) > 5 && !moving.some(m => m.id === hb.id)) {
            moving.push({ id: hb.id, x: hb.x, y: hb.y, lat: t.lat, lng: t.lng });
          }
          if (moving.length >= 20) break;
        }
        return moving;
      })()`,
      returnByValue: true
    });
    const ids = (pick.result.value || []).map(x => x.id);
    console.log(`[${label}] Sampling ${ids.length} moving buses every 1s for ${durationSec}s...`);
    let prevPos = new Map();
    let totalChecks = 0;
    let changedScreen = 0;
    let changedTrack = 0;
    for (let s = 0; s < durationSec; s++) {
      await new Promise(r => setTimeout(r, 1000));
      const cur = await send('Runtime.evaluate', {
        expression: `(() => {
          const rm = window._radarMap;
          const hbMap = new Map();
          for (const hb of (rm.overlayHitBoxes || [])) {
            if (!hbMap.has(hb.id)) hbMap.set(hb.id, { x: hb.x, y: hb.y });
          }
          const out = {};
          for (const bid of ${JSON.stringify(ids)}) {
            const t = rm.interpolator.busTracks.get(bid);
            const h = hbMap.get(bid);
            out[bid] = { sx: h?.x ?? null, sy: h?.y ?? null, lat: t?.lat ?? null, lng: t?.lng ?? null };
          }
          return out;
        })()`,
        returnByValue: true
      });
      const v = cur.result.value || {};
      let secScreenChanged = 0;
      let secTrackChanged = 0;
      for (const bid of ids) {
        const p = v[bid];
        const old = prevPos.get(bid);
        if (old && p) {
          totalChecks++;
          if (old.sx !== p.sx || old.sy !== p.sy) { changedScreen++; secScreenChanged++; }
          if (old.lat !== p.lat || old.lng !== p.lng) { changedTrack++; secTrackChanged++; }
        }
        prevPos.set(bid, p);
      }
      if (s > 0 && (s % 5 === 0 || s === durationSec - 1)) {
        console.log(`  t=${s + 1}s: screenChanged=${secScreenChanged}/${ids.length}, trackChanged=${secTrackChanged}/${ids.length}`);
      }
    }
    console.log(`[${label}] Summary: screenChanged=${changedScreen}/${totalChecks} (${totalChecks ? Math.round(changedScreen * 100 / totalChecks) : 0}%), trackChanged=${changedTrack}/${totalChecks} (${totalChecks ? Math.round(changedTrack * 100 / totalChecks) : 0}%)`);
  }

  // 1. Nothing selected
  await sampleMoving('NOTHING_SELECTED', 16);

  // 2. Select a moving bus
  await send('Runtime.evaluate', {
    expression: `(() => {
      const rm = window._radarMap;
      const hb = (rm.overlayHitBoxes || []).find(h => {
        const t = rm.interpolator.busTracks.get(h.id);
        return t && (t.v * 3.6) > 5;
      });
      if (hb) {
        const meta = rm.activeBusMetadata.get(hb.id);
        rm.selectBus(hb.id);
        window.app.showBusTelemetry(meta);
      }
    })()`
  });
  await new Promise(r => setTimeout(r, 1000));
  await sampleMoving('BUS_SELECTED', 12);

  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
