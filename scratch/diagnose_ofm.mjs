import { spawn } from 'child_process';
import fs from 'fs';
const proc = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ['--remote-debugging-port=9361', '--headless=new', '--window-size=1440,900', 'about:blank']);
await new Promise(r => setTimeout(r, 1200));
const tab = await (await fetch('http://127.0.0.1:9361/json/new?http://localhost:5173/?basemap=bright', { method: 'PUT' })).json();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
let id = 1; const pending = new Map();
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  if (m.method === 'Runtime.consoleAPICalled') console.log('[Console]', m.params.type, m.params.args.map(a => a.value || a.description).join(' '));
  if (m.method === 'Network.loadingFailed') console.log('[NetFail]', m.params.errorText, m.params.type);
  if (m.method === 'Network.responseReceived' && (m.params.response.status >= 400 || m.params.response.url.includes('openfreemap'))) {
    console.log('[HTTP]', m.params.response.status, m.params.response.url.slice(0, 90));
  }
};
const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
await new Promise(r => ws.onopen = r);
await send('Network.enable'); await send('Runtime.enable'); await send('Page.enable');
await new Promise(r => setTimeout(r, 10000));
const r = await send('Runtime.evaluate', {
  expression: `(() => {
    const m = window._radarMap?.map;
    const s = m?.getSource('openmaptiles');
    return {
      canvasW: m?.getCanvas()?.width,
      canvasH: m?.getCanvas()?.height,
      tiles: s?.tiles,
      loaded: m?.loaded(),
      styleLoaded: m?.isStyleLoaded(),
      renderedBadges: m?.queryRenderedFeatures({ layers: ['buses-badges'] })?.length,
      tileFeatures: m?.queryRenderedFeatures()?.length
    };
  })()`,
  returnByValue: true
});
console.log('State:', r.result.value);
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync('C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274\\diag_ofm.png', Buffer.from(shot.data, 'base64'));
proc.kill(); process.exit(0);
