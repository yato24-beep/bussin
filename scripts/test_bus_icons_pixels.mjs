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
  const page = await browser.newPage();
  await stubGoogleMaps(page);
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.mapProvider) && (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 25000 });

  const results = [];
  for (const z of [10, 12, 15]) {
    await page.evaluate((zoom) => {
      window.radarMap.map.jumpTo({ center: [77.575, 12.976], zoom });
    }, z);
    await sleep(3500);
    const screenPath = `docs/screens/item5_z${z}.png`;
    await page.screenshot({ path: screenPath });

    const check = await page.evaluate(() => {
      const layers = window.radarMap.overlay?.props?.layers?.map(l => ({ id: l.id, count: l.props?.data?.length || 0 })) || [];
      const inView = window.radarMap.declutterStats?.inView || 0;
      const drawn = window.radarMap.declutterStats?.drawn || 0;
      return { provider: window.mapProvider, zoom: window.radarMap.map.getZoom(), inView, drawn, layers };
    });

    const b64 = fs.readFileSync(screenPath).toString('base64');
    const px = await page.evaluate(async (pngB64) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + pngB64;
      await new Promise(r => { img.onload = r; });
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(200, 240, img.width - 260, img.height - 320).data;
      let stdBlue = 0, acGreen = 0, expOrange = 0, fdrPurple = 0, whiteBadge = 0;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (Math.abs(r - 37) < 30 && Math.abs(g - 99) < 30 && Math.abs(b - 235) < 30) stdBlue++;
        else if (Math.abs(r - 21) < 30 && Math.abs(g - 128) < 30 && Math.abs(b - 61) < 30) acGreen++;
        else if (Math.abs(r - 234) < 30 && Math.abs(g - 88) < 30 && Math.abs(b - 12) < 30) expOrange++;
        else if (Math.abs(r - 124) < 30 && Math.abs(g - 58) < 30 && Math.abs(b - 237) < 30) fdrPurple++;
        else if (r > 240 && g > 240 && b > 240) whiteBadge++;
      }
      return { stdBlue, acGreen, expOrange, fdrPurple, whiteBadge };
    }, b64);

    const badgesLayer = check.layers.find(l => l.id === 'bus-badges');
    const pillsLayer = check.layers.find(l => l.id === 'bus-pills');
    if (check.provider === 'google') {
      assert(badgesLayer && badgesLayer.count > 0, `bus-badges missing at zoom ${z}`);
      assert(pillsLayer && pillsLayer.count > 0, `bus-pills missing at zoom ${z}`);
    } else {
      assert(check.drawn > 0, `No buses drawn on MapLibre at zoom ${z}`);
    }
    assert(px.stdBlue + px.acGreen + px.expOrange + px.fdrPurple > 500, `Insufficient pill pixels at zoom ${z}: ${JSON.stringify(px)}`);
    assert(px.whiteBadge > 200, `Insufficient white badge pixels at zoom ${z}: ${px.whiteBadge}`);
    results.push({ z, check, pixels: px });
  }

  console.log(JSON.stringify({ results, pass: true }, null, 2));
} finally {
  await browser.close();
}
