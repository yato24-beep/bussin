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
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 30000 });

  await page.evaluate(() => {
    window._frameJumpResults = [];
    const prev = new Map();
    const check = () => {
      for (const tr of window.radarMap.interpolator.busTracks.values()) {
        const p = prev.get(tr.id);
        if (p && !tr.isRespawnFrame) {
          const dy = (tr.lat - p.lat) * 110574;
          const dx = (tr.lng - p.lng) * 111320 * 0.974;
          const d = Math.hypot(dx, dy);
          if (d > 15) window._frameJumpResults.push({ id: tr.id, route: tr.route, distM: Math.round(d) });
        }
        prev.set(tr.id, { lat: tr.lat, lng: tr.lng });
      }
      if (window._keepCheckingJumps) requestAnimationFrame(check);
    };
    window._keepCheckingJumps = true;
    requestAnimationFrame(check);
  });

  await sleep(20000);
  const res = await page.evaluate(() => {
    window._keepCheckingJumps = false;
    return {
      tracks: window.radarMap.interpolator.busTracks.size,
      jumpsGt15m: window._frameJumpResults.length,
      sample: window._frameJumpResults.slice(0, 10)
    };
  });
  console.log(JSON.stringify(res, null, 2));
} finally {
  await browser.close();
}
