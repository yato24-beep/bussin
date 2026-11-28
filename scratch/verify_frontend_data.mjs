import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_diag_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9345;
console.log(`[Diagnostic] Launching Chrome on port ${port}...`);

const browserProc = spawn(chromeExe, [
  `--remote-debugging-port=${port}`,
  '--headless=new',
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

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(msg.error);
        else resolve(msg.result);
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

    console.log('[Diagnostic] Navigating to http://localhost:5173/?debug=1...');
    await send('Page.navigate', { url: 'http://localhost:5173/?debug=1' });

    console.log('[Diagnostic] Waiting 8s for page boot and initial bus render...');
    await new Promise(r => setTimeout(r, 8000));

    // Inspect initial DOM state
    const domCheck = await send('Runtime.evaluate', {
      expression: `
        (function() {
          return {
            headerCount: document.getElementById('bus-count')?.innerText,
            timerText: document.getElementById('update-timer')?.innerText,
            countAll: document.getElementById('count-all')?.innerText,
            countStandard: document.getElementById('count-standard')?.innerText,
            countAC: document.getElementById('count-ac')?.innerText,
            countExpress: document.getElementById('count-express')?.innerText,
            renderedBuses: window._radarMap?.interpolator?.geoJson?.features?.length || 0,
            totalTracks: window._radarMap?.interpolator?.busTracks?.size || 0,
            errorState: window.app?.errorState || null,
            pollFailures: window.app?.pollFailureCount || 0
          };
        })()
      `,
      returnByValue: true
    });

    console.log('[Initial DOM Check]:', JSON.stringify(domCheck.result.value, null, 2));

    // Monitor live updates for 60 seconds
    console.log('[Diagnostic] Monitoring live bus updates for 60 seconds...');
    const samples = [];
    const startTime = Date.now();

    for (let i = 1; i <= 6; i++) {
      await new Promise(r => setTimeout(r, 10000));
      const sample = await send('Runtime.evaluate', {
        expression: `
          (function() {
            const track1 = Array.from(window._radarMap?.interpolator?.busTracks?.values() || [])[0];
            return {
              elapsedSec: Math.round((Date.now() - ${startTime}) / 1000),
              headerCount: document.getElementById('bus-count')?.innerText,
              timerText: document.getElementById('update-timer')?.innerText,
              renderedBuses: window._radarMap?.interpolator?.geoJson?.features?.length || 0,
              totalTracks: window._radarMap?.interpolator?.busTracks?.size || 0,
              sampleBusProgress: track1 ? { id: track1.id, route: track1.route, s: Math.round(track1.s), v: track1.v.toFixed(1) } : null
            };
          })()
        `,
        returnByValue: true
      });
      console.log(`[Update @ ${i*10}s]:`, JSON.stringify(sample.result.value));
      samples.push(sample.result.value);
    }

    // Capture screenshots
    console.log('[Diagnostic] Capturing verification screenshots...');
    const shotDark = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifactDir, 'bussin_data_verified_dark.png'), Buffer.from(shotDark.data, 'base64'));

    // Test error state: simulate backend unreachable
    console.log('[Diagnostic] Testing error state display: simulating backend unreachable...');
    const errCheck1 = await send('Runtime.evaluate', {
      expression: `
        (function() {
          window.app.errorState = 'backend_unreachable';
          window.app.updateStatusDisplay();
          return {
            timerText: document.getElementById('update-timer')?.innerText,
            dotClass: document.getElementById('status-dot')?.className
          };
        })()
      `,
      returnByValue: true
    });
    console.log('[Error State 1 - Backend Unreachable]:', JSON.stringify(errCheck1.result.value));

    // Test error state: simulate bad data
    console.log('[Diagnostic] Testing error state display: simulating bad data...');
    const errCheck2 = await send('Runtime.evaluate', {
      expression: `
        (function() {
          window.app.errorState = 'bad_data';
          window.app.updateStatusDisplay();
          return {
            timerText: document.getElementById('update-timer')?.innerText,
            dotClass: document.getElementById('status-dot')?.className
          };
        })()
      `,
      returnByValue: true
    });
    console.log('[Error State 2 - Bad Data]:', JSON.stringify(errCheck2.result.value));

    // Restore live state
    await send('Runtime.evaluate', {
      expression: `
        (function() {
          window.app.errorState = null;
          window.app.updateStatusDisplay();
        })()
      `
    });

    console.log('[Diagnostic] SUCCESS: All verifications complete.');

    ws.close();
    browserProc.kill();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    process.exit(0);
  } catch (err) {
    console.error('[Diagnostic Error]', err);
    browserProc.kill();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    process.exit(1);
  }
}

run();
