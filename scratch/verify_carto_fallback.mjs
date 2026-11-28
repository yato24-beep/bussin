import { spawn } from 'child_process';
import fs from 'fs';

const artifactDir = 'C:\\Users\\akars\\.gemini\\antigravity\\brain\\45e9349f-5694-46e4-847c-b9a2812a9274';
const proc = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ['--remote-debugging-port=9372', '--headless=new', '--window-size=1440,900', 'about:blank']);
await new Promise(r => setTimeout(r, 1200));
const tab = await (await fetch('http://127.0.0.1:9372/json/new?http://localhost:5173/', { method: 'PUT' })).json();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
let id = 1; const pending = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
await new Promise(r => ws.onopen = r);
await send('Runtime.enable'); await send('Page.enable');
await send('Runtime.evaluate', { expression: `localStorage.setItem('bussin_theme', 'light');` });
await send('Page.reload');
// Wait 14s so OpenFreeMap 9s watchdog switches to CARTO and CARTO tiles finish loading
await new Promise(r => setTimeout(r, 14000));

const lightRes = await send('Runtime.evaluate', {
  expression: `({
    useCartoFallback: window._radarMap?.useCartoFallback,
    isStyleReady: window._radarMap?.isStyleReady,
    roadAlign: window._radarMap?.measureRoadAlignment()
  })`,
  returnByValue: true
});
console.log('Light mode (after OFM->CARTO fallback):', JSON.stringify(lightRes.result.value));
const shotLight = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(`${artifactDir}\\final_light_road_verified.png`, Buffer.from(shotLight.data, 'base64'));

await send('Runtime.evaluate', { expression: `window.app.toggleTheme();` });
await new Promise(r => setTimeout(r, 3500));
const shotDark = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(`${artifactDir}\\final_dark_road_verified.png`, Buffer.from(shotDark.data, 'base64'));

proc.kill(); process.exit(0);
