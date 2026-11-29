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

const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });

try {
  // 1. Primary map load
  const p1 = await browser.newPage();
  await p1.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.waitForFunction(() => Boolean(window.mapProvider) && (window.radarMap?.interpolator?.busTracks?.size || 0) > 50, { timeout: 25000 });
  await sleep(2000);
  const primaryRes = await p1.evaluate(() => ({
    provider: window.mapProvider,
    tracks: window.radarMap?.interpolator?.busTracks?.size || 0,
    drawn: window.radarMap?.declutterStats?.drawn || 0
  }));
  await p1.close();

  // 2. Blocked Google script -> automatic fallback to MapLibre in <= 8s
  const p2 = await browser.newPage();
  await p2.setRequestInterception(true);
  p2.on('request', req => {
    if (req.url().includes('maps.googleapis.com')) req.abort();
    else req.continue();
  });
  const t0 = Date.now();
  await p2.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p2.waitForFunction(() => window.mapProvider === 'maplibre' && (window.radarMap?.interpolator?.busTracks?.size || 0) > 50, { timeout: 20000 });
  const fallbackMs = Date.now() - t0;
  await sleep(1500);
  const fallbackRes = await p2.evaluate(() => ({
    provider: window.mapProvider,
    notice: document.getElementById('backup-map-notice')?.textContent?.trim() || '',
    tracks: window.radarMap?.interpolator?.busTracks?.size || 0,
    drawn: window.radarMap?.declutterStats?.drawn || 0
  }));
  await p2.close();

  console.log(JSON.stringify({ primaryRes, fallbackMs, fallbackRes }, null, 2));
} finally {
  await browser.close();
}
