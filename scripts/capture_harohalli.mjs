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
const OUT_DIR = 'C:/Users/akars/.gemini/antigravity/brain/45e9349f-5694-46e4-847c-b9a2812a9274';

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 30000 });

  await page.evaluate(() => {
    window.radarMap.map.jumpTo({ center: [77.4765, 12.6932], zoom: 12.5 });
  });
  await sleep(3000);
  await page.screenshot({ path: `${OUT_DIR}/harohalli_all_dark.png` });

  // Switch to Express
  await page.click('button[data-filter="express"]');
  await sleep(2000);
  await page.screenshot({ path: `${OUT_DIR}/harohalli_express_dark.png` });

  // Switch to Light theme
  await page.click('#rail-theme');
  await sleep(2500);
  await page.screenshot({ path: `${OUT_DIR}/harohalli_express_light.png` });

  // Switch back to All in Light theme
  await page.click('button[data-filter="all"]');
  await sleep(2000);
  await page.screenshot({ path: `${OUT_DIR}/harohalli_all_light.png` });

  console.log('Harohalli screenshots saved.');
} finally {
  await browser.close();
}
