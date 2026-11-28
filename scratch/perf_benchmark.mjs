import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_perf_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9391;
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
  await send('Performance.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 0) { clearInterval(t); window._radarMap.setShowUnverified(true); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });
  await new Promise(r => setTimeout(r, 2000));

  const measure = async (label, throttle) => {
    await send('Emulation.setCPUThrottlingRate', { rate: throttle });
    await send('Runtime.evaluate', {
      expression: `(() => {
        const i = window._radarMap.interpolator;
        i.frameIntervals = [];
        i.longTasksCount = 0;
        i.maxLongTaskMs = 0;
        window._perfFrames = [];
        window._perfRunning = true;
        let last = performance.now();
        const tick = (now) => {
          window._perfFrames.push(now - last);
          last = now;
          if (window._perfRunning) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })()`
    });
    const m0 = await send('Performance.getMetrics');
    await new Promise(r => setTimeout(r, 6000));
    const m1 = await send('Performance.getMetrics');
    const res = await send('Runtime.evaluate', {
      expression: `(() => {
        window._perfRunning = false;
        const frames = (window._perfFrames || []).slice(1);
        frames.sort((a,b) => a - b);
        const avg = frames.length ? frames.reduce((a,b)=>a+b,0)/frames.length : 16.6;
        const p95 = frames.length ? frames[Math.floor(frames.length*0.95)] : 0;
        const max = frames.length ? frames[frames.length-1] : 0;
        const rm = window._radarMap;
        const dm = rm.interpolator.getDebugMetrics();
        return {
          fps: +(1000 / avg).toFixed(1),
          p95FrameMs: +p95.toFixed(1),
          maxFrameMs: +max.toFixed(1),
          longTasksCount: rm.interpolator.longTasksCount,
          maxLongTaskMs: rm.interpolator.maxLongTaskMs,
          totalBuses: dm.totalBusCount,
          renderedFeatures: dm.renderedBusCount,
          interpMs: +dm.interpMs,
          declutterMs: +(rm.lastDeclutterMs || 0).toFixed(2),
          sourceSetDataMs: +dm.sourceUpdateMs
        };
      })()`,
      returnByValue: true
    });
    const mapM = (arr) => Object.fromEntries(arr.metrics.map(x => [x.name, x.value]));
    const a = mapM(m0), b = mapM(m1);
    console.log(`[${label}]`, JSON.stringify({
      ...res.result.value,
      scriptSec: +(b.ScriptDuration - a.ScriptDuration).toFixed(3),
      layoutSec: +(b.LayoutDuration - a.LayoutDuration).toFixed(3),
      taskSec: +(b.TaskDuration - a.TaskDuration).toFixed(3)
    }));
  };

  await measure('1x CPU (default zoom, all buses)', 1);
  await measure('4x CPU throttle (default zoom, all buses)', 4);

  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
