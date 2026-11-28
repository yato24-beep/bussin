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

  const samples = [];
  for (let t = 0; t < 5; t++) {
    await sleep(5000);
    const snap = await page.evaluate(() => {
      const out = [];
      for (const tr of window.radarMap.interpolator.busTracks.values()) {
        if (!tr.fixBuffer || tr.fixBuffer.length < 2) continue;
        const f0 = tr.fixBuffer[tr.fixBuffer.length - 2];
        const f1 = tr.fixBuffer[tr.fixBuffer.length - 1];
        const dt = (f1.ts - f0.ts) / 1000;
        if (dt < 2 || dt > 120) continue;
        const dLat = (f1.lat - f0.lat) * 110574;
        const dLng = (f1.lng - f0.lng) * 111320 * 0.974;
        const realMs = Math.hypot(dLng, dLat) / dt;
        if (realMs < 1.5) continue;
        const dispMs = tr.v || 0;
        out.push({ id: tr.id, route: tr.route, realKmh: realMs * 3.6, dispKmh: dispMs * 3.6, ratio: dispMs / realMs });
      }
      return out;
    });
    samples.push(...snap);
  }

  const ratios = samples.map(s => s.ratio).sort((a, b) => a - b);
  const pct = p => ratios.length ? Number(ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * p))].toFixed(2)) : 0;
  console.log(JSON.stringify({
    samples: samples.length,
    ratioP50: pct(0.5),
    ratioP90: pct(0.9),
    over1_3xCount: samples.filter(s => s.ratio > 1.3).length
  }, null, 2));
} finally {
  await browser.close();
}
