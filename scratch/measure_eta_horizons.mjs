import { computeNextStopAndEta, haversineM } from '../frontend/src/stopEta.js';

const DURATION_SEC = Number(process.env.ETA_SEC || 120);
console.log(`=== ETA ACCURACY AT 1, 3, 5, 10 STOPS AHEAD (${DURATION_SEC}s) ===`);

const b0 = await (await fetch('http://localhost:3001/api/buses')).json();
const pids = [...new Set(b0.buses.filter(b => b[14] > 0 && b[6] > 5).map(b => b[14]))].slice(0, 25);
const routeStops = new Map();
for (const pid of pids) {
  try {
    const r = await (await fetch(`http://localhost:3001/api/route/${pid}`)).json();
    if (r.upStops?.length >= 12) {
      routeStops.set(pid, { UP: r.upStops, DOWN: r.downStops?.length >= 12 ? r.downStops : r.upStops });
    }
  } catch {}
}
console.log(`Loaded >=12-stop sequences for ${routeStops.size} routes.`);

const preds = new Map(); // `${busId}:${stopIdx}:${horizon}` -> { predSec, atMs, stopLat, stopLng, horizon }
const errsByHorizon = { 1: [], 3: [], 5: [], 10: [] };
const startMs = Date.now();

while ((Date.now() - startMs) < DURATION_SEC * 1000) {
  const now = Date.now();
  const bd = await (await fetch('http://localhost:3001/api/buses')).json();
  for (const b of bd.buses) {
    const [id, , , lat, lng, , , , , , , , , , pid, dir, , speedMs] = b;
    const rs = routeStops.get(pid);
    if (!rs) continue;
    const stops = dir === 'DOWN' ? rs.DOWN : rs.UP;
    const res = computeNextStopAndEta({ lat, lng }, stops, speedMs);
    if (res.nextStopIdx < 0) continue;

    for (const h of [1, 3, 5, 10]) {
      const targetIdx = res.nextStopIdx + (h - 1);
      if (targetIdx < stops.length && res.stopEtas[targetIdx]) {
        const key = `${id}:${targetIdx}:${h}`;
        if (!preds.has(key)) {
          preds.set(key, {
            busId: id,
            horizon: h,
            predSec: res.stopEtas[targetIdx].sec,
            atMs: now,
            stopLat: stops[targetIdx].lat,
            stopLng: stops[targetIdx].lng
          });
        }
      }
    }

    for (const [k, p] of preds.entries()) {
      if (p.busId !== id) continue;
      if (haversineM(lat, lng, p.stopLat, p.stopLng) <= 65) {
        const actualSec = (now - p.atMs) / 1000;
        errsByHorizon[p.horizon].push(Math.abs(actualSec - p.predSec));
        preds.delete(k);
      }
    }
  }
  await new Promise(r => setTimeout(r, 5000));
}

for (const h of [1, 3, 5, 10]) {
  const arr = errsByHorizon[h].sort((a, b) => a - b);
  if (!arr.length) {
    console.log(`  Horizon +${h} stops: n=0 (no crossings within ${DURATION_SEC}s window)`);
    continue;
  }
  const mae = (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1);
  const p90 = arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.9))].toFixed(1);
  console.log(`  Horizon +${h} stops: n=${arr.length}, MAE=${mae}s, p90=${p90}s`);
}
