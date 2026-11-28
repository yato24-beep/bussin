import { spawn } from 'child_process';
import fs from 'fs';
const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const proc = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ['--remote-debugging-port=9369', '--headless=new', '--window-size=1440,900', 'about:blank']);
await new Promise(r => setTimeout(r, 1200));
const tab = await (await fetch('http://127.0.0.1:9369/json/new?http://localhost:5173/?basemap=positron', { method: 'PUT' })).json();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
let id = 1; const pending = new Map();
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  if (m.method === 'Runtime.consoleAPICalled') console.log('[Console]', m.params.type, m.params.args.map(a => a.value || a.description).join(' '));
};
const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
await new Promise(r => ws.onopen = r);
await send('Runtime.enable'); await send('Page.enable');
await send('Runtime.evaluate', { expression: `localStorage.setItem('bussin_theme', 'light');` });
await send('Page.reload');
await new Promise(r => setTimeout(r, 1500));
await send('Runtime.evaluate', {
  expression: `window._radarMap?.map?.on('error', e => console.error('MAP_ERR:', e?.error?.message || e?.type || 'unknown'))`
});
const res = await send('Runtime.evaluate', {
  expression: `(async () => {
    const t0 = performance.now();
    const a = await fetch('https://tiles.openfreemap.org/backup_planet/20261122_124456_pt/13/5861/3798.pbf').then(async r => ({ status: r.status, len: (await r.arrayBuffer()).byteLength, ms: Math.round(performance.now() - t0) })).catch(e => ({ err: e.message }));
    const t1 = performance.now();
    const b = await fetch('https://tiles.openfreemap.org/planet/20261122_124456_pt/13/5861/3798.pbf').then(async r => ({ status: r.status, len: (await r.arrayBuffer()).byteLength, ms: Math.round(performance.now() - t1) })).catch(e => ({ err: e.message }));
    return { backup_planet: a, planet: b };
  })()`,
  awaitPromise: true,
  returnByValue: true
});
console.log('Chrome PBF fetches:', JSON.stringify(res.result.value, null, 2));
proc.kill(); process.exit(0);
