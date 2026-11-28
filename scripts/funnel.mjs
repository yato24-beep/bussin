import fs from 'fs';
import { createRequire } from 'module';
import { bmtc } from '../backend/bmtcClient.js';
import { routeStore } from '../backend/routeStore.js';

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

routeStore.loadFromDisk();

// A. Compare catalog vs GetAllRouteList
const allListRes = await bmtc.post('GetAllRouteList', {}).catch(() => ({ data: [] }));
const allList = allListRes?.data || [];
const missingNos = [];
for (const r of allList) {
  const no = String(r.routeno || '').replace(/\s+(UP|DOWN)$/i, '').trim().toUpperCase();
  if (no && !routeStore.routesByNo.has(no)) missingNos.push({ routeid: r.routeid, routeno: r.routeno });
}

// Wait for one pass (up to 180s or routesPolled >= 2500)
const t0 = Date.now();
let health = null;
while (Date.now() - t0 < 180000) {
  try {
    const h = await (await fetch('http://127.0.0.1:3001/health')).json();
    health = h;
    if ((h.funnel?.routesPolled || 0) >= 2500) break;
  } catch {}
  await sleep(5000);
}

const apiBuses = await (await fetch('http://127.0.0.1:3001/api/buses')).json();
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
let refAllChip = null;
let refAllNum = null;
let ourAllChip = '';
try {
  const ourPage = await browser.newPage();
  const refPage = await browser.newPage();
  await Promise.all([
    ourPage.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 }),
    refPage.goto('https://bengalurubus.one', { waitUntil: 'domcontentloaded', timeout: 30000 })
  ]);
  await refPage.waitForFunction(() => /All\s*[\d,]+/i.test(document.body.innerText), { timeout: 25000 }).catch(() => {});
  await ourPage.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 50, { timeout: 20000 }).catch(() => {});
  await sleep(2000);
  ourAllChip = await ourPage.evaluate(() => {
    const el = Array.from(document.querySelectorAll('button, .filter-chip')).find(e => /All\s*\d+/i.test(e.textContent));
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  const refRes = await refPage.evaluate(() => {
    const m = document.body.innerText.match(/All\s*([\d,]+)/i);
    return m ? { chip: m[0].replace(/\s+/g, ' ').trim(), num: Number(m[1].replace(/,/g, '')) } : { chip: null, num: null };
  });
  refAllChip = refRes.chip;
  refAllNum = refRes.num;
} finally {
  await browser.close();
}

const f = health?.funnel || {};
console.log(JSON.stringify({
  A_catalogVsGetAllRouteList: {
    ourCatalogRoutes: routeStore.routes.size,
    getAllRouteListEntries: allList.length,
    missingEntriesCount: missingNos.length,
    missingSample: missingNos.slice(0, 15)
  },
  B_routesPolled: {
    polled: f.routesPolled,
    success: f.routesSuccess,
    dataNotFound: f.routesDataNotFound,
    failed: f.routesFailed
  },
  C_vehiclesReturned: {
    rawUpSum: f.rawUpSum,
    rawDownSum: f.rawDownSum,
    rawTotalSum: f.rawTotalSum,
    distinctVehicleIds: f.distinctVehicleIds,
    distinctPlates: f.distinctPlates
  },
  D_vehicleBreakdown: {
    dupPlate2Routes: f.dupPlate2Routes,
    ageBuckets: f.ageBuckets,
    tripPositionCounts: f.tpCounts
  },
  E_droppedBeforeStore: f.drops,
  F_storeAndApi: {
    storeSize: health?.storeSize,
    seenLast10m: f.seenLast10m,
    cleanupDropped: f.cleanupDropped,
    apiBusesLength: (apiBuses.buses || []).length,
    apiBusesLiveCount: apiBuses.liveCount,
    healthActiveBuses: health?.activeBuses,
    ourAllChip,
    refAllChip,
    refAllNum
  }
}, null, 2));
