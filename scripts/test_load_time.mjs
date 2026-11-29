import assert from 'assert';
import fs from 'fs';
import { createRequire } from 'module';
import { stubGoogleMaps } from './lib/googleMapsStub.mjs';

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
  // Cold load (fresh context/cache disabled)
  const c1 = await browser.createBrowserContext();
  const p1 = await c1.newPage();
  await stubGoogleMaps(p1);
  await p1.setCacheEnabled(false);
  const tCold0 = Date.now();
  await p1.goto('http://127.0.0.1:4173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.waitForFunction(() => (window.radarMap?.declutterStats?.drawn || 0) > 0, { timeout: 15000 });
  const coldWallMs = Date.now() - tCold0;
  const coldPerf = await p1.evaluate(() => ({
    perfLoadMs: window.__perfLoadMs || null,
    drawn: window.radarMap?.declutterStats?.drawn || 0,
    tracks: window.radarMap?.interpolator?.busTracks?.size || 0
  }));
  await c1.close();

  // Repeat visit (warm cache)
  const p2 = await browser.newPage();
  await stubGoogleMaps(p2);
  await p2.goto('http://127.0.0.1:4173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p2.waitForFunction(() => (window.radarMap?.declutterStats?.drawn || 0) > 0, { timeout: 15000 });
  const tWarm0 = Date.now();
  await p2.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await p2.waitForFunction(() => (window.radarMap?.declutterStats?.drawn || 0) > 0, { timeout: 15000 });
  const repeatWallMs = Date.now() - tWarm0;
  const repeatPerf = await p2.evaluate(() => ({
    perfLoadMs: window.__perfLoadMs || null,
    drawn: window.radarMap?.declutterStats?.drawn || 0,
    tracks: window.radarMap?.interpolator?.busTracks?.size || 0
  }));
  await p2.close();

  assert(coldWallMs < 5000 && coldPerf.drawn > 0, `Cold load failed: ${coldWallMs}ms`);
  assert(repeatWallMs < 3000 && repeatPerf.drawn > 0, `Repeat load failed: ${repeatWallMs}ms`);
  console.log(JSON.stringify({ coldWallMs, coldPerf, repeatWallMs, repeatPerf, pass: true }, null, 2));
} finally {
  await browser.close();
}
