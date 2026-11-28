import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

function findChrome() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  return candidates.find(p => fs.existsSync(p));
}

const BASE_API = 'http://127.0.0.1:3001';
const BASE_UI = 'http://127.0.0.1:5173';
const SCREENSHOT_PATH = 'C:/Users/akars/.gemini/antigravity/brain/45e9349f-5694-46e4-847c-b9a2812a9274/smoke_z15_roads.png';

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function main() {
  const start = Date.now();
  let health = null;
  let busesData = null;

  // Wait up to 75s for backend readiness and live buses
  while (Date.now() - start < 75000) {
    try {
      const hRes = await fetch(`${BASE_API}/health`);
      if (hRes.ok) {
        health = await hRes.json();
        if ((health.busesRendered || 0) >= 100 && (health.pollCount || 0) >= 20) {
          break;
        }
      }
    } catch {}
    await sleep(3000);
  }

  if (!health) {
    console.error('SMOKE FAIL: /health unreachable within 75s');
    process.exit(1);
  }

  const bRes = await fetch(`${BASE_API}/api/buses`);
  if (!bRes.ok) {
    console.error(`SMOKE FAIL: /api/buses returned ${bRes.status}`);
    process.exit(1);
  }
  busesData = await bRes.json();
  const buses = Array.isArray(busesData.buses) ? busesData.buses : [];
  const total = buses.length;

  // Tuple indices from backend/busRadar.js getCompactBuses:
  // 3: lat, 4: lng, 8: nextStop, 15: direction, 19: isSnapped, 22: dirUnclear
  const snappedCount = buses.filter(b => b[19] === 1).length;
  const withDirCount = buses.filter(b => b[22] !== 1 && (b[15] === 'UP' || b[15] === 'DOWN')).length;
  const withNextStopCount = buses.filter(b => Boolean(b[8] && String(b[8]).trim().length > 0)).length;

  const liveCount = health.busesRendered || busesData.liveCount || total;
  const snappedPct = total > 0 ? Number(((snappedCount / total) * 100).toFixed(1)) : 0;
  const withDirectionPct = total > 0 ? Number(((withDirCount / total) * 100).toFixed(1)) : 0;
  const withNextStopPct = total > 0 ? Number(((withNextStopCount / total) * 100).toFixed(1)) : 0;
  const reqPerSec = Number(health.requestsPerSec || 0);
  const emptyShare1m = Number(health.emptyShare1m || 0);

  // Pick a dense cluster center for z15 screenshot (fallback: Majestic 12.9767, 77.5713)
  let centerLat = 12.9767;
  let centerLng = 77.5713;
  const snappedBuses = buses.filter(b => b[19] === 1 && Number.isFinite(b[3]) && Number.isFinite(b[4]));
  if (snappedBuses.length > 0) {
    // Prefer a bus near central Bengaluru
    const central = snappedBuses.find(b => b[3] > 12.95 && b[3] < 12.99 && b[4] > 77.56 && b[4] < 77.62) || snappedBuses[0];
    centerLat = central[3];
    centerLng = central[4];
  }

  const executablePath = findChrome();
  if (!executablePath) {
    console.error('SMOKE FAIL: Chrome/Edge executable not found');
    process.exit(1);
  }
  const browser = await puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  let uiCheck = { mapLoaded: false, chipText: '' };
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(BASE_UI, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.radarMap?.map), { timeout: 20000 }).catch(() => {});
    await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 50, { timeout: 25000 }).catch(() => {});
    await page.evaluate(({ lat, lng }) => {
      if (window.radarMap?.map) {
        window.radarMap.map.jumpTo({ center: [lng, lat], zoom: 15 });
      }
    }, { lat: centerLat, lng: centerLng });
    await sleep(4500);
    await page.screenshot({ path: SCREENSHOT_PATH });
    uiCheck = await page.evaluate(() => ({
      mapLoaded: Boolean(window.radarMap?.map),
      renderedTracks: window.radarMap?.interpolator?.busTracks?.size || 0,
      chipText: document.querySelector('#status-line, .status-line, #fleet-summary, #update-timer')?.textContent?.trim() || ''
    }));
  } finally {
    await browser.close();
  }

  const summary = {
    liveCount,
    totalReturned: total,
    snappedPct,
    withDirectionPct,
    withNextStopPct,
    reqPerSec,
    emptyShare1m,
    circuitState: health.circuitState,
    polylineCacheSize: health.polylineCacheSize,
    roadMatchStats: health.roadMatchStats || null,
    screenshot: SCREENSHOT_PATH,
    uiCheck
  };

  console.log(JSON.stringify(summary, null, 2));

  if (liveCount <= 0 || snappedPct <= 0 || withDirectionPct <= 0 || withNextStopPct <= 0 || reqPerSec <= 0) {
    console.error('SMOKE FAIL: one or more required metrics is zero');
    process.exit(1);
  }
}

main().catch(err => {
  console.error('SMOKE ERROR:', err);
  process.exit(1);
});
