import assert from 'assert';
import { busRadar } from '../backend/busRadar.js';
import { BusInterpolator } from '../frontend/src/busInterpolator.js';

// Polyfill performance/window minimally for Node
if (typeof globalThis.window === 'undefined') {
  globalThis.window = { location: { search: '' } };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// 1. Stopped bus ends within 5 m of its latest fix
const interp = new BusInterpolator(() => {});
const nowMs = Date.now();
// Feed initial moving fix
interp.updateTelemetry([[1001, 'KA01V501', '500-D', 12.9700, 77.5900, 90, 25, 0, 'Stop A', '2m', 5, 0, [], 0, 1066, 'UP', 500, 7.0, nowMs - 40000, 0, 'standard', 'std', 0, 0, 0, null, 5, 0]], [], nowMs - 40000, false, false);
// Step 1s forward so track moves away
for (let i = 0; i < 60; i++) interp.step(performance.now() + i * 16, 0.016);
// Feed two stationary fixes at (12.9703, 77.5903) -> stopped
const stopLat = 12.9703, stopLng = 77.5903;
interp.updateTelemetry([[1001, 'KA01V501', '500-D', stopLat, stopLng, 90, 0, 0, 'Stop A', '2m', 5, 0, [], 0, 1066, 'UP', 545, 0, nowMs - 20000, 0, 'standard', 'std', 0, 0, 0, null, 5, 0]], [], nowMs - 20000, false, false);
interp.updateTelemetry([[1001, 'KA01V501', '500-D', stopLat, stopLng, 90, 0, 0, 'Stop A', '2m', 5, 0, [], 0, 1066, 'UP', 545, 0, nowMs, 0, 'standard', 'std', 0, 0, 0, null, 5, 0]], [], nowMs, false, false);
const tStart = performance.now();
for (let i = 0; i < 130; i++) interp.step(tStart + i * 16, 0.016);
const tr1 = interp.busTracks.get(1001);
const stoppedDistM = haversineMeters(tr1.lat, tr1.lng, stopLat, stopLng);
assert(tr1.isStopped, 'Track 1001 should be marked isStopped');
assert(stoppedDistM <= 5, `Stopped bus ended ${stoppedDistM.toFixed(2)}m from latest fix (>5m)`);

// 2. Stale older fix never moves a bus backwards
const newerLat = 12.9720, newerLng = 77.5920;
interp.updateTelemetry([[1002, 'KA01V502', '500-D', newerLat, newerLng, 90, 20, 0, 'Stop B', '3m', 5, 0, [], 0, 1066, 'UP', 1000, 5.5, nowMs - 5000, 0, 'standard', 'std', 0, 0, 0, null, 5, 0]], [], nowMs, false, false);
const tr2Before = { lat: interp.busTracks.get(1002).lat, lng: interp.busTracks.get(1002).lng, s: interp.busTracks.get(1002).s, fixTs: interp.busTracks.get(1002).fixTs };
// Now send an older fix (nowMs - 25000) further back
interp.updateTelemetry([[1002, 'KA01V502', '500-D', 12.9700, 77.5900, 90, 20, 0, 'Stop A', '5m', 25, 0, [], 0, 1066, 'UP', 700, 5.5, nowMs - 25000, 0, 'standard', 'std', 0, 0, 0, null, 5, 0]], [], nowMs, false, false);
const tr2After = interp.busTracks.get(1002);
assert.strictEqual(tr2After.fixTs, tr2Before.fixTs, 'Stale older fix overwrote newer fixTs');
assert(tr2After.s >= tr2Before.s, 'Stale older fix moved s backwards');

// 3. Plate dedupe keeps the freshest fixTs
const testNow = Date.now();
busRadar.buses.set(999991, { id: 999991, plate: 'KA01TESTV5', route: '500-D', lat: 12.90, lng: 77.50, fixTs: testNow - 60000, lastSeen: testNow - 60000, typeClass: 'standard' });
busRadar.buses.set(999992, { id: 999992, plate: 'KA01TESTV5', route: '500-D', lat: 12.95, lng: 77.55, fixTs: testNow - 5000, lastSeen: testNow - 5000, typeClass: 'standard' });
busRadar.cachedCompactResponse = null;
const compact = busRadar.getCompactBuses(null, null);
const emitted = compact.buses.filter(b => b[1] === 'KA01TESTV5');
busRadar.buses.delete(999991);
busRadar.buses.delete(999992);
assert.strictEqual(emitted.length, 1, 'Expected exactly 1 emitted bus for duplicate plate');
assert.strictEqual(emitted[0][0], 999992, `Expected freshest id 999992, got ${emitted[0][0]}`);

console.log(JSON.stringify({
  stoppedBusDistM: Number(stoppedDistM.toFixed(3)),
  staleOlderFixBlocked: true,
  plateDedupeKeptFreshestId: emitted[0][0],
  pass: true
}, null, 2));
process.exit(0);
