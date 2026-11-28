import { computeNextStopAndEta, haversineM } from '../frontend/src/stopEta.js';

console.log('=== PART 4: ETA ACCURACY MEASUREMENT ===');
// Fetch 10 busy routes with stops and live buses, track predictions over 60s
const routesResp = await fetch('http://localhost:3001/api/buses');
const busesData = await routesResp.json();
const routeIds = [...new Set(busesData.buses.filter(b => b[14] > 0 && b[17] > 2).map(b => b[14]))].slice(0, 12);

const routeStops = new Map();
for (const pid of routeIds) {
  try {
    const r = await (await fetch(`http://localhost:3001/api/route/${pid}`)).json();
    if (r.upStops?.length >= 2) {
      routeStops.set(pid, { UP: r.upStops, DOWN: r.downStops?.length >= 2 ? r.downStops : r.upStops });
    }
  } catch {}
}
console.log(`Loaded stop sequences for ${routeStops.size} active routes.`);

// Record initial predictions for moving buses on those routes, then observe stop arrivals over 70s
const predictions = new Map(); // `${busId}:${stopIdx}` -> { predEtaSec, predAtMs, busId, stopName }
const observations = []; // { horizonBucket, errSec }
const startMs = Date.now();

while ((Date.now() - startMs) < 70000) {
  const now = Date.now();
  const bData = await (await fetch('http://localhost:3001/api/buses')).json();
  for (const b of bData.buses) {
    const [id, , , lat, lng, , , , , , , , , , pid, dir, , speedMs] = b;
    const rs = routeStops.get(pid);
    if (!rs) continue;
    const stops = dir === 'DOWN' ? rs.DOWN : rs.UP;
    const etaRes = computeNextStopAndEta({ lat, lng }, stops, speedMs);
    if (etaRes.nextStopIdx >= 0 && etaRes.etaSec !== null) {
      const key = `${id}:${etaRes.nextStopIdx}`;
      if (!predictions.has(key) && etaRes.etaSec <= 180) {
        predictions.set(key, { predEtaSec: etaRes.etaSec, predAtMs: now, busId: id, stopIdx: etaRes.nextStopIdx, stopName: etaRes.nextStopName });
      }
    }
    // Check if any predicted stop has now been reached (< 65m)
    for (const [k, p] of predictions.entries()) {
      if (p.busId !== id) continue;
      const st = stops[p.stopIdx];
      if (!st) continue;
      if (haversineM(lat, lng, st.lat, st.lng) <= 65) {
        const actualSec = (now - p.predAtMs) / 1000;
        const errSec = Math.abs(actualSec - p.predEtaSec);
        const bucket = p.predEtaSec <= 60 ? '0-60s' : (p.predEtaSec <= 120 ? '60-120s' : '120-180s');
        observations.push({ bucket, pred: p.predEtaSec, actual: Math.round(actualSec), errSec: Math.round(errSec) });
        predictions.delete(k);
      }
    }
  }
  await new Promise(r => setTimeout(r, 5000));
}

console.log(`Recorded ${observations.length} stop-arrival events in 70s.`);
const byBucket = {};
for (const o of observations) {
  if (!byBucket[o.bucket]) byBucket[o.bucket] = [];
  byBucket[o.bucket].push(o.errSec);
}
for (const [b, errs] of Object.entries(byBucket)) {
  const mae = (errs.reduce((a, c) => a + c, 0) / errs.length).toFixed(1);
  console.log(`  Horizon ${b}: n=${errs.length}, MAE=${mae}s`);
}
if (observations.length > 0) {
  const totalMae = (observations.reduce((a, c) => a + c.errSec, 0) / observations.length).toFixed(1);
  console.log(`  Overall MAE: ${totalMae}s`);
}
