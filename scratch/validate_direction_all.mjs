import { routePathService, distanceMeters, computeHeading, shortestAngleDiff } from '../backend/routePathService.js';

const DURATION_SEC = Number(process.env.DIR_SEC || 120); // default 120s, set 300s for 5m
console.log(`=== INDEPENDENT DIRECTION CHECK (${DURATION_SEC}s) ===`);

const hist = new Map(); // id -> [{ lat, lng, ts, dir, pid, route, plate }]
const start = Date.now();
const diagTargets = ['KA01AR0776', 'KA57F3027'];

while ((Date.now() - start) / 1000 < DURATION_SEC) {
  const bData = await (await fetch('http://localhost:3001/api/buses')).json();
  for (const b of bData.buses) {
    const [id, plate, route, lat, lng, , speed, , , , , , , , pid, dir, , , fixTs] = b;
    if (!pid) continue;
    if (diagTargets.includes(plate)) {
      // Log target vehicles
    }
    let arr = hist.get(id);
    if (!arr) { arr = []; hist.set(id, arr); }
    const last = arr[arr.length - 1];
    if (!last || (fixTs > last.ts && distanceMeters(last.lat, last.lng, lat, lng) >= 15)) {
      arr.push({ lat, lng, ts: fixTs, dir, pid, route, plate, speed });
      if (arr.length > 5) arr.shift();
    }
  }
  await new Promise(r => setTimeout(r, 15000));
}

// Compare 3-fix raw GPS heading against assigned direction's polyline tangent
let evaluated = 0;
let agreed = 0;
const opposite = [];
const curved = [];
const pidCache = new Map();

for (const [id, arr] of hist.entries()) {
  if (arr.length < 3) continue;
  const f0 = arr[arr.length - 3];
  const f2 = arr[arr.length - 1];
  const disp = distanceMeters(f0.lat, f0.lng, f2.lat, f2.lng);
  if (disp < 60) continue; // need >= 60m net movement over 3 fixes for reliable GPS heading

  const gpsHeading = computeHeading(f0.lat, f0.lng, f2.lat, f2.lng);
  let geom = pidCache.get(f2.pid);
  if (geom === undefined) {
    geom = await routePathService.getPath(f2.pid);
    pidCache.set(f2.pid, geom || null);
  }
  if (!geom) continue;
  const path = f2.dir === 'DOWN' ? geom.downPath : geom.upPath;
  const proj = routePathService.projectToCorridor(path, f2.lat, f2.lng, null);
  if (!proj || proj.perpDist > 60) continue;

  evaluated++;
  const diff = Math.abs(shortestAngleDiff(gpsHeading, proj.heading));
  if (diff <= 45) {
    agreed++;
  } else if (diff > 135) {
    opposite.push({
      route: f2.route, plate: f2.plate, dir: f2.dir,
      gpsHeading, polyHeading: proj.heading, diffDeg: Math.round(diff), perpDist: Math.round(proj.perpDist), dispM: Math.round(disp)
    });
  } else {
    curved.push({
      route: f2.route, plate: f2.plate, dir: f2.dir,
      gpsHeading, polyHeading: proj.heading, diffDeg: Math.round(diff), perpDist: Math.round(proj.perpDist), dispM: Math.round(disp)
    });
  }
}

const pct = evaluated > 0 ? ((agreed / evaluated) * 100).toFixed(1) : '0.0';
const oppPct = evaluated > 0 ? ((opposite.length / evaluated) * 100).toFixed(1) : '0.0';
console.log(`Evaluated moving buses (>=3 fixes & >=60m): ${evaluated}, Agreed (<=45 deg): ${agreed} (${pct}%)`);
console.log(`Opposite (>135 deg): ${opposite.length} (${oppPct}%), Curved (45-135 deg): ${curved.length}`);
console.log(`>135 deg disagreements:`, opposite.slice(0, 30));
console.log(`45-135 deg curved sample:`, curved.slice(0, 10));

// Inspect specific plates if present
for (const tp of diagTargets) {
  for (const arr of hist.values()) {
    if (arr[0]?.plate === tp) {
      console.log(`Target ${tp}:`, arr);
    }
  }
}
