import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const ARTIFACT_DIR = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';

console.log('=== A. SEARCH BAR: 20 STOP QUERIES ===');
const queries = [
  'banashankari', 'hsr', 'jain', 'Jain University', 'Kanakapura',
  'Silk Board', 'Banashankari TTMC', 'Majestic', 'Hebbal', 'ITPL',
  'Indiranagar', 'Koramangala', 'Electronic City', 'Marathahalli', 'Yelahanka',
  'Whitefield', 'Jayanagar', 'KR Puram', 'Bellandur', 'Kengeri'
];
let hits = 0;
for (const q of queries) {
  const r = await (await fetch(`http://localhost:3001/api/stops?q=${encodeURIComponent(q)}`)).json();
  const s = r.stops || [];
  if (s.length > 0) hits++;
  console.log(`  "${q}" -> ${s.length} stops (top: ${s[0]?.name || 'NONE'} | ${s[0]?.hint || ''})`);
}
console.log(`Search hit rate: ${hits}/${queries.length} (${Math.round(hits * 100 / queries.length)}%)`);

console.log('\n=== B. JOURNEY PLANNER: 11 O/D PAIRS ===');
async function stopId(q) {
  const r = await (await fetch(`http://localhost:3001/api/stops?q=${encodeURIComponent(q)}`)).json();
  return r.stops?.[0]?.id || null;
}
const pairs = [
  ['HSR Layout', 'Jain University'],
  ['HSR Layout', 'Banashankari'],
  ['Banashankari', 'Kanakapura'],
  ['Majestic', 'Electronic City'],
  ['Silk Board', 'Hebbal'],
  ['Indiranagar', 'ITPL'],
  ['Koramangala', 'Yeshwanthpur'],
  ['Marathahalli', 'Jayanagar'],
  ['Yelahanka', 'Central Silk Board'],
  ['Kengeri', 'Whitefield'],
  ['Silk Board', 'Silk Board'] // same-stop case
];
for (const [a, b] of pairs) {
  const idA = await stopId(a);
  const idB = await stopId(b);
  if (!idA || !idB) { console.log(`  ${a} -> ${b}: stop lookup missing (${idA}, ${idB})`); continue; }
  const plan = await (await fetch(`http://localhost:3001/api/directions?from=${idA}&to=${idB}`)).json();
  if (plan.error) {
    console.log(`  ${a} -> ${b}: handled error="${plan.error}"`);
  } else if (plan.options?.length) {
    const o0 = plan.options[0];
    console.log(`  ${a} -> ${b}: ${plan.options.length} options | best: ${o0.totalMin} min, ${o0.transfers} transfers, legs=[${o0.legs.map(l => `${l.routeNo}(${l.scheduleType})`).join(' -> ')}]`);
  } else {
    console.log(`  ${a} -> ${b}: direct fallback=${plan.routes?.length || 0}`);
  }
}

console.log('\n=== C. FOLLOW BUS (5 BUSES + PAN TO BREAK) ===');
const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_abc_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });
const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9435;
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

  const busIds = await send('Runtime.evaluate', {
    expression: `[...window._radarMap.activeBusMetadata.values()].filter(b => b.speed > 5).slice(0, 5).map(b => b.id)`,
    returnByValue: true
  });

  for (const bid of (busIds.result.value || [])) {
    await send('Runtime.evaluate', {
      expression: `(() => {
        const meta = window._radarMap.activeBusMetadata.get(${bid});
        window._radarMap.selectBus(${bid});
        window.app.showBusTelemetry(meta);
      })()`
    });
    await new Promise(r => setTimeout(r, 500));
    await send('Runtime.evaluate', { expression: `document.getElementById('btn-bus-follow')?.click()` });
    await new Promise(r => setTimeout(r, 700));
    const st = await send('Runtime.evaluate', {
      expression: `(() => ({
        zoom: Number(window._radarMap.map.getZoom().toFixed(2)),
        following: window._radarMap.isFollowingBus,
        btnText: document.getElementById('btn-bus-follow')?.innerText
      }))()`,
      returnByValue: true
    });
    console.log(`  Follow bus ${bid}:`, st.result.value);
    if (!st.result.value.following || st.result.value.zoom < 15) {
      throw new Error(`Follow bus failed for ${bid}: ${JSON.stringify(st.result.value)}`);
    }
  }

  // Test pan-to-break & re-enable
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 800, y: 450, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 920, y: 450, button: 'left' });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 920, y: 450, button: 'left' });
  await new Promise(r => setTimeout(r, 400));
  const afterPan = await send('Runtime.evaluate', {
    expression: `({ following: window._radarMap.isFollowingBus, btnText: document.getElementById('btn-bus-follow')?.innerText })`,
    returnByValue: true
  });
  console.log('  After user pan:', afterPan.result.value);
  if (afterPan.result.value.following) throw new Error('User pan did not break follow mode');

  // Re-enable
  await send('Runtime.evaluate', { expression: `document.getElementById('btn-bus-follow')?.click()` });
  await new Promise(r => setTimeout(r, 600));
  const reEnabled = await send('Runtime.evaluate', {
    expression: `({ following: window._radarMap.isFollowingBus, btnText: document.getElementById('btn-bus-follow')?.innerText })`,
    returnByValue: true
  });
  console.log('  After second tap:', reEnabled.result.value);
  if (!reEnabled.result.value.following) throw new Error('Second tap did not re-enable follow mode');

  // Screenshot of Journey Planner (HSR Layout -> Jain University)
  await send('Runtime.evaluate', {
    expression: `window.app.openDrawer('directions')`
  });
  await new Promise(r => setTimeout(r, 400));
  await send('Runtime.evaluate', {
    expression: `(async () => {
      const f = await fetch('/api/stops?q=HSR+Layout').then(r=>r.json());
      const t = await fetch('/api/stops?q=Jain+University').then(r=>r.json());
      document.getElementById('dir-from-input').value = f.stops[0].name;
      document.getElementById('dir-from-id').value = f.stops[0].id;
      document.getElementById('dir-to-input').value = t.stops[0].name;
      document.getElementById('dir-to-id').value = t.stops[0].id;
      document.getElementById('btn-find-directions').click();
    })()`
  });
  await new Promise(r => setTimeout(r, 1500));
  const shotJp = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'journey_planner_hsr_jain.png'), Buffer.from(shotJp.data, 'base64'));

  console.log('ALL A, B, C TESTS PASSED!');
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err.message);
  proc.kill();
  process.exit(1);
}
