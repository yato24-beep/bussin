import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'card_verify_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9461;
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window.app && window._radarMap?.interpolator?.busTracks?.size > 150) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  // Pick 5 buses from window._radarMap.activeBusMetadata: 3 moving, 1 stopped, 1 extra
  const picks = await send('Runtime.evaluate', {
    expression: `(() => {
      const tracks = window._radarMap.interpolator.busTracks;
      const cur = [...(window._radarMap.activeBusMetadata?.values() || [])].filter(b => tracks.has(b.id));
      const moving = cur.filter(b => !tracks.get(b.id).isStopped && b.ageSec < 60).slice(0, 3);
      const stopped = cur.filter(b => tracks.get(b.id).isStopped && b.ageSec < 120).slice(0, 1);
      const extra = cur.filter(b => !moving.includes(b) && !stopped.includes(b) && b.ageSec < 90).slice(0, 5 - moving.length - stopped.length);
      return [...moving, ...stopped, ...extra].map(b => ({ id: b.id, route: b.route, plate: b.plate, isStopped: tracks.get(b.id).isStopped }));
    })()`,
    returnByValue: true
  });
  const busList = picks.result.value || [];
  console.log('Testing 5 buses:', busList);

  for (let i = 0; i < busList.length; i++) {
    const pick = busList[i];
    const durationMs = i === 0 ? 32000 : 12000; // 10+ polls on bus 0, ~4 polls on others
    const setup = await send('Runtime.evaluate', {
      expression: `(async () => {
        const busObj = window._radarMap.activeBusMetadata?.get(${pick.id});
        if (!busObj) return { err: 'not found' };
        await window.app.showBusTelemetry(busObj);
        for (let w = 0; w < 25; w++) {
          if (document.getElementById('bus-stop-timeline')) break;
          await new Promise(r => setTimeout(r, 200));
        }
        const followBtn = document.getElementById('btn-bus-follow');
        if (followBtn && !window.app.isFollowingBus) followBtn.click();
        await new Promise(r => setTimeout(r, 200));
        const body = document.getElementById('drawer-body');
        if (body) {
          body.scrollTop = 120;
          window.app._userScrolledTimeline = true;
        }
        window._cardMut = { added: 0, removed: 0, charData: 0, attrs: 0, batches: 0, followReplaced: 0, scrollResets: 0, patchMs: [] };
        window._origFollowBtn = document.getElementById('btn-bus-follow');
        const origRender = window.app.renderBusCard.bind(window.app);
        window.app.renderBusCard = async function(...args) {
          const t0 = performance.now();
          const res = await origRender(...args);
          window._cardMut.patchMs.push(performance.now() - t0);
          return res;
        };
        if (window._cardObs) window._cardObs.disconnect();
        window._cardObs = new MutationObserver(list => {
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
          if (body && Math.abs(body.scrollTop - 120) > 5) {
            window._cardMut.scrollResets++;
          }
        });
        window._cardObs.observe(body, { childList: true, subtree: true, characterData: true, attributes: true });
        return { ok: true, tlScroll: body ? body.scrollTop : null, followText: followBtn?.textContent };
      })()`,
      awaitPromise: true,
      returnByValue: true
    });
    await new Promise(r => setTimeout(r, durationMs));
    const res = await send('Runtime.evaluate', {
      expression: `(() => {
        if (window._cardObs) window._cardObs.disconnect();
        const pm = window._cardMut.patchMs || [];
        const avgMs = pm.length ? Math.round((pm.reduce((a,b)=>a+b,0) / pm.length) * 100) / 100 : 0;
        return {
          added: window._cardMut?.added ?? -1,
          removed: window._cardMut?.removed ?? -1,
          charData: window._cardMut?.charData ?? -1,
          attrs: window._cardMut?.attrs ?? -1,
          batches: window._cardMut?.batches ?? -1,
          followReplaced: window._cardMut?.followReplaced ?? -1,
          scrollResets: window._cardMut?.scrollResets ?? -1,
          isFollowingBus: window.app.isFollowingBus,
          finalScrollTop: document.getElementById('drawer-body')?.scrollTop ?? null,
          avgPatchMs: avgMs,
          updatedAgeText: document.getElementById('bus-card-updated-age')?.textContent || '',
          setupErr: window._setupErr || null
        };
      })()`,
      returnByValue: true
    });
    console.log(`BUS ${i + 1} (${pick.route} ${pick.plate}, stopped=${pick.isStopped}, ${durationMs/1000}s):`, res.result.value);
    if (i === 0) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(ARTIFACT_DIR, 'card_incremental_patch.png'), Buffer.from(shot.data, 'base64'));
    }
  }
} finally {
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
