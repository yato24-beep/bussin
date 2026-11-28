import { bmtc } from '../backend/bmtcClient.js';

async function main() {
  const [local, health] = await Promise.all([
    fetch('http://127.0.0.1:3001/api/buses').then(r => r.json()),
    fetch('http://127.0.0.1:3001/health').then(r => r.json())
  ]);
  const buses = local.buses || [];
  const activeRouteIds = [...new Set(buses.map(b => Number(b[14])).filter(n => n > 0))].slice(0, 30);
  const sampleVid = buses[0]?.[0];
  console.log('Active buses:', buses.length, 'Health radar:', health?.radar ? {
    totalRoutes: health.radar.totalRoutes,
    activeRoutes: health.radar.activeRoutes,
    reqPerSec: health.radar.reqPerSec,
    cpuSecPerMin: health.radar.cpuSecPerMin,
    rssMB: health.radar.rssMB
  } : health);

  // 1. VehicleTripDetails_v2
  if (sampleVid) {
    const t0 = Date.now();
    const vtd = await bmtc.post('VehicleTripDetails_v2', { vehicleId: Number(sampleVid) }, 6000, 0);
    console.log('VehicleTripDetails_v2:', {
      ms: Date.now() - t0,
      routeDetailsLen: vtd?.RouteDetails?.length || 0,
      liveLocationLen: vtd?.LiveLocation?.length || 0,
      liveLocationSample: vtd?.LiveLocation?.[0] || null
    });
  }

  // 2. SearchByRouteDetails_v4 across 30 active routes
  const t1 = Date.now();
  const seen = new Set();
  const fresh = new Set();
  let reqs = 0;
  for (const rid of activeRouteIds) {
    reqs++;
    try {
      const r = await bmtc.getRouteDetails(rid, 0);
      for (const side of [r?.up?.data, r?.down?.data]) {
        if (Array.isArray(side)) {
          for (const v of side) {
            if (v.vehicleid) {
              seen.add(v.vehicleid);
              if (v.centerlat && v.lastrefreshon) fresh.add(v.vehicleid);
            }
          }
        }
      }
    } catch {}
  }
  const sec = (Date.now() - t1) / 1000;
  const perReq = fresh.size / Math.max(1, reqs);
  const maxReqPerMin = 16 * 60; // 960 req/min
  console.log(JSON.stringify({
    endpoint: 'SearchByRouteDetails_v4',
    reqs,
    elapsedSec: sec.toFixed(2),
    distinctVehicles: seen.size,
    freshWithCoordsAndTs: fresh.size,
    vehiclesPerReq: perReq.toFixed(2),
    maxReqPerMin,
    estDistinctBusesPerMin: Math.round(maxReqPerMin * perReq),
    activeSweepSecAt16ReqPerSec: ((health?.radar?.activeRoutes || 500) / 16).toFixed(1),
    fullSweepSecAt16ReqPerSec: ((health?.radar?.totalRoutes || 1400) / 16).toFixed(1)
  }));
}

main().catch(e => { console.error(e); process.exit(1); });
