import { computeNextStopAndEta, haversineM } from '../frontend/src/stopEta.js';

console.log('=== 4a. INDEPENDENT NEXT-STOP DISTANCE DECREASE CHECK ===');
const b0 = await (await fetch('http://localhost:3001/api/buses')).json();
const moving = b0.buses.filter(b => (b[6] || 0) > 5 && b[14] > 0);
const pids = [...new Set(moving.map(b => b[14]))].slice(0, 40);

const stopsByPid = new Map();
for (const pid of pids) {
  try {
    const r = await (await fetch(`http://localhost:3001/api/route/${pid}`)).json();
    if (r.upStops?.length >= 2) {
      stopsByPid.set(pid, { UP: r.upStops, DOWN: r.downStops?.length >= 2 ? r.downStops : r.upStops });
    }
  } catch {}
}

const tracked = new Map();
for (const b of moving) {
  const rs = stopsByPid.get(b[14]);
  if (!rs) continue;
  const stops = b[15] === 'DOWN' ? rs.DOWN : rs.UP;
  const eta = computeNextStopAndEta({ lat: b[3], lng: b[4] }, stops, b[17] || 0);
  if (eta.nextStopIdx >= 0 && eta.remainingDistM > 60) {
    const st = stops[eta.nextStopIdx];
    tracked.set(b[0], {
      id: b[0], plate: b[1], route: b[2], dir: b[15], pid: b[14],
      stopIdx: eta.nextStopIdx, stopName: st.name, stopLat: st.lat, stopLng: st.lng,
      d0: haversineM(b[3], b[4], st.lat, st.lng),
      latestDist: haversineM(b[3], b[4], st.lat, st.lng),
      movedM: 0, startLat: b[3], startLng: b[4]
    });
  }
}

console.log(`Tracking ${tracked.size} moving buses across ${stopsByPid.size} routes over 45s (3 polls)...`);
for (let p = 0; p < 3; p++) {
  await new Promise(r => setTimeout(r, 15000));
  const bn = await (await fetch('http://localhost:3001/api/buses')).json();
  for (const b of bn.buses) {
    const t = tracked.get(b[0]);
    if (!t) continue;
    t.movedM = haversineM(t.startLat, t.startLng, b[3], b[4]);
    t.latestDist = haversineM(b[3], b[4], t.stopLat, t.stopLng);
  }
}

let decreased = 0;
const mismatches = [];
let evaluated = 0;
for (const t of tracked.values()) {
  if (t.movedM < 25) continue; // didn't receive new movement during 45s window
  evaluated++;
  if (t.latestDist < t.d0) {
    decreased++;
  } else {
    mismatches.push({ route: t.route, plate: t.plate, dir: t.dir, stop: t.stopName, d0: Math.round(t.d0), dEnd: Math.round(t.latestDist), movedM: Math.round(t.movedM) });
  }
}

const pctOk = evaluated > 0 ? ((decreased / evaluated) * 100).toFixed(1) : '0.0';
console.log(`Evaluated moving buses (moved >= 25m): ${evaluated}, Decreased: ${decreased} (${pctOk}%)`);
console.log(`Mismatches (${mismatches.length}):`, mismatches.slice(0, 20));

console.log('\n=== 4c. BOTH-DIRECTION CHECK ON TARGET ROUTES ===');
const targetNames = ['V-500CA', 'V-500D', 'V-500F', 'MF-12', 'KIA-9', 'O EXP-317HT'];
const bAll = await (await fetch('http://localhost:3001/api/buses')).json();
for (const rn of targetNames) {
  const matches = bAll.buses.filter(b => String(b[2]).toUpperCase().includes(rn.toUpperCase()));
  const up = matches.filter(b => b[15] === 'UP').length;
  const dn = matches.filter(b => b[15] === 'DOWN').length;
  console.log(`  ${rn}: total=${matches.length} (UP=${up}, DOWN=${dn})`);
}
