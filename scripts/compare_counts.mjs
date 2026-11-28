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
  // 1. Open our UI and reference site in the same minute
  const ourPage = await browser.newPage();
  const refPage = await browser.newPage();

  await Promise.all([
    ourPage.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 }),
    refPage.goto('https://bengalurubus.one', { waitUntil: 'domcontentloaded', timeout: 30000 })
  ]);

  // Wait for reference's "All <N>" chip to populate
  await refPage.waitForFunction(() => /All\s*[\d,]+/i.test(document.body.innerText), { timeout: 25000 }).catch(() => {});
  await ourPage.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 25000 }).catch(() => {});
  await sleep(3000);

  const [health, apiBuses, ourChip, refInfo] = await Promise.all([
    fetch('http://127.0.0.1:3001/health').then(r => r.json()),
    fetch('http://127.0.0.1:3001/api/buses').then(r => r.json()),
    ourPage.evaluate(() => {
      const allBtn = Array.from(document.querySelectorAll('button, .filter-chip')).find(el => /All\s*\d+/i.test(el.textContent));
      return allBtn ? allBtn.textContent.trim() : '';
    }),
    refPage.evaluate(() => {
      const txt = document.body.innerText;
      const m = txt.match(/All\s*([\d,]+)/i);
      const routeLabels = Array.from(new Set(
        Array.from(document.querySelectorAll('button, span, div'))
          .map(el => el.textContent?.trim())
          .filter(t => t && t.length <= 16 && /^[A-Z0-9\-]+$/.test(t) && /\d/.test(t))
      ));
      return {
        allChip: m ? m[0] : null,
        allNum: m ? Number(m[1].replace(/,/g, '')) : null,
        routeLabels: routeLabels.slice(0, 200)
      };
    })
  ]);

  const polled3mSet = new Set(health.polled3mRouteNos || []);
  const unpolledRefRoutes = refInfo.routeLabels.filter(r => !polled3mSet.has(r.toUpperCase()));

  const cb = health.countBreakdown || {};
  const diffs = Object.entries(cb).map(([k, v]) => ({ def: k, count: v, diffFromRef: refInfo.allNum !== null ? v - refInfo.allNum : null }));
  diffs.sort((a, b) => Math.abs(a.diffFromRef ?? 9999) - Math.abs(b.diffFromRef ?? 9999));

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
    ourAllChip: ourChip,
    refAllChip: refInfo.allChip,
    refAllNum: refInfo.allNum,
    closestDefinition: diffs[0] || null,
    refVisibleRoutesCount: refInfo.routeLabels.length,
    unpolledInLast3mCount: unpolledRefRoutes.length,
    unpolledInLast3mSample: unpolledRefRoutes.slice(0, 20)
  }, null, 2));
} finally {
  await browser.close();
}
