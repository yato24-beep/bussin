import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'kill60_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

let be = spawn(process.execPath, ['--max-old-space-size=512', 'server.js'], { cwd: path.resolve('backend'), stdio: 'ignore' });
const port = 9498;
const br = spawn(chromeExe, [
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
      if (r.ok) { const l = await r.json(); const p = l.find(t => t.type === 'page'); if (p) return p; }
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('CDP failed');
}

try {
  // Wait for backend /health via Vite proxy & direct
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch('http://localhost:5173/health');
      if (r.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }

  const tab = await waitCdp();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  let id = 1; const pending = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
  await new Promise(r => ws.onopen = r);
  await send('Runtime.enable');

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { const c = Number((document.getElementById('count-all')?.innerText || '0').replace(/,/g, '')); if (window._radarMap?.interpolator?.busTracks?.size > 100 && c > 100) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 25000); })`,
    awaitPromise: true
  });

  const before = await send('Runtime.evaluate', {
    expression: `(() => ({
      countAll: Number((document.getElementById('count-all')?.innerText || '0').replace(/,/g, '')),
      bannerDisplay: document.getElementById('server-unreachable-banner')?.style?.display || 'none',
      sampleOpacity: [...window._radarMap.interpolator.busTracks.values()][0]?.opacity
    }))()`,
    returnByValue: true
  });
  console.log('1. BEFORE KILL:', before.result.value);

  // Kill backend for 60s
  be.kill();
  console.log('Killed backend; waiting 60s...');
  await new Promise(r => setTimeout(r, 20000));

  const duringDown = await send('Runtime.evaluate', {
    expression: `(() => ({
      bannerText: document.getElementById('server-unreachable-banner')?.textContent || '',
      bannerDisplay: document.getElementById('server-unreachable-banner')?.style?.display || 'none',
      pollFailureCount: window.app.pollFailureCount,
      isServerUnreachable: window._radarMap.interpolator.isServerUnreachable,
      sampleOpacity: [...window._radarMap.interpolator.busTracks.values()][0]?.opacity
    }))()`,
    returnByValue: true
  });
  console.log('2. DURING 60s OUTAGE (@20s):', duringDown.result.value);

  await new Promise(r => setTimeout(r, 40000));

  // Restart backend WITHOUT reloading page
  be = spawn(process.execPath, ['--max-old-space-size=512', 'server.js'], { cwd: path.resolve('backend'), stdio: 'ignore' });
  console.log('Restarted backend; waiting up to 25s for recovery without reload...');

  let recovered = null;
  for (let i = 0; i < 35; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const st = await send('Runtime.evaluate', {
      expression: `(() => ({
        bannerDisplay: document.getElementById('server-unreachable-banner')?.style?.display || 'none',
        isServerUnreachable: window._radarMap.interpolator.isServerUnreachable,
        countAll: Number((document.getElementById('count-all')?.innerText || '0').replace(/,/g, '')),
        sampleOpacity: [...window._radarMap.interpolator.busTracks.values()][0]?.opacity
      }))()`,
      returnByValue: true
    });
    recovered = st?.result?.value;
    if (recovered && recovered.bannerDisplay === 'none' && !recovered.isServerUnreachable && recovered.countAll > 100) break;
  }
  console.log('3. AFTER RECOVERY (no reload):', recovered);

  const bVal = before?.result?.value || {};
  const dVal = duringDown?.result?.value || {};
  const passed = bVal.countAll > 100 &&
    dVal.bannerDisplay === 'block' &&
    (dVal.bannerText || '').includes("Can't reach server") &&
    dVal.isServerUnreachable === true &&
    recovered?.bannerDisplay === 'none' &&
    !recovered?.isServerUnreachable &&
    recovered?.countAll > 100;
  console.log('TEST PASSED:', passed);
  if (!passed) process.exitCode = 1;
} finally {
  try { be.kill(); } catch {}
  try { br.kill(); } catch {}
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
