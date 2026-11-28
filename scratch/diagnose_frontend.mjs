import { spawn } from 'child_process';
import path from 'path';

const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const port = 9342;
const proc = spawn(chromeExe, [
  `--remote-debugging-port=${port}`,
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank'
]);

async function run() {
  await new Promise(r => setTimeout(r, 1500));
  const newTabRes = await fetch(`http://127.0.0.1:${port}/json/new?http://localhost:5173/?debug=1`, { method: 'PUT' });
  const tab = await newTabRes.json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);

  let id = 1;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m.result);
      pending.delete(m.id);
    }
    if (m.method === 'Console.messageAdded') {
      console.log('[Console msg]', m.params.message.text);
    }
    if (m.method === 'Runtime.consoleAPICalled') {
      console.log('[Console API]', m.params.type, m.params.args.map(a => a.value || a.description || JSON.stringify(a)).join(' '));
    }
    if (m.method === 'Network.loadingFailed') {
      console.log('[Network FAIL]', m.params.errorText, m.params.type);
    }
  };

  const send = (method, params = {}) => new Promise((resolve) => {
    const msgId = id++;
    pending.set(msgId, resolve);
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });

  await new Promise(r => ws.onopen = r);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Console.enable');

  console.log('Navigating to http://localhost:5173/?debug=1...');
  await send('Page.navigate', { url: 'http://localhost:5173/?debug=1' });

  await new Promise(r => setTimeout(r, 4000));

  const testFetch = await send('Runtime.evaluate', {
    expression: `
      (async () => {
        try {
          const res = await fetch('http://localhost:3001/api/buses');
          const data = await res.json();
          return { status: res.status, busCount: data.buses?.length, total: data.total };
        } catch (e) {
          return { error: e.name + ': ' + e.message };
        }
      })()
    `,
    awaitPromise: true,
    returnByValue: true
  });
  console.log('Direct test fetch in browser context:', testFetch.result.value);

  const testProxyFetch = await send('Runtime.evaluate', {
    expression: `
      (async () => {
        try {
          const res = await fetch('/api/buses');
          const data = await res.json();
          return { status: res.status, busCount: data.buses?.length, total: data.total };
        } catch (e) {
          return { error: e.name + ': ' + e.message };
        }
      })()
    `,
    awaitPromise: true,
    returnByValue: true
  });
  console.log('Relative /api/buses fetch in browser context:', testProxyFetch.result.value);

  const domState = await send('Runtime.evaluate', {
    expression: `
      ({
        headerCount: document.getElementById('bus-count')?.innerText,
        timerText: document.getElementById('update-timer')?.innerText,
        errorState: window.app?.errorState,
        pollFailures: window.app?.pollFailureCount,
        busesLen: window._radarMap?.interpolator?.geoJson?.features?.length
      })
    `,
    returnByValue: true
  });
  console.log('DOM State:', domState.result.value);

  proc.kill();
  process.exit(0);
}

run().catch(err => {
  console.error(err);
  proc.kill();
  process.exit(1);
});
