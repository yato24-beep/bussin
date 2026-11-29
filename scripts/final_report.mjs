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

// Wait up to 45s for backend readiness
let health = null;
const t0 = Date.now();
while (Date.now() - t0 < 45000) {
  try {
    const h = await (await fetch('http://127.0.0.1:3001/health')).json();
    health = h;
    if ((h.pollCount || 0) >= 60 && (h.activeBuses || 0) >= 100) break;
  } catch {}
  await sleep(3000);
}

const apiBuses = await (await fetch('http://127.0.0.1:3001/api/buses')).json();
const buses = apiBuses.buses || [];
const nonParked = buses.filter(b => b[27] !== 1);
const totalNP = nonParked.length || 1;
const pct = n => Number(((n / totalNP) * 100).toFixed(1));

const withDirPct = pct(nonParked.filter(b => b[22] !== 1 && (b[15] === 'UP' || b[15] === 'DOWN')).length);
const withNextStopPct = pct(nonParked.filter(b => Boolean(b[8] && String(b[8]).trim())).length);
const withEtaPct = pct(nonParked.filter(b => Boolean(b[9] && String(b[9]).trim())).length);

// Planner checks: HSR Layout -> Jain University & Banashankari -> Kanakapura
const plannerResults = {};
for (const [label, fromQ, toQ] of [
  ['HSR Layout -> Jain University', 'HSR Layout', 'Jain University'],
  ['Banashankari -> Kanakapura', 'Banashankari', 'Kanakapura']
]) {
  try {
    const fStops = await (await fetch(`http://127.0.0.1:3001/api/stops?q=${encodeURIComponent(fromQ)}`)).json();
    const tStops = await (await fetch(`http://127.0.0.1:3001/api/stops?q=${encodeURIComponent(toQ)}`)).json();
    const fs0 = fStops?.[0] || fStops?.stops?.[0];
    const ts0 = tStops?.[0] || tStops?.stops?.[0];
    if (fs0 && ts0) {
      const p = await (await fetch(`http://127.0.0.1:3001/api/directions?from=${fs0.id}&to=${ts0.id}`)).json();
      const opt0 = p?.options?.[0];
      plannerResults[label] = opt0
        ? {
            totalMin: opt0.totalMin,
            transfers: opt0.transfers,
            legs: (opt0.legs || []).map(l => ({
              type: l.type,
              routeNo: l.routeNo,
              waitMin: l.waitMin ?? 0,
              rideMin: l.rideMin ?? l.durationMin ?? l.walkMin ?? 0,
              distanceKm: l.distanceKm ?? null,
              scheduleType: l.scheduleType || 'walk'
            }))
          }
        : { options: 0, error: p?.error || 'no path' };
    }
  } catch (e) {
    plannerResults[label] = { error: e.message };
  }
}

// Browser checks: our UI only (never call or fetch the reference site)
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
let ui = {};
try {
  const ourPage = await browser.newPage();
  await ourPage.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await ourPage.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 50, { timeout: 20000 }).catch(() => {});
  await sleep(3000);
  ui = await ourPage.evaluate(() => ({
    allChip: document.getElementById('count-all')?.textContent?.trim() || '',
    statusLabel: document.getElementById('status-label')?.textContent?.trim() || '',
    delayedChip: document.getElementById('count-delayed')?.textContent?.trim() || '',
    parkedChip: document.getElementById('count-parked')?.textContent?.trim() || '',
    tracks: window.radarMap?.interpolator?.busTracks?.size || 0,
    drawnBuses: window.radarMap?.declutterStats?.drawn || 0
  }));
} finally {
  await browser.close();
}

console.log(JSON.stringify({
  sourceAStatus: 'DISABLED (Chalo Terms of Use prohibit third-party website/networked reuse)',
  counts: {
    live: health?.liveBuses,
    delayed: health?.delayedBuses,
    parked: health?.parkedBuses,
    headlineTotal: health?.activeBuses,
    apiBusesAll: apiBuses?.counts?.all,
    rssMB: health?.memory?.rssMB,
    heapUsedMB: health?.memory?.heapUsedMB,
    externalMB: health?.memory?.externalMB,
    arrayBuffersMB: health?.memory?.arrayBuffersMB
  },
  rates: {
    requestsPerMin: Math.round((health?.requestsPerSec || 0) * 60),
    currentRate: health?.currentRate,
    lastCleanRate: health?.lastCleanRate,
    emptyShare1m: health?.emptyShare1m,
    circuitState: health?.circuitState,
    activeConcurrency: health?.activeConcurrency,
    latencyP50Ms: health?.latencyP50Ms,
    latencyP95Ms: health?.latencyP95Ms,
    routePollP50Sec: health?.routePollP50Sec,
    routePollP95Sec: health?.routePollP95Sec,
    newFixesPerSec: health?.newFixesPerSec
  },
  perf: {
    eventLoopDelayMs: health?.eventLoopDelayMs,
    apiBusesGzipBytes: health?.apiBusesGzipBytes
  },
  fieldCoveragePct: { withDirPct, withNextStopPct, withEtaPct },
  roadMatchStats: health?.roadMatchStats,
  ageBuckets: health?.funnel?.ageBuckets,
  plannerResults,
  ui
}, null, 2));
