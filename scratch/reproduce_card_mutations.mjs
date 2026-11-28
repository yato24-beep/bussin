import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'card_repro_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9460;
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

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window.app && window._radarMap?.interpolator?.busTracks?.size > 100) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  // Select a live moving bus and open its card + click Follow
  const setup = await send('Runtime.evaluate', {
    expression: `(async () => {
      const buses = [...window._radarMap.interpolator.busTracks.values()].filter(t => !t.isStopped && t.ageSec < 60);
      const pick = buses[0] || [...window._radarMap.interpolator.busTracks.values()][0];
      const busObj = window.app.currentBuses?.find(b => b.id === pick.id) || pick;
      await window.app.showBusTelemetry(busObj);
      await new Promise(r => setTimeout(r, 1200));
      const followBtn = document.getElementById('btn-bus-follow');
      if (followBtn) followBtn.click();
      await new Promise(r => setTimeout(r, 300));
      const tl = document.getElementById('bus-stop-timeline');
      if (tl) tl.scrollTop = 140;
      window._cardMut = { added: 0, removed: 0, charData: 0, attrs: 0, batches: 0, followReplaced: 0, scrollResets: 0 };
      window._origFollowBtn = document.getElementById('btn-bus-follow');
      const body = document.getElementById('drawer-body');
      const obs = new MutationObserver(list => {
        window._cardMut.batches++;
        for (const m of list) {
          window._cardMut.added += m.addedNodes.length;
          window._cardMut.removed += m.removedNodes.length;
          if (m.type === 'characterData') window._cardMut.charData++;
          if (m.type === 'attributes') window._cardMut.attrs++;
        }
        const curBtn = document.getElementById('btn-bus-follow');
        if (curBtn && curBtn !== window._origFollowBtn) {
          window._cardMut.followReplaced++;
          window._origFollowBtn = curBtn;
        }
        const curTl = document.getElementById('bus-stop-timeline');
        if (curTl && Math.abs(curTl.scrollTop - 140) > 5) {
          window._cardMut.scrollResets++;
        }
      });
      obs.observe(body, { childList: true, subtree: true, characterData: true, attributes: true });
      return { busId: pick.id, route: pick.route, plate: pick.plate, scrollTopSet: tl ? tl.scrollTop : null };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });
  console.log('BEFORE FIX setup:', setup.result.value);
  await new Promise(r => setTimeout(r, 15000));
  const stats = await send('Runtime.evaluate', {
    expression: `({ ...window._cardMut, isFollowingBus: window.app.isFollowingBus, finalScrollTop: document.getElementById('bus-stop-timeline')?.scrollTop ?? null })`,
    returnByValue: true
  });
  console.log('BEFORE FIX (15s = ~5 polls):', stats.result.value);
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
