import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const scratchOutDir = path.join(artifactDir, 'scratch');
fs.mkdirSync(scratchOutDir, { recursive: true });
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_verify_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9350;
const browserProc = spawn(chromeExe, [
  `--remote-debugging-port=${port}`,
  '--headless=new',
  '--window-size=1440,900',
  `--user-data-dir=${tempDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  'about:blank'
], { stdio: 'ignore' });

async function waitForCdp(maxRetries = 25) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('CDP failed to start');
}

async function run() {
  try {
    await waitForCdp();
    const newTabRes = await fetch(`http://127.0.0.1:${port}/json/new?http://localhost:5173/?debug=1`, { method: 'PUT' });
    const tab = await newTabRes.json();
    const ws = new WebSocket(tab.webSocketDebuggerUrl);

    let id = 1;
    const pending = new Map();
    const cartoRequests = [];
    const googleFontRequests = [];

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(msg.error);
        else resolve(msg.result);
      }
      if (msg.method === 'Network.requestWillBeSent') {
        const u = msg.params.request.url;
        if (u.includes('cartocdn.com')) cartoRequests.push(u);
        if (u.includes('fonts.googleapis.com') || u.includes('fonts.gstatic.com')) googleFontRequests.push(u);
      }
    };

    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const msgId = id++;
      pending.set(msgId, { resolve, reject });
      ws.send(JSON.stringify({ id: msgId, method, params }));
    });

    await new Promise(r => ws.onopen = r);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    console.log('[Verify] Navigating to http://localhost:5173/?debug=1...');
    await send('Page.navigate', { url: 'http://localhost:5173/?debug=1' });
    await new Promise(r => setTimeout(r, 9000));

    // 1. Capture Light Mode Desktop (1440x900)
    await send('Runtime.evaluate', {
      expression: `if (window.app.theme !== 'light') window.app.toggleTheme();`
    });
    await new Promise(r => setTimeout(r, 2500));
    const shotLight = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'bussin_1440_light.png'), Buffer.from(shotLight.data, 'base64'));
    console.log('[Verify] Saved bussin_1440_light.png');

    // 2. Select a moving bus and capture bus card screenshot
    await send('Runtime.evaluate', {
      expression: `
        (function() {
          const tracks = Array.from(window._radarMap.interpolator.busTracks.values());
          const moving = tracks.find(t => t.v > 1.5) || tracks[0];
          if (moving) {
            const meta = window._radarMap.activeBusMetadata.get(moving.id);
            if (meta) {
              window._radarMap.selectBus(moving.id);
              window.app.showBusTelemetry(meta);
            }
          }
        })()
      `
    });
    await new Promise(r => setTimeout(r, 1000));
    const shotBus = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'bussin_1440_bus_card.png'), Buffer.from(shotBus.data, 'base64'));
    console.log('[Verify] Saved bussin_1440_bus_card.png');

    // 3. Select a route and capture route view screenshot
    await send('Runtime.evaluate', {
      expression: `
        (function() {
          const tracks = Array.from(window._radarMap.interpolator.busTracks.values());
          const b = tracks.find(t => t.routeParentId > 0);
          if (b) window.app.selectRouteById(b.routeParentId);
        })()
      `
    });
    await new Promise(r => setTimeout(r, 2500));
    const shotRoute = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'bussin_1440_route.png'), Buffer.from(shotRoute.data, 'base64'));
    console.log('[Verify] Saved bussin_1440_route.png');

    // Clear route & close drawer for dark mode & continuity test
    await send('Runtime.evaluate', {
      expression: `window.app.clearRouteSelection(); window.app.closeDrawer();`
    });

    // 4. Switch to Dark Mode Desktop (1440x900)
    await send('Runtime.evaluate', { expression: `window.app.toggleTheme();` });
    await new Promise(r => setTimeout(r, 2500));
    const shotDark = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'bussin_1440_dark.png'), Buffer.from(shotDark.data, 'base64'));
    console.log('[Verify] Saved bussin_1440_dark.png');

    // 5. Mobile 390x844 Dark & Light
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await new Promise(r => setTimeout(r, 1500));
    const shotMobDark = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'bussin_390_dark.png'), Buffer.from(shotMobDark.data, 'base64'));

    await send('Runtime.evaluate', { expression: `window.app.toggleTheme();` });
    await new Promise(r => setTimeout(r, 2000));
    const shotMobLight = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'bussin_390_light.png'), Buffer.from(shotMobLight.data, 'base64'));
    console.log('[Verify] Saved mobile 390x844 light & dark screenshots');

    // Restore 1440x900 for 90s frame-level continuity recording
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await new Promise(r => setTimeout(r, 1000));

    console.log('[Verify] Starting 90-second frame-level continuity recording (30 moving buses, every rAF)...');
    const continuityRes = await send('Runtime.evaluate', {
      expression: `
        new Promise((resolve) => {
          const map = window._radarMap.map;
          const interp = window._radarMap.interpolator;
          const bounds = map.getBounds();
          const candidates = Array.from(interp.busTracks.values()).filter(t =>
            t.isSnapped && t.v > 1.4 &&
            t.lng >= bounds.getWest() && t.lng <= bounds.getEast() &&
            t.lat >= bounds.getSouth() && t.lat <= bounds.getNorth()
          );
          const watched = candidates.slice(0, 30);
          const watchedIds = watched.map(t => t.id);

          const rows = ['frame,tsMs,busId,route,x,y,vMs,s,crossFade'];
          const stats = new Map();
          for (const id of watchedIds) {
            stats.set(id, {
              prevX: null, prevY: null, prevTs: null,
              plateauStartTs: null, maxPlateauMs: 0,
              maxJumpPx: 0, movingFrames: 0, smoothFrames: 0
            });
          }

          const tStart = performance.now();
          let frame = 0;
          function onFrame(now) {
            frame++;
            for (const id of watchedIds) {
              const t = interp.busTracks.get(id);
              if (!t) continue;
              const pt = map.project([t.lng, t.lat]);
              const x = pt.x;
              const y = pt.y;
              const st = stats.get(id);
              const inFade = t.crossFadeState !== null;

              if (st.prevX !== null && !inFade) {
                const distPx = Math.hypot(x - st.prevX, y - st.prevY);
                if (t.v > 1.4) {
                  st.movingFrames++;
                  if (distPx > 0 && distPx <= 6) st.smoothFrames++;
                  if (distPx > st.maxJumpPx) st.maxJumpPx = distPx;
                  if (distPx < 0.5) {
                    if (st.plateauStartTs === null) st.plateauStartTs = st.prevTs;
                    const pMs = now - st.plateauStartTs;
                    if (pMs > st.maxPlateauMs) st.maxPlateauMs = pMs;
                  } else {
                    st.plateauStartTs = null;
                  }
                }
              }
              st.prevX = x;
              st.prevY = y;
              st.prevTs = now;

              if (frame % 2 === 0) {
                rows.push(frame + ',' + Math.round(now - tStart) + ',' + id + ',' + t.route + ',' + x.toFixed(2) + ',' + y.toFixed(2) + ',' + t.v.toFixed(2) + ',' + Math.round(t.s) + ',' + (inFade ? 1 : 0));
              }
            }

            if (now - tStart < 90000) {
              requestAnimationFrame(onFrame);
            } else {
              const perBus = [];
              let worstPlateauMs = 0;
              let worstJumpPx = 0;
              let totalMoving = 0;
              let totalSmooth = 0;
              for (const [id, st] of stats.entries()) {
                if (st.maxPlateauMs > worstPlateauMs) worstPlateauMs = st.maxPlateauMs;
                if (st.maxJumpPx > worstJumpPx) worstJumpPx = st.maxJumpPx;
                totalMoving += st.movingFrames;
                totalSmooth += st.smoothFrames;
                perBus.push({ id, maxPlateauSec: (st.maxPlateauMs / 1000).toFixed(2), maxJumpPx: st.maxJumpPx.toFixed(2) });
              }
              resolve({
                trackedCount: watchedIds.length,
                totalFrames: frame,
                worstPlateauSec: (worstPlateauMs / 1000).toFixed(2),
                worstJumpPx: worstJumpPx.toFixed(2),
                smoothPct: totalMoving > 0 ? ((totalSmooth / totalMoving) * 100).toFixed(1) : '0.0',
                csv: rows.join('\\n'),
                perBus: perBus.slice(0, 10)
              });
            }
          }
          requestAnimationFrame(onFrame);
        })
      `,
      awaitPromise: true,
      returnByValue: true
    });

    const cVal = continuityRes.result.value;
    fs.writeFileSync(path.join(scratchOutDir, 'frame_continuity.csv'), cVal.csv);
    console.log('[Continuity 90s Summary]:', JSON.stringify({
      trackedCount: cVal.trackedCount,
      totalFrames: cVal.totalFrames,
      worstPlateauSec: cVal.worstPlateauSec,
      worstJumpPx: cVal.worstJumpPx,
      smoothPct: cVal.smoothPct,
      csvPath: path.join(scratchOutDir, 'frame_continuity.csv')
    }, null, 2));

    // 6. 4x CPU Throttle Benchmark with 3,000 buses
    console.log('[Verify] Running 4x CPU throttle benchmark with 3,000 buses...');
    await send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const benchRes = await send('Runtime.evaluate', {
      expression: `
        new Promise((resolve) => {
          const interp = window._radarMap.interpolator;
          // Temporarily inject 3,000 tracks to stress-test 3,000-bus rendering under 4x CPU throttle
          const saved = new Map(interp.busTracks);
          const base = Array.from(saved.values());
          for (let i = 0; interp.busTracks.size < 3000 && base.length > 0; i++) {
            const src = base[i % base.length];
            const id = 900000 + i;
            interp.busTracks.set(id, { ...src, id, s: (src.s + i * 37) % 10000 });
          }
          setTimeout(() => {
            const mAfter = interp.getDebugMetrics();
            interp.busTracks = saved;
            resolve(mAfter);
          }, 5000);
        })
      `,
      awaitPromise: true,
      returnByValue: true
    });
    await send('Emulation.setCPUThrottlingRate', { rate: 1 });
    console.log('[4x CPU Throttle 3,000-Bus Metrics]:', JSON.stringify(benchRes.result.value, null, 2));

    console.log('[Security Check] cartocdn.com browser requests:', cartoRequests.length);
    console.log('[Security Check] Google Fonts requests:', googleFontRequests.length);

    ws.close();
    browserProc.kill();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    process.exit(0);
  } catch (err) {
    console.error('[Verify Error]', err);
    browserProc.kill();
    process.exit(1);
  }
}

run();
