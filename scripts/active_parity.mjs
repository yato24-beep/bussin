import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { parseBmtcTimestamp } from '../backend/timeUtils.js';

const require = createRequire(import.meta.url);
const { Pool } = require('../backend/node_modules/undici');
const puppeteer = require('puppeteer-core');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'backend', 'data');
const API = 'http://127.0.0.1:3001';
const FRONTEND = 'http://127.0.0.1:4173';

function findChrome() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].find(p => fs.existsSync(p));
}

function inBbox(lat, lng, [minLng, minLat, maxLng, maxLat]) {
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    lng >= minLng && lng <= maxLng && lat >= minLat && lat <= maxLat;
}

const AREAS = {
  centralBengaluru: [77.55, 12.93, 77.64, 13.01],
  harohalli: [77.42, 12.64, 77.52, 12.74]
};

async function main() {
  const apiStart = await fetch(`${API}/api/buses`).then(r => r.json());
  const lastActiveFile = path.join(DATA_DIR, 'route_last_active.json');
  const nowStart = Date.now();
  let activeRouteIds = [];
  if (fs.existsSync(lastActiveFile)) {
    const raw = JSON.parse(fs.readFileSync(lastActiveFile, 'utf8'));
    for (const [k, v] of Object.entries(raw)) {
      if (nowStart - Number(v) <= 1800000) activeRouteIds.push(Number(k));
    }
  }
  if (activeRouteIds.length === 0) {
    // Fallback: unique routeParentIds from /api/buses
    activeRouteIds = Array.from(new Set((apiStart.buses || []).map(b => Number(b[14])).filter(Boolean)));
  }

  console.log(`Active-route parity sweep: ${activeRouteIds.length} active routes (last 30m)`);

  const pool = new Pool('https://bmtcmobileapi.karnataka.gov.in', { connections: 8, pipelining: 1 });
  let tokens = 15, lastRefill = Date.now();
  const acquire = async () => {
    while (true) {
      const now = Date.now();
      tokens = Math.min(15, tokens + ((now - lastRefill) / 1000) * 15);
      lastRefill = now;
      if (tokens >= 1) { tokens -= 1; return; }
      await new Promise(r => setTimeout(r, 25));
    }
  };

  const t0 = Date.now();
  const rawByVid = new Map();
  let idx = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (true) {
      const i = idx++;
      if (i >= activeRouteIds.length) return;
      const rid = activeRouteIds[i];
      await acquire();
      try {
        const { statusCode, body } = await pool.request({
          path: '/WebAPI/SearchByRouteDetails_v4',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'lan': 'en', 'deviceType': 'WEB', 'User-Agent': 'bussin/2.0 (community transit tracker)' },
          body: JSON.stringify({ routeid: rid, servicetypeid: 0 })
        });
        if (statusCode >= 200 && statusCode < 300) {
          const j = await body.json();
          for (const item of [...(j?.up?.mapData || []), ...(j?.down?.mapData || [])]) {
            const vid = Number(item.vehicleid || 0);
            if (!vid) continue;
            const lat = parseFloat(item.centerlat ?? item.currlatitude ?? item.latitude);
            const lng = parseFloat(item.centerlong ?? item.currlongitude ?? item.longitude);
            const ts = item.lastrefreshon ? parseBmtcTimestamp(item.lastrefreshon) : NaN;
            const prev = rawByVid.get(vid);
            if (!prev || (!isNaN(ts) && ts > prev.ts)) {
              rawByVid.set(vid, { vid, lat, lng, ts, lastrefreshon: item.lastrefreshon });
            }
          }
        } else {
          await body.dump().catch(() => {});
        }
      } catch {}
    }
  }));
  await pool.close();

  const t1 = Date.now();
  const midpointMs = Math.round((t0 + t1) / 2);
  const apiEnd = await fetch(`${API}/api/buses`).then(r => r.json());

  // Live at sweep midpoint: age <= 300s at midpointMs
  const rawLive = Array.from(rawByVid.values()).filter(v => !isNaN(v.ts) && (midpointMs - v.ts) <= 300000);
  const apiStartLive = (apiStart.buses || []).filter(b => Number(b[10] || 0) <= 300);
  const apiEndLive = (apiEnd.buses || []).filter(b => Number(b[10] || 0) <= 300);
  const apiMidLiveAvg = Math.round((apiStartLive.length + apiEndLive.length) / 2);

  // Drawn live in Playwright for Central Bengaluru & Harohalli
  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
  const drawnArea = {};
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(FRONTEND, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 25000 });
    await new Promise(r => setTimeout(r, 2000));

    for (const [name, bbox] of Object.entries(AREAS)) {
      await page.evaluate((b) => {
        window.radarMap.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { duration: 0, padding: 10 });
        window.radarMap.renderLastOverlay?.();
      }, bbox);
      await new Promise(r => setTimeout(r, 1000));
      drawnArea[name] = await page.evaluate((b) => {
        const rm = window.radarMap;
        const drawnIds = new Set((rm?.overlayHitBoxes || []).map(h => Number(h.id)).filter(Boolean));
        let drawnLive = 0;
        for (const [id, t] of rm.interpolator.busTracks.entries()) {
          if (t.lng >= b[0] && t.lng <= b[2] && t.lat >= b[1] && t.lat <= b[3] && (t.ageSec || 0) <= 300 && drawnIds.has(Number(id))) {
            drawnLive++;
          }
        }
        return drawnLive;
      }, bbox);
    }
  } finally {
    await browser.close();
  }

  const areaResults = {};
  for (const [name, bbox] of Object.entries(AREAS)) {
    const rawC = rawLive.filter(v => inBbox(v.lat, v.lng, bbox)).length;
    const apiC = apiEndLive.filter(b => inBbox(b[3], b[4], bbox)).length;
    areaResults[name] = {
      rawLive: rawC,
      apiLive: apiC,
      drawnLive: drawnArea[name],
      diffPctVsRaw: rawC > 0 ? Number((((apiC - rawC) / rawC) * 100).toFixed(2)) : 0
    };
  }

  const out = {
    sweepDurationSec: Number(((t1 - t0) / 1000).toFixed(1)),
    activeRoutesSwept: activeRouteIds.length,
    totalRawLiveAtMidpoint: rawLive.length,
    apiLiveStart: apiStartLive.length,
    apiLiveEnd: apiEndLive.length,
    apiLiveMidAvg: apiMidLiveAvg,
    totalDiffPct: rawLive.length > 0 ? Number((((apiMidLiveAvg - rawLive.length) / rawLive.length) * 100).toFixed(2)) : 0,
    areas: areaResults
  };
  fs.writeFileSync(path.join(DATA_DIR, 'active_parity.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
