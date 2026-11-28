import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';

async function captureSite(url, outPrefix, isOurs) {
  const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', `ref60_${outPrefix}_` + Date.now());
  fs.mkdirSync(tempDir, { recursive: true });
  const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const port = isOurs ? 9471 : 9472;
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
    if (isOurs) {
      await send('Runtime.evaluate', {
        expression: `window._radarMap?.map?.jumpTo({ center: [77.6412, 12.9226], zoom: 14 }); window.app?.syncUnifiedCounts(false);`
      });
      await new Promise(r => setTimeout(r, 1000));
    }

    // Capture 15 frames over 60s (every 4s) and count DOM/icon stats + byte-diff frames
    const frames = [];
    for (let s = 0; s < 15; s++) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(shot.data, 'base64');
      frames.push(buf);
      if (s === 0) {
        fs.writeFileSync(path.join(ARTIFACT_DIR, `compare_${outPrefix}_t0.png`), buf);
      } else if (s === 14) {
        fs.writeFileSync(path.join(ARTIFACT_DIR, `compare_${outPrefix}_t60.png`), buf);
      }
      await new Promise(r => setTimeout(r, 4000));
    }

    let changedFrames = 0;
    for (let i = 1; i < frames.length; i++) {
      if (!frames[i].equals(frames[i - 1])) changedFrames++;
    }

    const domInfo = await send('Runtime.evaluate', {
      expression: isOurs
        ? `({ drawn: window._radarMap?.declutterStats?.drawn || 0, activeAll: document.getElementById('count-all')?.innerText })`
        : `(() => {
            const lines = document.body.innerText.split('\\n').map(s => s.trim()).filter(Boolean);
            return { textLines: lines.length, sample: lines.slice(0, 12) };
          })()`,
      returnByValue: true
    });

    return {
      site: outPrefix,
      framesCaptured: frames.length,
      changedFrames,
      domInfo: domInfo.result.value
    };
  } finally {
    proc.kill();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

const [refRes, ourRes] = await Promise.all([
  captureSite('https://bengalurubus.one/', 'reference', false),
  captureSite('http://localhost:5173/', 'ours', true)
]);
console.log('REFERENCE 60s:', refRes);
console.log('OURS 60s:', ourRes);
