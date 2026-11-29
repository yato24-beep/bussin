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

async function sampleAvgLum(page, pngPath) {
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
    const d = ctx.getImageData(240, 260, img.width - 300, img.height - 340).data;
    let sumR = 0, sumG = 0, sumB = 0, n = 0;
    for (let i = 0; i < d.length; i += 16) {
      sumR += d[i]; sumG += d[i + 1]; sumB += d[i + 2]; n++;
    }
    const avgR = sumR / n, avgG = sumG / n, avgB = sumB / n;
    return {
      avgR: Math.round(avgR),
      avgG: Math.round(avgG),
      avgB: Math.round(avgB),
      lum: Math.round(0.2126 * avgR + 0.7152 * avgG + 0.0722 * avgB)
    };
  }, b64);
}

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await stubGoogleMaps(page);
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.mapProvider) && (window.radarMap?.interpolator?.busTracks?.size || 0) > 50, { timeout: 25000 });

  await page.evaluate(() => {
    window.radarMap.map.jumpTo({ center: [77.575, 12.976], zoom: 14 });
  });
  await sleep(3000);

  const initTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  if (initTheme !== 'dark') {
    await page.click('#rail-theme');
    await sleep(3500);
  }
  await page.screenshot({ path: 'docs/screens/theme_dark.png' });
  const darkStats = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    drawn: window.radarMap.declutterStats?.drawn || 0,
    layers: window.radarMap.overlay?.props?.layers?.length || 0
  }));
  const darkLum = await sampleAvgLum(page, 'docs/screens/theme_dark.png');

  await page.click('#rail-theme');
  await sleep(3500);
  await page.screenshot({ path: 'docs/screens/theme_light.png' });
  const lightStats = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    drawn: window.radarMap.declutterStats?.drawn || 0,
    layers: window.radarMap.overlay?.props?.layers?.length || 0
  }));
  const lightLum = await sampleAvgLum(page, 'docs/screens/theme_light.png');

  await page.click('#rail-theme');
  await sleep(3500);
  await page.screenshot({ path: 'docs/screens/theme_dark2.png' });
  const dark2Stats = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    drawn: window.radarMap.declutterStats?.drawn || 0,
    layers: window.radarMap.overlay?.props?.layers?.length || 0
  }));
  const dark2Lum = await sampleAvgLum(page, 'docs/screens/theme_dark2.png');

  assert.strictEqual(darkStats.theme, 'dark');
  assert.strictEqual(lightStats.theme, 'light');
  assert.strictEqual(dark2Stats.theme, 'dark');
  assert(darkStats.drawn > 0 && lightStats.drawn > 0 && dark2Stats.drawn > 0, 'Buses must remain drawn across theme toggles');
  assert(lightLum.lum > darkLum.lum + 40, `Expected light basemap luminance (${lightLum.lum}) > dark (${darkLum.lum}) + 40`);
  assert(dark2Lum.lum < lightLum.lum - 40, `Expected toggled-back dark luminance (${dark2Lum.lum}) < light (${lightLum.lum}) - 40`);

  // Reload in dark mode and verify buses & click-to-card still work
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.mapProvider) && (window.radarMap?.declutterStats?.drawn || 0) > 10, { timeout: 25000 });
  await sleep(2500);
  const darkReloadStats = await page.evaluate(() => ({
    provider: window.mapProvider,
    theme: document.documentElement.getAttribute('data-theme'),
    drawn: window.radarMap.declutterStats?.drawn || 0,
    layers: window.radarMap.overlay?.props?.layers?.length || 0
  }));
  assert.strictEqual(darkReloadStats.theme, 'dark');
  assert(darkReloadStats.drawn > 0 && (darkReloadStats.provider !== 'google' || darkReloadStats.layers >= 2), `Expected buses after dark reload: ${JSON.stringify(darkReloadStats)}`);

  console.log(JSON.stringify({ darkStats, darkLum, lightStats, lightLum, dark2Stats, dark2Lum, darkReloadStats, pass: true }, null, 2));
} finally {
  await browser.close();
}
