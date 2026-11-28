import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_repro_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9430;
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
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 100) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  // Jump to ORR / Agara z13.5 where V-500F / V-500D / clusters appear
  await send('Runtime.evaluate', {
    expression: `new Promise(res => { window._radarMap.map.jumpTo({ center: [77.648, 12.923], zoom: 13.5 }); setTimeout(res, 1500); })`,
    awaitPromise: true
  });

  const targets = await send('Runtime.evaluate', {
    expression: `(() => {
      const rm = window._radarMap;
      const hbs = rm.overlayHitBoxes || [];
      const fc = rm.cachedDeclutteredGeoJson?.features || [];
      const byId = new Map(fc.map(f => [f.properties.id, f.properties]));
      const pick = (pred) => {
        for (const hb of hbs) {
          const p = byId.get(hb.id);
          if (p && pred(p)) {
            const meta = rm.activeBusMetadata.get(hb.id);
            return { hb, props: p, meta };
          }
        }
        return null;
      };
      return {
        totalHitBoxes: hbs.length,
        v500f: pick(p => String(p.route || '').includes('500-F') && (p.clusterCount || 1) === 1),
        v500d: pick(p => String(p.route || '').includes('500-D') && (p.clusterCount || 1) === 1),
        cluster: pick(p => (p.clusterCount || 1) > 1),
        anySingle: pick(p => (p.clusterCount || 1) === 1)
      };
    })()`,
    returnByValue: true
  });

  const t = targets.result.value;
  console.log('TARGETS FOUND:', {
    totalHitBoxes: t.totalHitBoxes,
    v500f: t.v500f?.props?.route,
    v500d: t.v500d?.props?.route,
    cluster: t.cluster ? `${t.cluster.props.routeLabel} (count=${t.cluster.props.clusterCount})` : null
  });

  for (const [key, item] of [['v500f', t.v500f || t.anySingle], ['cluster', t.cluster], ['v500d', t.v500d]]) {
    if (!item) { console.log(key, '-> not found in view'); continue; }
    const cx = Math.round(item.hb.x + item.hb.w / 2);
    const cy = Math.round(item.hb.y + item.hb.h / 2);
    console.log(`\nClicking ${key} at (${cx}, ${cy}):`, {
      id: item.props.id, route: item.props.route, routeParentId: item.props.routeParentId,
      label: item.props.routeLabel, hasMeta: !!item.meta
    });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 1200));
    const dom = await send('Runtime.evaluate', {
      expression: `(() => ({
        currentTab: window.app.currentTab,
        drawerOpen: window.app.drawerOpen,
        selectedBusId: window.app.selectedBus?.id,
        drawerTitle: document.getElementById('drawer-body')?.innerText?.slice(0, 200).replace(/\\n+/g, ' | ')
      }))()`,
      returnByValue: true
    });
    console.log(`After click ${key}:`, dom.result.value);
  }

  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
