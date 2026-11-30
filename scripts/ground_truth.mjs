import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const { Pool } = require('../backend/node_modules/undici');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'backend', 'data');
const OUT_FILE = path.join(DATA_DIR, 'ground_truth.json');

const HEADERS = {
  'Content-Type': 'application/json',
  'lan': 'en',
  'deviceType': 'WEB',
  'User-Agent': 'bussin/2.0 (community transit tracker)'
};

// Polite token bucket: 15 req/s max, concurrency 8 (coexists politely with live backend)
const MAX_RPS = Number(process.env.GT_RPS || 15);
const CONCURRENCY = Number(process.env.GT_CONCURRENCY || 8);
const pool = new Pool('https://bmtcmobileapi.karnataka.gov.in', {
  connections: CONCURRENCY,
  pipelining: 1,
  keepAliveTimeout: 30000,
  connect: { timeout: 15000 }
});

let tokens = MAX_RPS;
let lastRefill = Date.now();
let cooldownUntil = 0;
async function acquireToken() {
  while (true) {
    const now = Date.now();
    if (now < cooldownUntil) {
      await new Promise(r => setTimeout(r, Math.min(500, cooldownUntil - now)));
      continue;
    }
    const elapsed = (now - lastRefill) / 1000;
    if (elapsed > 0) {
      tokens = Math.min(MAX_RPS, tokens + elapsed * MAX_RPS);
      lastRefill = now;
    }
    if (tokens >= 1) {
      tokens -= 1;
      return;
    }
    await new Promise(r => setTimeout(r, 30));
  }
}

async function bmtcPost(endpoint, body, retries = 3) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await acquireToken();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const { statusCode, body: resBody } = await pool.request({
        path: `/WebAPI/${endpoint}`,
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      if (statusCode === 403 || statusCode === 429 || statusCode >= 500) {
        await resBody.dump().catch(() => {});
        cooldownUntil = Math.max(cooldownUntil, Date.now() + 2000);
        throw new Error(`HTTP ${statusCode}`);
      }
      if (statusCode < 200 || statusCode >= 300) {
        await resBody.dump().catch(() => {});
        throw new Error(`HTTP ${statusCode}`);
      }
      const text = await resBody.text();
      if (!text || !text.trim()) throw new Error('Empty body');
      return JSON.parse(text);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        const backoff = Math.min(8000, 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
        await new Promise(r => setTimeout(r, backoff));
      }
    }
  }
  throw lastErr;
}

function baseRouteNo(s) {
  return String(s || '').replace(/\s+(UP|DOWN)$/i, '').trim().toUpperCase();
}

async function buildCatalogue() {
  const routesCachePath = path.join(DATA_DIR, 'routes_cache.json');
  const cached = JSON.parse(fs.readFileSync(routesCachePath, 'utf8'));
  const list = Array.isArray(cached.routes) ? cached.routes : cached;

  const byParentId = new Map();
  const byBaseNo = new Map();
  for (const r of list) {
    const pid = Number(r.routeParentId || r.id || 0);
    const rno = String(r.routeNo || '').trim();
    if (!pid) continue;
    byParentId.set(pid, { routeParentId: pid, routeNo: rno, routeName: String(r.routeName || ''), source: 'routes_cache' });
    if (rno) byBaseNo.set(baseRouteNo(rno), pid);
  }

  // Cross-check with GetAllRouteList
  let allRouteList = [];
  try {
    const res = await bmtcPost('GetAllRouteList', {});
    allRouteList = Array.isArray(res?.data) ? res.data : [];
  } catch (err) {
    console.warn('GetAllRouteList failed:', err.message);
  }

  const missingNos = new Map();
  for (const r of allRouteList) {
    const base = baseRouteNo(r.routeno);
    if (base && !byBaseNo.has(base) && !missingNos.has(base)) {
      missingNos.set(base, r);
    }
  }

  for (const [base, entry] of missingNos) {
    try {
      const sr = await bmtcPost('SearchRoute_v2', { routetext: base });
      const hits = Array.isArray(sr?.data) ? sr.data : [];
      for (const h of hits) {
        const pid = Number(h.routeparentid || 0);
        if (pid && !byParentId.has(pid)) {
          byParentId.set(pid, {
            routeParentId: pid,
            routeNo: String(h.routeno || base),
            routeName: String(h.routename || ''),
            source: 'SearchRoute_v2'
          });
        }
      }
    } catch {}
  }

  return {
    parentRoutes: Array.from(byParentId.values()),
    getAllRouteListCount: allRouteList.length,
    getAllRouteListEntries: allRouteList.map(r => ({
      routeid: Number(r.routeid || 0),
      routeno: String(r.routeno || ''),
      baseNo: baseRouteNo(r.routeno)
    })),
    extraFromGetAllRouteList: missingNos.size
  };
}

function extractDirVehicles(dirObj, direction, routeParentId, routeNo) {
  const dirStops = Array.isArray(dirObj?.data) ? dirObj.data : [];
  const directionalRouteId = dirStops[0]?.routeid ? Number(dirStops[0].routeid) : 0;
  const seenInDir = new Map();

  const addItem = (item, rawSource) => {
    const vehicleid = Number(item.vehicleid || item.vehicleId || 0);
    if (!vehicleid || seenInDir.has(vehicleid)) return;
    const lat = parseFloat(item.centerlat ?? item.centerLat ?? item.currlatitude ?? item.latitude);
    const lng = parseFloat(item.centerlong ?? item.centerLong ?? item.currlongitude ?? item.longitude);
    seenInDir.set(vehicleid, {
      vehicleid,
      vehiclenumber: String(item.vehiclenumber || item.busno || item.vehicle_no || item.vehicleregno || '').trim().toUpperCase(),
      routeno: String(item.routeno || routeNo || '').trim(),
      routeParentId,
      directionalRouteId,
      direction,
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
      lastrefreshon: String(item.lastrefreshon || item.gpstime || item.packet_time || item.calltime || item.lastupdated || item.time || ''),
      speed: item.speed ?? item.currentspeed ?? null,
      heading: item.heading ?? null,
      servicetype: String(item.servicetype || item.serviceType || item.webservicetype || ''),
      servicetypeid: Number(item.servicetypeid || item.serviceTypeId || 0),
      tripposition: item.tripposition !== undefined ? item.tripposition : null,
      currentstop: item.currentstop || null,
      nextstop: item.nextstop || item.nextStop || null,
      rawSource,
      polledAt: Date.now()
    });
  };

  if (Array.isArray(dirObj?.mapData)) {
    for (const item of dirObj.mapData) addItem(item, 'mapData');
  }
  for (const st of dirStops) {
    if (Array.isArray(st.vehicleDetails)) {
      for (const item of st.vehicleDetails) addItem(item, 'vehicleDetails');
    }
  }

  return {
    directionalRouteId,
    stopCount: dirStops.length,
    vehicles: Array.from(seenInDir.values())
  };
}

async function main() {
  const startedAt = Date.now();
  console.log('Building route catalogue from routes_cache + GetAllRouteList...');
  const cat = await buildCatalogue();
  const routes = cat.parentRoutes;
  console.log(`Catalogue: ${routes.length} parent routes (GetAllRouteList=${cat.getAllRouteListCount} directional, extra=${cat.extraFromGetAllRouteList})`);

  const rawRecords = [];
  const routeSummaries = [];
  let idx = 0;
  let polled = 0;
  let errors = 0;
  let routesZero = 0;
  let upZero = 0;
  let downZero = 0;

  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= routes.length) return;
      const r = routes[i];
      try {
        const res = await bmtcPost('SearchByRouteDetails_v4', { routeid: r.routeParentId, servicetypeid: 0 }, 2);
        const up = extractDirVehicles(res?.up, 'UP', r.routeParentId, r.routeNo);
        const down = extractDirVehicles(res?.down, 'DOWN', r.routeParentId, r.routeNo);
        const total = up.vehicles.length + down.vehicles.length;
        if (total === 0) routesZero++;
        if (up.vehicles.length === 0) upZero++;
        if (down.vehicles.length === 0) downZero++;
        for (const v of up.vehicles) rawRecords.push(v);
        for (const v of down.vehicles) rawRecords.push(v);
        routeSummaries.push({
          routeParentId: r.routeParentId,
          routeNo: r.routeNo,
          upRouteId: up.directionalRouteId,
          downRouteId: down.directionalRouteId,
          upCount: up.vehicles.length,
          downCount: down.vehicles.length,
          upStops: up.stopCount,
          downStops: down.stopCount,
          issuccess: res?.issuccess ?? null
        });
      } catch (err) {
        errors++;
        routeSummaries.push({
          routeParentId: r.routeParentId,
          routeNo: r.routeNo,
          error: err.message,
          upCount: 0,
          downCount: 0
        });
      }
      polled++;
      if (polled % 500 === 0 || polled === routes.length) {
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(`Progress: ${polled}/${routes.length} routes (${elapsedSec}s), rawRecords=${rawRecords.length}, errors=${errors}`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  const byVehicleId = new Map();
  for (const rec of rawRecords) {
    if (!byVehicleId.has(rec.vehicleid)) byVehicleId.set(rec.vehicleid, []);
    byVehicleId.get(rec.vehicleid).push(rec);
  }

  let dupAcrossRoutes = 0;
  const dupSamples = [];
  for (const [vid, recs] of byVehicleId.entries()) {
    if (recs.length > 1) {
      dupAcrossRoutes++;
      if (dupSamples.length < 15) {
        dupSamples.push({
          vehicleid: vid,
          plate: recs[0].vehiclenumber,
          occurrences: recs.map(x => ({ routeParentId: x.routeParentId, routeno: x.routeno, dir: x.direction, lastrefreshon: x.lastrefreshon }))
        });
      }
    }
  }

  const finishedAt = Date.now();
  const summary = {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    durationSec: Number(((finishedAt - startedAt) / 1000).toFixed(1)),
    getAllRouteListDirectional: cat.getAllRouteListCount,
    parentRoutesInCatalogue: routes.length,
    routesPolled: polled,
    routesErrored: errors,
    routesReturningZero: routesZero,
    upDirectionsReturningZero: upZero,
    downDirectionsReturningZero: downZero,
    rawRecords: rawRecords.length,
    uniqueVehicleIds: byVehicleId.size,
    duplicatesAcrossRoutesOrDirs: dupAcrossRoutes,
    dupSamples
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify({
    summary,
    routeSummaries,
    rawRecords
  }));

  console.log('\n=== GROUND TRUTH SWEEP SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log(`Saved to ${OUT_FILE}`);
  await pool.close().catch(() => {});
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
