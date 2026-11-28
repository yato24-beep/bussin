import fs from 'fs';
import { bmtc } from '../backend/bmtcClient.js';

const routesCache = JSON.parse(fs.readFileSync('backend/data/routes_cache.json', 'utf8'));
const activeCache = JSON.parse(fs.readFileSync('backend/data/active_routes.json', 'utf8'));
const activeSet = new Set((activeCache.routeIds || activeCache.routes || []).map(Number));
const allRoutes = routesCache.routes || routesCache;

const nonActive = allRoutes.filter(r => !activeSet.has(Number(r.routeParentId || r.routeparentid)));
console.log(`Total routes: ${allRoutes.length}, Active routes: ${activeSet.size}, Non-active routes: ${nonActive.length}`);

// Sample 150 non-active routes with 5 workers + jitter to see how many buses exist outside active_routes.json
const sample = nonActive.sort(() => 0.5 - Math.random()).slice(0, 150);
let idx = 0;
let routesWithBuses = 0;
let totalVehicles = 0;
let onDutyVehicles = 0;

async function worker() {
  while (idx < sample.length) {
    const r = sample[idx++];
    const pid = r.routeParentId || r.routeparentid;
    try {
      await new Promise(res => setTimeout(res, 100 + Math.random() * 150));
      const det = await bmtc.getRouteDetails(pid, 0);
      let count = 0;
      for (const dir of ['up', 'down']) {
        for (const v of (det?.[dir]?.mapData || [])) {
          count++;
          totalVehicles++;
          if (Number(v.tripposition ?? 1) === 1) onDutyVehicles++;
        }
      }
      if (count > 0) routesWithBuses++;
    } catch {}
  }
}

await Promise.all(Array.from({ length: 5 }, worker));
console.log(`Non-active sample (150/${nonActive.length}): routesWithBuses=${routesWithBuses}, totalVehicles=${totalVehicles}, onDutyVehicles=${onDutyVehicles}`);
const estExtra = Math.round((onDutyVehicles / 150) * nonActive.length);
console.log(`Estimated on-duty vehicles on non-active routes: ~${estExtra}`);
