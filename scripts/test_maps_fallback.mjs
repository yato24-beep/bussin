import assert from 'assert';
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

async function checkNonBlankTiles(page, pngPath) {
  const b64 = fs.readFileSync(pngPath).toString('base64');
  return page.evaluate(async (pngB64) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + pngB64;
    await new Promise(r => { img.onload = r; });
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(240, 240, img.width - 300, img.height - 320).data;
    const buckets = new Set();
    let nonBase = 0, total = 0;
    const r0 = d[0], g0 = d[1], b0 = d[2];
    for (let i = 0; i < d.length; i += 16) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (Math.abs(r - r0) + Math.abs(g - g0) + Math.abs(b - b0) > 18) nonBase++;
      total++;
    }
    return { distinctBuckets: buckets.size, nonBaseRatio: Number((nonBase / total).toFixed(3)) };
  }, b64);
}

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });

try {
  // 1. Primary CARTO basemap + live bus motion check
  const p1 = await browser.newPage();
  await p1.setViewport({ width: 1280, height: 800 });
  await p1.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p1.waitForFunction(() => (window.radarMap?.declutterStats?.drawn || 0) > 10, { timeout: 25000 });
  await sleep(2500);
  await p1.screenshot({ path: 'docs/screens/carto_primary.png' });

  const pos0 = await p1.evaluate(() => {
    const m = {};
    for (const tr of window.radarMap.interpolator.busTracks.values()) {
      m[tr.id] = { lat: tr.lat, lng: tr.lng, v: tr.v, isStopped: tr.isStopped };
    }
    return m;
  });
  await sleep(4000);
  const movedStats = await p1.evaluate((before) => {
    let moved = 0, checked = 0;
    for (const tr of window.radarMap.interpolator.busTracks.values()) {
      const b = before[tr.id];
      if (!b) continue;
      checked++;
      const d = Math.hypot((tr.lat - b.lat) * 111000, (tr.lng - b.lng) * 108000);
      if (d > 1.5) moved++;
    }
    return {
      badge: document.getElementById('basemap-badge')?.textContent?.trim() || '',
      drawn: window.radarMap?.declutterStats?.drawn || 0,
      checked,
      moved
    };
  }, pos0);
  const cartoTiles = await checkNonBlankTiles(p1, 'docs/screens/carto_primary.png');
  await p1.close();

  assert.strictEqual(movedStats.badge, 'CARTO', `Expected CARTO badge, got ${movedStats.badge}`);
  assert(movedStats.drawn > 0, 'Expected drawn buses on CARTO');
  assert(movedStats.moved > 5, `Expected live buses to move smoothly over 4s, got moved=${movedStats.moved}/${movedStats.checked}`);
  assert(cartoTiles.distinctBuckets >= 12 && cartoTiles.nonBaseRatio >= 0.08, `CARTO basemap appears blank: ${JSON.stringify(cartoTiles)}`);

  // 2. CARTO style/tiles failing -> automatic fallback to OpenFreeMap
  const p2 = await browser.newPage();
  await p2.setViewport({ width: 1280, height: 800 });
  await p2.setRequestInterception(true);
  p2.on('request', req => {
    if (req.url().includes('/api/map/carto/')) return req.abort();
    return req.continue();
  });
  await p2.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p2.waitForFunction(() => document.getElementById('basemap-badge')?.textContent?.trim() === 'OpenFreeMap' && (window.radarMap?.declutterStats?.drawn || 0) > 0, { timeout: 20000 });
  await sleep(2000);
  await p2.screenshot({ path: 'docs/screens/ofm_fallback.png' });
  const ofmTiles = await checkNonBlankTiles(p2, 'docs/screens/ofm_fallback.png');
  const ofmBadge = await p2.evaluate(() => document.getElementById('basemap-badge')?.textContent?.trim() || '');
  await p2.close();

  assert.strictEqual(ofmBadge, 'OpenFreeMap');
  assert(ofmTiles.distinctBuckets >= 12 && ofmTiles.nonBaseRatio >= 0.08, `OpenFreeMap basemap appears blank: ${JSON.stringify(ofmTiles)}`);

  console.log(JSON.stringify({ movedStats, cartoTiles, ofmBadge, ofmTiles, pass: true }, null, 2));
} finally {
  await browser.close();
}
