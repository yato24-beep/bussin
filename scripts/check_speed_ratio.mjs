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
  await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 50, { timeout: 45000 });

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
        // True speed = arc-length along matched road path if available, else s diff, else straight line
        let arcM = 0;
        if (Array.isArray(tr.glideTo?.matchedPath) && tr.glideTo.matchedPath.length >= 2) {
          const pts = tr.glideTo.matchedPath;
          for (let k = 1; k < pts.length; k++) {
            const dy = (pts[k][0] - pts[k - 1][0]) * 110574;
            const dx = (pts[k][1] - pts[k - 1][1]) * 111320 * 0.974;
            arcM += Math.hypot(dx, dy);
          }
        } else if (f1.isSnapped && f0.isSnapped && f1.direction === f0.direction && f1.s > f0.s) {
          arcM = f1.s - f0.s;
        } else {
          const dLat = (f1.lat - f0.lat) * 110574;
          const dLng = (f1.lng - f0.lng) * 111320 * 0.974;
          arcM = Math.hypot(dLng, dLat);
        }
        const realMs = arcM / dt;
        if (realMs < 1.5) continue;
        const dispMs = tr.v || 0;
        if (tr.isStopped || tr.isParkedAge) continue;
        out.push({ id: tr.id, route: tr.route, realKmh: realMs * 3.6, dispKmh: dispMs * 3.6, ratio: dispMs / realMs, zeroV: dispMs < 0.2 });
      }
      return out;
    });
    samples.push(...snap);
  }

  const movingRatios = samples.filter(s => !s.zeroV).map(s => s.ratio).sort((a, b) => a - b);
  const ratios = movingRatios.length ? movingRatios : samples.map(s => s.ratio).sort((a, b) => a - b);
  const pct = p => ratios.length ? Number(ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * p))].toFixed(2)) : 0;
  const hist = { '<0.5': 0, '0.5-0.9': 0, '0.9-1.1': 0, '1.1-1.3': 0, '1.3-1.5': 0, '>1.5': 0 };
  for (const r of ratios) {
    if (r < 0.5) hist['<0.5']++;
    else if (r < 0.9) hist['0.5-0.9']++;
    else if (r <= 1.1) hist['0.9-1.1']++;
    else if (r <= 1.3) hist['1.1-1.3']++;
    else if (r <= 1.5) hist['1.3-1.5']++;
    else hist['>1.5']++;
  }
  console.log(JSON.stringify({
    samples: samples.length,
    movingSamples: movingRatios.length,
    zeroVCount: samples.filter(s => s.zeroV).length,
    ratioP50: pct(0.5),
    ratioP90: pct(0.9),
    over1_3xCount: movingRatios.filter(r => r > 1.3).length,
    over1_5xCount: movingRatios.filter(r => r > 1.5).length,
    histogram: hist,
    sampleOver1_5: samples.filter(s => !s.zeroV && s.ratio > 1.5).slice(0, 5)
  }, null, 2));
} finally {
  await browser.close();
}
