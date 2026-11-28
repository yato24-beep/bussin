import { bmtc } from '../backend/bmtcClient.js';

const testRoutes = ['500-D', 'V-500CA', 'KIA-9', 'MF-1', 'O EXP-298M', 'G-3', 'KBS-1K', '201', 'VV-EXP 298MN', 'EXP NICE-10E'];

console.log('=== 1. FARE SERVICE NAMES PROBE ===');
for (const rn of testRoutes) {
  try {
    const sr = await bmtc.searchRoute(rn);
    if (!sr?.length) { console.log(rn, '-> not found'); continue; }
    const pid = sr[0].routeparentid;
    const det = await bmtc.getRouteDetails(pid, 0);
    const stops = det?.up?.data || det?.down?.data || [];
    if (stops.length < 2) { console.log(rn, '-> <2 stops'); continue; }
    const fr = await bmtc.getFareRoutes(stops[0].stationid, stops[stops.length - 1].stationid);
    const match = fr.find(f => String(f.routeno || '').toUpperCase().includes(rn.split(' ')[0].toUpperCase())) || fr[0];
    if (!match?.source_code || !match?.destination_code) { console.log(rn, '-> no fare route'); continue; }
    const mf = await bmtc.getMobileFareDataV2({
      routeid: match.routeid,
      routeno: match.routeno,
      route_direction: match.route_direction || 'UP',
      source_code: match.source_code,
      destination_code: match.destination_code
    });
    const types = Array.isArray(mf) ? mf.map(x => `${x.servicetype}(₹${x.fare})`) : [JSON.stringify(mf)];
    console.log(`${rn} (${match.routeno}): ${types.join(', ')}`);
  } catch (e) {
    console.log(rn, '-> err:', e.message);
  }
}

console.log('\n=== 2. DUTY / TRIP FIELDS DISTRIBUTION ===');
const vehicles = [];
for (const rn of ['500-D', 'V-500CA', '201', '401-M', '378', 'KIA-9', 'G-3', 'MF-1', '600-F', '258-C']) {
  try {
    const sr = await bmtc.searchRoute(rn);
    if (!sr?.length) continue;
    const det = await bmtc.getRouteDetails(sr[0].routeparentid, 0);
    for (const dir of ['up', 'down']) {
      for (const v of (det?.[dir]?.mapData || [])) {
        vehicles.push({ rn, dir, ...v });
      }
    }
  } catch {}
}
console.log(`Sampled ${vehicles.length} vehicles across 10 routes.`);
const countBy = (fn) => {
  const m = new Map();
  for (const v of vehicles) {
    const k = String(fn(v));
    m.set(k, (m.get(k) || 0) + 1);
  }
  return Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]));
};
console.log('tripposition:', countBy(v => v.tripposition));
console.log('stopCoveredStatus:', countBy(v => v.stopCoveredStatus));
console.log('lastreceiveddatetimeflag:', countBy(v => v.lastreceiveddatetimeflag));
console.log('has eta:', countBy(v => Boolean(v.eta && v.eta.trim())));
console.log('has actual_arrivaltime:', countBy(v => Boolean(v.actual_arrivaltime && v.actual_arrivaltime.trim())));
console.log('has sch_tripstarttime:', countBy(v => Boolean(v.sch_tripstarttime && v.sch_tripstarttime.trim())));
console.log('nextlocationid > 0:', countBy(v => Number(v.nextlocationid) > 0));
console.log('currentlocationid > 0:', countBy(v => Number(v.currentlocationid) > 0));
console.log('servicetype:', countBy(v => `${v.servicetypeid}:${v.servicetype}`));
