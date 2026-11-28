import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_p8_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9360;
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
    const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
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

    // 1. Capture OpenFreeMap Positron, Bright, Liberty side-by-side candidates
    for (const styleName of ['positron', 'liberty', 'bright']) {
      await send('Page.navigate', { url: `http://localhost:5173/?basemap=${styleName}` });
      await new Promise(r => setTimeout(r, 4000));
      await send('Runtime.evaluate', { expression: `if (window.app.theme !== 'light') window.app.toggleTheme();` });
      // Wait for map tiles to finish loading (max 15s)
      await send('Runtime.evaluate', {
        expression: `new Promise(res => {
          const t0 = Date.now();
          const chk = () => {
            if (window._radarMap?.map?.loaded() || Date.now() - t0 > 15000) res();
            else setTimeout(chk, 400);
          };
          chk();
        })`,
        awaitPromise: true
      });
      await new Promise(r => setTimeout(r, 1500));
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(artifactDir, `ofm_${styleName}.png`), Buffer.from(shot.data, 'base64'));
      console.log(`[Phase 8] Saved ofm_${styleName}.png`);
    }

    // 2. Measure Road Alignment on Bright
    const roadAlign = await send('Runtime.evaluate', {
      expression: `window._radarMap.measureRoadAlignment()`,
      returnByValue: true
    });
    console.log('[Road Alignment p50/p90/p99 (meters)]:', JSON.stringify(roadAlign.result.value));

    // 3. Select a moving bus and capture Bus Card (7 sections)
    await send('Runtime.evaluate', {
      expression: `
        (function() {
          const tracks = Array.from(window._radarMap.interpolator.busTracks.values());
          const moving = tracks.find(t => t.isSnapped && !t.isOffRoute && t.v > 1.5) || tracks[0];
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
    await new Promise(r => setTimeout(r, 2500));
    const shotCard = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'p8_bus_card_light.png'), Buffer.from(shotCard.data, 'base64'));
    console.log('[Phase 8] Saved p8_bus_card_light.png');

    // 4. Dark mode desktop
    await send('Runtime.evaluate', { expression: `window.app.closeDrawer(); window.app.toggleTheme();` });
    await new Promise(r => setTimeout(r, 3000));
    const shotDark = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'p8_desktop_dark.png'), Buffer.from(shotDark.data, 'base64'));
    console.log('[Phase 8] Saved p8_desktop_dark.png');

    // 5. Mobile 390x844 light
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await send('Runtime.evaluate', { expression: `window.app.toggleTheme();` });
    await new Promise(r => setTimeout(r, 2500));
    const shotMob = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'p8_mobile_light.png'), Buffer.from(shotMob.data, 'base64'));
    console.log('[Phase 8] Saved p8_mobile_light.png');

    console.log('[Security] cartocdn.com requests:', cartoRequests.length);
    console.log('[Security] Google Fonts requests:', googleFontRequests.length);

    ws.close();
    browserProc.kill();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    process.exit(0);
  } catch (err) {
    console.error('[Phase 8 Error]', err);
    browserProc.kill();
    process.exit(1);
  }
}

run();
