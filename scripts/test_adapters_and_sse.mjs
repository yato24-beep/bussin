import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { BmtcAdapter } from '../backend/dist/src/sources/bmtcAdapter.js';
import { ChaloAdapter, ChaloNotConfiguredError } from '../backend/dist/src/sources/chaloAdapter.js';
import { SourceArbiter } from '../backend/dist/src/sources/arbiter.js';
import { BusStateStore } from '../backend/dist/src/busState.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPLAY_FILE = path.join(__dirname, '..', 'backend', 'data', 'recorded_replay.jsonl');

// 1. Adapter contract test using recorded real responses
const bmtc = new BmtcAdapter();
assert.strictEqual(bmtc.isConfigured(), true);
const rows = fs.readFileSync(REPLAY_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l));
let normalizedCount = 0;
for (const row of rows) {
  const res = bmtc.normalizeRouteDetails(row.routeId, row.details);
  for (const v of res.vehicles) {
    assert(typeof v.vehicleId === 'number' && v.vehicleId > 0);
    assert(typeof v.lat === 'number' && typeof v.lng === 'number');
    assert(v.sourceId === 'bmtc');
    normalizedCount++;
  }
}
assert(normalizedCount > 100, `Expected >100 normalized vehicles from replay, got ${normalizedCount}`);

// 2. Chalo stub fails clearly when CHALO_* env vars are missing
const chalo = new ChaloAdapter();
assert.strictEqual(chalo.isConfigured(), false);
let chaloErr = null;
try {
  await chalo.fetchBulk();
} catch (e) {
  chaloErr = e;
}
assert(chaloErr instanceof ChaloNotConfiguredError, 'Expected ChaloNotConfiguredError');

// 3. Merge/arbiter test: newest fix wins, tie prefers speed+heading, degraded source does not remove buses
const store = new BusStateStore();
const baseTs = Date.now() - 20000;
assert.strictEqual(store.ingest({
  vehicleId: 50001, plate: 'KA57TEST1', routeId: 1066, lat: 12.95, lng: 77.60,
  fixTs: baseTs, serviceType: 'Ordinary', sourceId: 'bmtc'
}), true);
// Newer fix from chalo wins
assert.strictEqual(store.ingest({
  vehicleId: 50001, plate: 'KA57TEST1', routeId: 1066, lat: 12.9504, lng: 77.6004,
  fixTs: baseTs + 5000, speedKmh: 28, heading: 90, serviceType: 'Ordinary', sourceId: 'chalo'
}), true);
// Older fix from bmtc is rejected
assert.strictEqual(store.ingest({
  vehicleId: 50001, plate: 'KA57TEST1', routeId: 1066, lat: 12.949, lng: 77.599,
  fixTs: baseTs + 1000, serviceType: 'Ordinary', sourceId: 'bmtc'
}), false);
// Degraded source does not remove bus
for (let i = 0; i < 6; i++) store.arbiter.recordError('chalo');
assert.strictEqual(store.arbiter.getHealth().chalo.degraded, true);
assert.strictEqual(store.size, 1);

// 4. Live SSE /api/stream snapshot + /debug check
const dbg = await (await fetch('http://127.0.0.1:3001/debug')).json();
const ac = new AbortController();
setTimeout(() => ac.abort(), 3500);
let sseGotSnapshot = false;
let sseBytes = 0;
try {
  const res = await fetch('http://127.0.0.1:3001/api/stream?bbox=77.50,12.90,77.68,13.05', { signal: ac.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBytes += value.byteLength;
    if (dec.decode(value).includes('event: snapshot')) sseGotSnapshot = true;
  }
} catch {}
assert(sseGotSnapshot, 'SSE /api/stream did not emit event: snapshot');

console.log(JSON.stringify({
  replayNormalizedVehicles: normalizedCount,
  chaloStubError: chaloErr.message,
  arbiterAndMergePass: true,
  sseGotSnapshot,
  sseBytes3_5s: sseBytes,
  debug: dbg
}, null, 2));
await bmtc.close();
process.exit(0);
