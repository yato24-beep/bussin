import { spawn } from 'child_process';
import fs from 'fs';

const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const port = 9351;
const proc = spawn(chromeExe, [`--remote-debugging-port=${port}`, '--headless=new', '--window-size=1440,900', 'about:blank']);

await new Promise(r => setTimeout(r, 1200));
const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?http://localhost:5173/?debug=1`, { method: 'PUT' })).json();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
let id = 1;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  if (m.method === 'Runtime.consoleAPICalled') {
    console.log('[Console]', m.params.type, m.params.args.map(a => a.value || a.description).join(' '));
  }
  if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
    console.log('[HTTP ERR]', m.params.response.status, m.params.response.url);
  }
};
const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
await new Promise(r => ws.onopen = r);
await send('Network.enable');
await send('Runtime.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: 'http://localhost:5173/?debug=1' });
await new Promise(r => setTimeout(r, 7000));

const info = await send('Runtime.evaluate', {
  expression: `
    (function() {
      const rm = window._radarMap;
      const m = rm?.map;
      const img = m?.style?.imageManager?.images?.['badge_standard'];
      const pill = m?.style?.imageManager?.images?.['pill_standard'];
      return {
        isStyleReady: rm?.isStyleReady,
        zoom: m?.getZoom(),
        renderedBadges: m?.queryRenderedFeatures({ layers: ['buses-badges'] })?.length,
        renderedPills: m?.queryRenderedFeatures({ layers: ['buses-pills'] })?.length,
        badgeImgOk: !!(img && img.data && img.data.width === 64),
        pillImgOk: !!(pill && pill.data && pill.data.width === 88),
        geoJsonLen: rm?.interpolator?.geoJson?.features?.length,
        firstBusCoord: rm?.interpolator?.geoJson?.features?.[0]?.geometry?.coordinates,
        firstBusScreen: rm?.interpolator?.geoJson?.features?.[0] ? m.project(rm.interpolator.geoJson.features[0].geometry.coordinates) : null
      };
    })()
  `,
  returnByValue: true
});
console.log('Map Layer State:', JSON.stringify(info.result.value, null, 2));
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync('C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274\\diag_shot.png', Buffer.from(shot.data, 'base64'));
proc.kill();
process.exit(0);
