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
  // 1. Blocked Google -> automatic fallback within 8s -> non-blank tiles & drawn buses
  const p2 = await browser.newPage();
  await p2.setViewport({ width: 1280, height: 800 });
  await stubGoogleMaps(p2);
  const t0 = Date.now();
  await p2.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p2.waitForFunction(() => window.mapProvider === 'maplibre' && (window.radarMap?.declutterStats?.drawn || 0) > 0, { timeout: 15000 });
  const fallbackMs = Date.now() - t0;
  await sleep(2000);
  await p2.screenshot({ path: 'docs/screens/basemap_fallback.png' });
  const tilePixels = await checkNonBlankTiles(p2, 'docs/screens/basemap_fallback.png');
  const fallbackRes = await p2.evaluate(() => ({
    provider: window.mapProvider,
    badge: document.getElementById('basemap-badge')?.textContent?.trim() || '',
    tooltip: document.getElementById('basemap-badge')?.title || '',
    notice: document.getElementById('backup-map-notice')?.textContent?.trim() || '',
    drawn: window.radarMap?.declutterStats?.drawn || 0
  }));

  // Verify "Try Google again" button exists in badge menu
  await p2.click('#basemap-badge');
  await p2.waitForSelector('#btn-retry-google', { visible: true, timeout: 3000 });
  const retryText = await p2.evaluate(() => document.getElementById('btn-retry-google')?.textContent?.trim() || '');
  await p2.close();

  assert.strictEqual(fallbackRes.provider, 'maplibre');
  assert(fallbackMs <= 8000, `Expected fallback <= 8000ms, got ${fallbackMs}ms`);
  assert(fallbackRes.badge === 'OpenFreeMap' || fallbackRes.badge === 'CARTO');
  assert(fallbackRes.tooltip.includes('Fallback reason:'));
  assert.strictEqual(retryText, 'Try Google again');
  assert(tilePixels.distinctBuckets >= 12 && tilePixels.nonBaseRatio >= 0.08);

  console.log(JSON.stringify({ fallbackMs, fallbackRes, retryText, tilePixels, pass: true }, null, 2));
} finally {
  await browser.close();
}
