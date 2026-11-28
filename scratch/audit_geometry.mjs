import fs from 'fs';

const routesRaw = JSON.parse(fs.readFileSync('backend/data/routes_cache.json', 'utf8'));
const routes = Array.isArray(routesRaw) ? routesRaw : (routesRaw.routes || Object.values(routesRaw));
const sample = routes.filter(r => /^(500|KIA|335|365|201|G-|MF-|258|401|215|300)/i.test(r.routeNo || '')).slice(0, 120);

const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * Math.PI / 180);
function distM(lat1, lng1, lat2, lng2) {
  return Math.hypot((lng2 - lng1) * METERS_PER_LNG, (lat2 - lat1) * METERS_PER_LAT);
}

async function post(ep, body) {
  const r = await fetch(`https://bmtcmobileapi.karnataka.gov.in/WebAPI/${ep}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'lan': 'en', 'deviceType': 'WEB', 'User-Agent': 'bussin/1.0 (community project)' },
    body: JSON.stringify(body)
  });
  return r.json();
}

const gapReport = [];
let routesWithGap100 = 0;
let routesWithGap300 = 0;
let dirChecked = 0;
let dirMismatches = [];
const polylinesForWaterCheck = [];

let idx = 0;
async function worker() {
  while (idx < sample.length) {
    const r = sample[idx++];
    const pid = r.routeParentId;
    const rno = r.routeNo;
    try {
      const det = await post('SearchByRouteDetails_v4', { routeid: pid, servicetypeid: 0 });
      for (const dir of ['up', 'down']) {
        const stops = det[dir]?.data || [];
        const dirId = stops[0]?.routeid;
        if (!dirId) continue;
        const rp = await post('RoutePoints', { routeid: Number(dirId) });
        const pts = (rp.data || []).map(p => [parseFloat(p.latitude), parseFloat(p.longitude)]).filter(([a,b]) => !isNaN(a) && !isNaN(b));
        if (pts.length < 2) continue;

        let maxGap = 0, gaps100 = 0, gaps300 = 0;
        for (let i = 0; i < pts.length - 1; i++) {
          const d = distM(pts[i][0], pts[i][1], pts[i+1][0], pts[i+1][1]);
          if (d > maxGap) maxGap = d;
          if (d > 100) gaps100++;
          if (d > 300) gaps300++;
        }
        if (gaps100 > 0) routesWithGap100++;
        if (gaps300 > 0) routesWithGap300++;
        gapReport.push({ routeNo: rno, dir: dir.toUpperCase(), dirRouteId: dirId, ptsCount: pts.length, gaps100, gaps300, maxGapM: Math.round(maxGap) });

        // Direction stop-list alignment check
        const s0 = stops[0], sN = stops[stops.length - 1];
        if (s0 && sN) {
          dirChecked++;
          const dStart = distM(pts[0][0], pts[0][1], parseFloat(s0.centerlat), parseFloat(s0.centerlong));
          const dEnd = distM(pts.at(-1)[0], pts.at(-1)[1], parseFloat(sN.centerlat), parseFloat(sN.centerlong));
          if (dStart > 500 || dEnd > 500) {
            dirMismatches.push({ routeNo: rno, dir: dir.toUpperCase(), dirRouteId: dirId, dStartM: Math.round(dStart), dEndM: Math.round(dEnd) });
          }
        }

        if (polylinesForWaterCheck.length < 150) {
          polylinesForWaterCheck.push({ routeNo: rno, dir: dir.toUpperCase(), dirRouteId: dirId, pts });
        }
      }
    } catch {}
    await new Promise(res => setTimeout(res, 60));
  }
}

await Promise.all([worker(), worker(), worker(), worker()]);

gapReport.sort((a, b) => b.maxGapM - a.maxGapM);
fs.writeFileSync('scratch/audited_polylines.json', JSON.stringify(polylinesForWaterCheck));

console.log('=== GEOMETRY AUDIT SUMMARY ===');
console.log('Directional routes audited:', gapReport.length);
console.log('Routes with gaps > 100m:', routesWithGap100);
console.log('Routes with gaps > 300m:', routesWithGap300);
console.log('Top 20 worst gap routes:');
console.table(gapReport.slice(0, 20));
console.log('Direction stop-list checks:', dirChecked, 'mismatches (>500m):', dirMismatches.length);
if (dirMismatches.length) console.table(dirMismatches.slice(0, 15));
