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
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.mapProvider) && (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 25000 });

  // Jump to dense central Bengaluru (Majestic / Silk Board) at zoom 14
  await page.evaluate(() => {
    window.radarMap.map.jumpTo({ center: [77.575, 12.976], zoom: 14 });
  });
  await sleep(4500);

  await page.screenshot({ path: 'docs/screens/item1_z14.png' });

  // Inspect layer counts & pixel colours on the rendered viewport (excluding header/sidebar)
  const check = await page.evaluate(async () => {
    const layers = window.radarMap.overlay?.props?.layers?.map(l => ({ id: l.id, count: l.props?.data?.length || 0 })) || [];
    const inView = window.radarMap.declutterStats?.inView || 0;
    const drawn = window.radarMap.declutterStats?.drawn || 0;
    return { provider: window.mapProvider, zoom: window.radarMap.map.getZoom(), inView, drawn, layers };
  });

  // Pixel check on the saved screenshot PNG using an offscreen canvas in Puppeteer
  const b64 = fs.readFileSync('docs/screens/item1_z14.png').toString('base64');
  const px = await page.evaluate(async (pngB64) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + pngB64;
    await new Promise(r => { img.onload = r; });
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    // Sample central map area (avoid top header y < 220 and left sidebar x < 160)
    const d = ctx.getImageData(200, 240, img.width - 260, img.height - 320).data;
    let stdBlue = 0, acGreen = 0, expOrange = 0, fdrPurple = 0, whiteBadge = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      if (Math.abs(r - 47) < 25 && Math.abs(g - 95) < 25 && Math.abs(b - 208) < 25) stdBlue++;
      else if (Math.abs(r - 21) < 25 && Math.abs(g - 122) < 25 && Math.abs(b - 75) < 25) acGreen++;
      else if (Math.abs(r - 201) < 25 && Math.abs(g - 70) < 25 && Math.abs(b - 5) < 25) expOrange++;
      else if (Math.abs(r - 122) < 25 && Math.abs(g - 79) < 25 && Math.abs(b - 214) < 25) fdrPurple++;
      else if (r > 240 && g > 240 && b > 240) whiteBadge++;
    }
    return { stdBlue, acGreen, expOrange, fdrPurple, whiteBadge };
  }, b64);

  const badgesLayer = check.layers.find(l => l.id === 'bus-badges');
  const pillsLayer = check.layers.find(l => l.id === 'bus-pills');
  assert(badgesLayer && badgesLayer.count > 0, 'bus-badges layer missing or empty at zoom 14');
  assert(pillsLayer && pillsLayer.count > 0, 'bus-pills layer missing or empty at zoom 14');
  assert(Math.abs(badgesLayer.count - check.inView) <= check.inView * 0.15, 'Badge count not within 15% of in-view buses');
  assert(px.stdBlue + px.acGreen + px.expOrange + px.fdrPurple > 500, `Insufficient pill-colour pixels (${JSON.stringify(px)})`);
  assert(px.whiteBadge > 200, `Insufficient white circular badge pixels (${px.whiteBadge})`);

  console.log(JSON.stringify({ check, pixels: px, pass: true }, null, 2));
} finally {
  await browser.close();
}
