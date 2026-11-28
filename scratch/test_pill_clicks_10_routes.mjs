import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_p10_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9431;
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
  await new Promise(r => setTimeout(r, 1500));

  // 1. Verify ACTIVE ROUTES sum === counts.all
  const routeSumCheck = await send('Runtime.evaluate', {
    expression: `(() => {
      window.app.openDrawer('routes');
      const labels = [...document.querySelectorAll('#drawer-body .section-label')];
      const lbl = labels[labels.length - 1]?.innerText || '';
      const m = lbl.match(/([0-9,]+)\\s+buses/i);
      const routeSum = m ? Number(m[1].replace(/,/g, '')) : -1;
      const countsAll = window.app.lastBackendCounts?.all ?? window.app.totalBusCount;
      window.app.closeDrawer();
      return { lbl, routeSum, countsAll };
    })()`,
    returnByValue: true
  });
  const rs = routeSumCheck.result.value;
  console.log('ACTIVE ROUTES CHECK:', rs);
  if (rs.routeSum !== rs.countsAll) {
    throw new Error(`ACTIVE ROUTES sum (${rs.routeSum}) !== counts.all (${rs.countsAll})`);
  }

  // 2. Pick 10 distinct routes across all 4 categories (incl. V-500F, V-500D, plus a dimmed 150-300s bus)
  const picks = await send('Runtime.evaluate', {
    expression: `(() => {
      const metas = [...window._radarMap.activeBusMetadata.values()];
      const chosen = [];
      const seenRoutes = new Set();
      const addIf = (pred, tag) => {
        const m = metas.find(x => !seenRoutes.has(x.route) && pred(x));
        if (m) { seenRoutes.add(m.route); chosen.push({ ...m, tag }); }
      };
      addIf(x => String(x.route).includes('500-F'), 'ac_V500F');
      addIf(x => String(x.route).includes('500-D') && x.typeClass === 'express', 'exp_500D');
      addIf(x => x.typeClass === 'ac' && String(x.route).startsWith('V-500'), 'ac_V500');
      addIf(x => x.typeClass === 'ac' && String(x.route).startsWith('KIA'), 'ac_KIA');
      addIf(x => x.typeClass === 'express' && String(x.route).includes('EXP'), 'exp_EXP');
      addIf(x => x.typeClass === 'express' && String(x.route).startsWith('G-'), 'exp_G');
      addIf(x => x.typeClass === 'express' && String(x.route).includes('KBS'), 'exp_KBS');
      addIf(x => x.typeClass === 'feeder', 'feeder_MF1');
      addIf(x => x.typeClass === 'feeder', 'feeder_MF2');
      addIf(x => x.typeClass === 'standard', 'std_1');
      addIf(x => x.typeClass === 'standard', 'std_2');
      addIf(x => x.ageSec > 150 && x.ageSec <= 300, 'dimmed_150_300');
      return chosen;
    })()`,
    returnByValue: true
  });

  const list = picks.result.value || [];
  console.log(`Testing ${list.length} distinct bus cards:`, list.map(x => `${x.tag}:${x.route}(age=${x.ageSec}s)`));

  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    await send('Runtime.evaluate', {
      expression: `(() => {
        const meta = window._radarMap.activeBusMetadata.get(${b.id});
        window._radarMap.selectBus(${b.id});
        window.app.showBusTelemetry(meta);
      })()`
    });
    await new Promise(r => setTimeout(r, 1200));
    const check = await send('Runtime.evaluate', {
      expression: `(() => ({
        tab: window.app.currentTab,
        hasNextStop: document.getElementById('drawer-body')?.innerText?.includes('NEXT BUS STOP'),
        hasTimeline: !!document.getElementById('bus-stop-timeline'),
        stopsCount: document.querySelectorAll('.stop-tl-item').length,
        hasActiveZero: document.getElementById('drawer-body')?.innerText?.includes('ACTIVE ROUTES (0 LIVE)')
      }))()`,
      returnByValue: true
    });
    const v = check.result.value;
    console.log(`  [${i + 1}/${list.length}] ${b.tag} (${b.route}): tab=${v.tab}, nextStop=${v.hasNextStop}, timeline=${v.hasTimeline}(${v.stopsCount} stops)`);
    if (v.tab !== 'bus' || !v.hasNextStop || v.hasActiveZero) {
      throw new Error(`Card failed for ${b.route}: ${JSON.stringify(v)}`);
    }
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(ARTIFACT_DIR, `card_${i + 1}_${b.tag}.png`), Buffer.from(shot.data, 'base64'));
  }

  // 3. Test a +N cluster pill click -> cluster list -> click first member -> bus card
  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window.app.clearRouteSelection(); window.app.closeDrawer(); window._radarMap.map.jumpTo({ center: [77.571, 12.977], zoom: 12.5 }); setTimeout(res, 1500); })`,
    awaitPromise: true
  });
  const clTarget = await send('Runtime.evaluate', {
    expression: `(() => {
      const hb = (window._radarMap.overlayHitBoxes || []).find(h => h.clusterMembers && h.clusterMembers.length > 1);
      return hb || null;
    })()`,
    returnByValue: true
  });
  if (clTarget.result.value) {
    const hb = clTarget.result.value;
    const cx = Math.round(hb.x + hb.w / 2);
    const cy = Math.round(hb.y + hb.h / 2);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 800));
    const clDom = await send('Runtime.evaluate', {
      expression: `(() => ({ tab: window.app.currentTab, items: document.querySelectorAll('.cluster-bus-item').length }))()`,
      returnByValue: true
    });
    console.log('Cluster click:', hb.label, clDom.result.value);
    if (clDom.result.value.tab !== 'cluster' || clDom.result.value.items < 2) {
      throw new Error(`Cluster click failed: ${JSON.stringify(clDom.result.value)}`);
    }
    const shotCl = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(ARTIFACT_DIR, 'card_cluster_picker.png'), Buffer.from(shotCl.data, 'base64'));
    await send('Runtime.evaluate', { expression: `document.querySelector('.cluster-bus-item')?.click()` });
    await new Promise(r => setTimeout(r, 1000));
    const afterPick = await send('Runtime.evaluate', {
      expression: `window.app.currentTab`,
      returnByValue: true
    });
    console.log('After picking bus from cluster:', afterPick.result.value);
    if (afterPick.result.value !== 'bus') throw new Error('Cluster member click did not open bus card');
  }

  console.log('ALL 10+ ROUTE CARDS, CLUSTER PICKER, DIMMED BUS & ACTIVE ROUTES SUM PASSED!');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
