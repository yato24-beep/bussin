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
  const page = await browser.newPage();
  await stubGoogleMaps(page);
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 30000 });
  await sleep(3000);

  const beforeObj = await page.evaluate(() => {
    const obj = {};
    for (const tr of window.radarMap.interpolator.busTracks.values()) {
      obj[tr.id] = { lat: tr.lat, lng: tr.lng };
    }
    return obj;
  });
  const before = Object.keys(beforeObj).length;

  // Hide the tab via another tab for 60s
  const blankTab = await browser.newPage();
  await blankTab.bringToFront();
  await sleep(60000);

  await page.bringToFront();
  await page.evaluate(() => window.radarMap?.interpolator?.onTabVisible?.());
  await sleep(1000);

  const resumeRes = await page.evaluate((bObj) => {
    let maxNonFadeJumpM = 0;
    let nonFadeJumpsGt15m = 0;
    let fadeJumps = 0;
    let checked = 0;
    const now = performance.now();
    for (const tr of window.radarMap.interpolator.busTracks.values()) {
      const p = bObj[tr.id];
      if (!p) continue;
      checked++;
      const dy = (tr.lat - p.lat) * 110574;
      const dx = (tr.lng - p.lng) * 111320 * 0.974;
      const d = Math.hypot(dx, dy);
      if (d > 15) {
        if (tr.isRespawnFrame || (tr.respawnFadeAt && (now - tr.respawnFadeAt) < 2500)) {
          fadeJumps++;
        } else {
          nonFadeJumpsGt15m++;
          if (d > maxNonFadeJumpM) maxNonFadeJumpM = Math.round(d);
        }
      }
    }
    return { tracksChecked: checked, nonFadeJumpsGt15m, maxNonFadeJumpM, fadeJumps };
  }, beforeObj);

  console.log(JSON.stringify({ hiddenSec: 60, beforeTracks: before, ...resumeRes }, null, 2));
} finally {
  await browser.close();
}
