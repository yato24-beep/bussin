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
  const ourPage = await browser.newPage();
  await ourPage.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await ourPage.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 25000 }).catch(() => {});
  await sleep(3000);

  const [health, apiBuses, ourChip] = await Promise.all([
    fetch('http://127.0.0.1:3001/health').then(r => r.json()),
    fetch('http://127.0.0.1:3001/api/buses').then(r => r.json()),
    ourPage.evaluate(() => {
      const allBtn = Array.from(document.querySelectorAll('button, .filter-chip')).find(el => /All\s*\d+/i.test(el.textContent));
      return allBtn ? allBtn.textContent.trim() : '';
    })
  ]);

  const cb = health.countBreakdown || {};
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    reqPerSec: health.requestsPerSec,
    currentRate: health.currentRate,
    lastCleanRate: health.lastCleanRate,
    coverage10m: health.coverage10m,
    backedOffRoutes: health.backedOffRoutesCount,
    cooldown60sAffectedCount: health.cooldown60sAffectedCount,
    breakdown: cb,
    apiBusesLength: (apiBuses.buses || []).length,
    apiBusesLiveCount: apiBuses.liveCount,
    ourAllChip: ourChip
  }, null, 2));
} finally {
  await browser.close();
}
