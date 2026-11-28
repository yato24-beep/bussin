import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'card3m_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9487;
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.activeBusMetadata?.size > 100 && window._radarMap.interpolator.busTracks.size > 100) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 20000); })`,
    awaitPromise: true
  });

  // Wait 25s so stopped buses get >=2 fixes
  await new Promise(r => setTimeout(r, 25000));

  const picks = await send('Runtime.evaluate', {
    expression: `(() => {
      const tracks = window._radarMap.interpolator.busTracks;
      const cur = [...(window._radarMap.activeBusMetadata?.values() || [])].filter(b => tracks.has(b.id));
      const stopped = cur.find(b => tracks.get(b.id).isStopped && b.ageSec < 120) || cur[0];
      const moving = cur.find(b => !tracks.get(b.id).isStopped && b.ageSec < 60 && b.id !== stopped?.id) || cur[1];
      return [
        { kind: 'stopped', id: stopped.id, route: stopped.route, plate: stopped.plate, isStopped: tracks.get(stopped.id).isStopped },
        { kind: 'moving_90s', id: moving.id, route: moving.route, plate: moving.plate, isStopped: tracks.get(moving.id).isStopped }
      ];
    })()`,
    returnByValue: true
  });

  for (const p of (picks.result.value || [])) {
    await send('Runtime.evaluate', {
      expression: `(async () => {
        const busObj = window._radarMap.activeBusMetadata?.get(${p.id});
        await window.app.showBusTelemetry(busObj);
        for (let w = 0; w < 25; w++) {
          if (document.getElementById('bus-stop-timeline')) break;
          await new Promise(r => setTimeout(r, 200));
        }
        const followBtn = document.getElementById('btn-bus-follow');
        if (followBtn && !window.app.isFollowingBus) followBtn.click();
        const body = document.getElementById('drawer-body');
        if (body) { body.scrollTop = 100; window.app._userScrolledTimeline = true; }
        window._cardMut = { added: 0, removed: 0, charData: 0, followReplaced: 0 };
        window._origFollowBtn = document.getElementById('btn-bus-follow');
        if (window._cardObs) window._cardObs.disconnect();
        window._cardObs = new MutationObserver(list => {
          for (const m of list) {
            window._cardMut.added += m.addedNodes.length;
            window._cardMut.removed += m.removedNodes.length;
            if (m.type === 'characterData') window._cardMut.charData++;
          }
          const curBtn = document.getElementById('btn-bus-follow');
          if (curBtn && curBtn !== window._origFollowBtn) {
            window._cardMut.followReplaced++;
            window._origFollowBtn = curBtn;
          }
        });
        window._cardObs.observe(body, { childList: true, subtree: true, characterData: true });
      })()`,
      awaitPromise: true
    });
    await new Promise(r => setTimeout(r, 90000)); // 90s each = 3 min total
    const res = await send('Runtime.evaluate', {
      expression: `(() => {
        if (window._cardObs) window._cardObs.disconnect();
        return { ...window._cardMut, isFollowingBus: window.app.isFollowingBus, finalScrollTop: document.getElementById('drawer-body')?.scrollTop ?? null };
      })()`,
      returnByValue: true
    });
    console.log(`CARD 90s (${p.kind}, ${p.route} ${p.plate}, isStopped=${p.isStopped}):`, res.result.value);
  }
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
