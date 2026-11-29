import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

function findChrome() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ].find(p => fs.existsSync(p));
}

// Explicit single-load live Google Maps API smoke test (NOT included in default `npm test`)
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  const logs = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warn') logs.push({ type: m.type(), text: m.text() }); });
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await new Promise(r => setTimeout(r, 6000));
  const res = await page.evaluate(() => ({
    provider: window.mapProvider,
    badge: document.getElementById('basemap-badge')?.textContent?.trim() || '',
    basemapDebug: window.__basemapDebug || null
  }));
  console.log(JSON.stringify({ res, logs }, null, 2));
} finally {
  await browser.close();
}
