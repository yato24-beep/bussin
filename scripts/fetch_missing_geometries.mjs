import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const { Pool } = require('../backend/node_modules/undici');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'backend', 'data');
const GT_FILE = path.join(DATA_DIR, 'ground_truth.json');
const GEOM_FILE = path.join(DATA_DIR, 'geom_bundle.json');
const PDM_FILE = path.join(DATA_DIR, 'parent_dir_map.json');

const HEADERS = {
  'Content-Type': 'application/json',
  'lan': 'en',
  'deviceType': 'WEB',
  'User-Agent': 'bussin/2.0 (community transit tracker)'
};

const pool = new Pool('https://bmtcmobileapi.karnataka.gov.in', {
  connections: 6,
  pipelining: 1,
  keepAliveTimeout: 30000,
  connect: { timeout: 15000 }
});

let tokens = 10;
let lastRefill = Date.now();
async function acquire() {
  while (true) {
    const now = Date.now();
    const el = (now - lastRefill) / 1000;
    if (el > 0) {
      tokens = Math.min(10, tokens + el * 10);
      lastRefill = now;
    }
    if (tokens >= 1) { tokens -= 1; return; }
    await new Promise(r => setTimeout(r, 30));
  }
}

async function fetchRoutePoints(dirRouteId) {
  await acquire();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const { statusCode, body } = await pool.request({
      path: '/WebAPI/RoutePoints',
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ routeid: Number(dirRouteId) }),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (statusCode < 200 || statusCode >= 300) {
      await body.dump().catch(() => {});
      return [];
    }
    const j = await body.json();
    return Array.isArray(j?.data) ? j.data : [];
  } catch {
    clearTimeout(timer);
    return [];
  }
}

async function main() {
  const gt = JSON.parse(fs.readFileSync(GT_FILE, 'utf8'));
  const geom = JSON.parse(fs.readFileSync(GEOM_FILE, 'utf8'));
  const pdm = JSON.parse(fs.readFileSync(PDM_FILE, 'utf8'));
  const dirPolys = geom.dirPolys || {};

  const routeSummaryByPid = new Map(gt.routeSummaries.map(r => [r.routeParentId, r]));

  // Find all unique GT buses missing dirPolys
  const seenVid = new Set();
  const missingByRoute = new Map();
  let totalMissingBuses = 0;

  for (const r of gt.rawRecords) {
    if (seenVid.has(r.vehicleid)) continue;
    seenVid.add(r.vehicleid);
    const pd = pdm[String(r.routeParentId)];
    const rs = routeSummaryByPid.get(r.routeParentId);
    const upId = pd?.upRouteId || rs?.upRouteId || 0;
    const downId = pd?.downRouteId || rs?.downRouteId || 0;
    const hasGeom = Boolean(
      (r.directionalRouteId && dirPolys[String(r.directionalRouteId)]) ||
      (upId && dirPolys[String(upId)]) ||
      (downId && dirPolys[String(downId)])
    );
    if (!hasGeom) {
      totalMissingBuses++;
      let entry = missingByRoute.get(r.routeParentId);
      if (!entry) {
        entry = {
          routeParentId: r.routeParentId,
          routeno: r.routeno,
          upId,
          downId,
          dirIds: new Set(),
          busCount: 0
        };
        missingByRoute.set(r.routeParentId, entry);
      }
      entry.busCount++;
      if (r.directionalRouteId) entry.dirIds.add(r.directionalRouteId);
      if (upId) entry.dirIds.add(upId);
      if (downId) entry.dirIds.add(downId);
    }
  }

  const routesList = Array.from(missingByRoute.values()).sort((a, b) => b.busCount - a.busCount);
  console.log(`Missing dirPolys: ${totalMissingBuses} buses across ${routesList.length} routes`);
  console.log('Top 20 routes by bus count:');
  for (const r of routesList.slice(0, 20)) {
    console.log(`  ${r.routeno} (parent=${r.routeParentId}, up=${r.upId}, down=${r.downId}): ${r.busCount} buses`);
  }

  let routesGotGeom = 0;
  let busesGotGeom = 0;
  let dirsFetched = 0;

  for (const r of routesList) {
    let routeSuccess = false;
    for (const dirId of r.dirIds) {
      if (!dirId || dirPolys[String(dirId)]) continue;
      const pts = await fetchRoutePoints(dirId);
      dirsFetched++;
      const flat = [];
      for (const p of pts) {
        const lat = parseFloat(p.latitude ?? p.lat ?? p.centerlat);
        const lng = parseFloat(p.longitude ?? p.lng ?? p.centerlong);
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat > 11 && lat < 19 && lng > 74 && lng < 79) {
          flat.push(Math.round(lat * 1e5), Math.round(lng * 1e5));
        }
      }
      if (flat.length >= 4) {
        dirPolys[String(dirId)] = flat;
        routeSuccess = true;
      }
    }
    if (routeSuccess) {
      routesGotGeom++;
      busesGotGeom += r.busCount;
      if (!pdm[String(r.routeParentId)] && (r.upId || r.downId)) {
        pdm[String(r.routeParentId)] = { upRouteId: r.upId || 0, downRouteId: r.downId || 0 };
      }
    }
  }

  if (routesGotGeom > 0) {
    geom.dirPolys = dirPolys;
    fs.writeFileSync(GEOM_FILE, JSON.stringify(geom));
    fs.writeFileSync(PDM_FILE, JSON.stringify(pdm));
  }

  console.log(`\nRoutePoints result: fetched ${dirsFetched} directional IDs; ${routesGotGeom}/${routesList.length} routes got geometry (${busesGotGeom}/${totalMissingBuses} buses). Remaining without geometry: ${totalMissingBuses - busesGotGeom} buses.`);
  await pool.close();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
