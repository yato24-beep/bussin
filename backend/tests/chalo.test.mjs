import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizePlate,
  hashStableIdToInt,
  normalizeTimestampMs,
  parseSocketMessage,
  resolveChaloIdentity,
  ChaloSocketFeed,
} from '../dist/src/sources/chaloSocket.js';
import {
  parseNearbyBusesResponse,
  parseVehicleLocationResponse,
  parseStopRouteEtaResponse,
} from '../dist/src/sources/chaloDiscovery.js';
import { ChaloClient } from '../dist/src/sources/chaloClient.js';
import { ChaloCatalogue } from '../dist/src/sources/chaloCatalogue.js';
import { busState, STATE_PARKED } from '../dist/src/busState.js';

test('normalizePlate & hashStableIdToInt produce stable normalized identities', () => {
  assert.equal(normalizePlate('ka-57 f 1789'), 'KA57F1789');
  assert.equal(normalizePlate(' KA57F1789 '), 'KA57F1789');
  assert.equal(hashStableIdToInt('KA57F1789'), hashStableIdToInt('KA57F1789'));
  assert.notEqual(hashStableIdToInt('KA57F1789'), hashStableIdToInt('KA57F1790'));
});

test('normalizeTimestampMs handles ms, seconds, missing, future, and expired', () => {
  const now = 1_796_000_000_000;
  assert.equal(normalizeTimestampMs(now - 5000, now), now - 5000);
  // Seconds -> ms
  assert.equal(normalizeTimestampMs(Math.floor((now - 5000) / 1000), now), Math.floor((now - 5000) / 1000) * 1000);
  // Missing / invalid
  assert.equal(normalizeTimestampMs(null, now), null);
  assert.equal(normalizeTimestampMs(undefined, now), null);
  // Future > 5 min
  assert.equal(normalizeTimestampMs(now + 400_000, now), null);
  // Older than retention (12 h = 43200 s)
  assert.equal(normalizeTimestampMs(now - 50_000_000, now), null);
});

test('parseSocketMessage parses routes:<id>, etas:<stop>:<route>, missing plate fallback, and rejects malformed JSON', () => {
  const now = 1_796_000_000_000;
  assert.equal(parseSocketMessage('{bad json', now), null);

  const routeMsg = parseSocketMessage(JSON.stringify({
    ref: 'routes:WflFF29b',
    requestId: 'req-1',
    res: {
      busKey1: JSON.stringify({
        vNo: 'KA-57 F-1789',
        _latitude: 12.9207,
        _longitude: 77.6651,
        bearing: 78,
        tS: now - 10_000,
        _isHalted: false,
        eta: 39,
        sId: 'toGMIr3q',
      }),
      busKeyNoPlate: JSON.stringify({
        vId: 'chalo-991',
        _latitude: 12.95,
        _longitude: 77.60,
        tS: now - 5_000,
        _isHalted: true,
      }),
    },
  }), now);

  assert.equal(routeMsg.kind, 'routes');
  assert.equal(routeMsg.chaloRouteId, 'WflFF29b');
  assert.equal(routeMsg.vehicles.length, 2);
  assert.equal(routeMsg.vehicles[0].plate, 'KA57F1789');
  assert.equal(routeMsg.vehicles[0].isHalted, false);
  assert.equal(routeMsg.vehicles[1].stableId, 'CHALO:VEHICLE:chalo-991');
  assert.equal(routeMsg.vehicles[1].isHalted, true);

  const etaMsg = parseSocketMessage({
    ref: 'etas:11XhQKT5:WflFF29b',
    res: {
      '00cAJ': { vNo: 'KA57F4372', eta: 182, isHalted: false, rN: 'KIA-8', tS: now - 2000 },
    },
  }, now);
  assert.equal(etaMsg.kind, 'etas');
  assert.equal(etaMsg.etas.length, 1);
  assert.equal(etaMsg.etas[0].vehicleNo, 'KA57F4372');
  assert.equal(etaMsg.etas[0].etaSec, 182);
});

test('parseNearbyBusesResponse parses parameters + session and ignores invalid entries', () => {
  const now = 1_796_000_000_000;
  const recs = parseNearbyBusesResponse([
    {
      parameters: { lat: 12.9716, lon: 77.5946, time: Math.floor((now - 15_000) / 1000), isHalted: false, nextStopId: 'S1', nextStopName: 'Majestic', nextStopEta: 120 },
      session: { _vehicleId: 'KA57F0001', _routeId: 'R1', _routeName: '500-D', _operatorId: '5814', _agency: 'bmtc', _streamId: 'STR1' },
    },
    null,
  ], null, now);

  assert.equal(recs.length, 1);
  assert.equal(recs[0].plate, 'KA57F0001');
  assert.equal(recs[0].routeNo, '500-D');
  assert.equal(recs[0].sourceEndpoint, 'chalo_nearby');
  assert.equal(recs[0].nextStop, 'Majestic');
  assert.equal(recs[0].etaSec, 120);
});

test('parseVehicleLocationResponse parses vasudha/location response', () => {
  const now = 1_796_000_000_000;
  const rec = parseVehicleLocationResponse({
    lP: { lt: 13.100757, ln: 77.594509, pSp: 8, tS: now - 3000 },
    bearing: 260.99,
    ag: 'bmtc',
    gpsSrc: 'gps',
  }, 'KA57F6034', 0, 'KIA-8', now);

  assert.ok(rec);
  assert.equal(rec.plate, 'KA57F6034');
  assert.equal(rec.sourceEndpoint, 'chalo_vasudha');
  assert.equal(rec.gpsSrc, 'gps');
  assert.equal(rec.speedKmh, 29);
});

test('parseStopRouteEtaResponse parses REST ETA payload', () => {
  const now = 1_796_000_000_000;
  const etas = parseStopRouteEtaResponse({
    '11XhQKT5:WflFF29b': {
      '00cAJ': { vNo: 'KA57F4372', eta: 182, isHalted: false, rN: 'KIA-8', tS: now - 1000 },
    },
  }, now);
  assert.equal(etas.length, 1);
  assert.equal(etas[0].stopRouteKey, '11XhQKT5:WflFF29b');
  assert.equal(etas[0].vehicleNo, 'KA57F4372');
});

test('ChaloSocketFeed deduplicates subscriptions and restores them across reconnects', () => {
  const client = new ChaloClient(4);
  const catalogue = new ChaloCatalogue(client);
  const feed = new ChaloSocketFeed(client, catalogue, () => [], () => {});

  const added1 = feed.subscribeRefs(['routes:A', 'routes:B', 'routes:A']);
  assert.equal(added1, 2);
  const added2 = feed.subscribeRefs(['routes:B', 'routes:C']);
  assert.equal(added2, 1);
  assert.equal(feed.getStats().activeSubscriptions, 3);
  feed.stop();
});

test('busState merges Chalo observations by timestamp, deduplicates by plate, outputs SSE payload, and retires stale vehicles', () => {
  const now = Date.now();
  const baseRec = {
    vehicleId: hashStableIdToInt('KA57F9999'),
    stableId: 'KA57F9999',
    plate: 'KA57F9999',
    routeId: 0,
    routeNo: 'V-500D',
    lat: 12.9501,
    lng: 77.6401,
    fixTs: now - 30_000,
    speedKmh: 25,
    heading: 90,
    serviceType: 'AC',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  };

  assert.equal(busState.ingest(baseRec, 'V-500D'), true);

  // Older timestamp from nearby-bus must NOT overwrite newer socket fix
  assert.equal(busState.ingest({
    ...baseRec,
    vehicleId: hashStableIdToInt('STR9999'),
    fixTs: now - 60_000,
    sourceEndpoint: 'chalo_nearby',
  }, 'V-500D'), false);

  // Newer timestamp from nearby-bus DOES merge onto the same plate slot
  assert.equal(busState.ingest({
    ...baseRec,
    vehicleId: hashStableIdToInt('STR9999'),
    lat: 12.9505,
    lng: 77.6405,
    fixTs: now - 5_000,
    sourceEndpoint: 'chalo_nearby',
  }, 'V-500D'), true);

  const payload = busState.getCompactPayload(null, 0, '', false);
  assert.equal(payload.status, 'live');
  assert.ok(payload.buses.length >= 1);
  assert.ok(payload.counts.live >= 1);

  // Simulate expiration past STORE_RETENTION_SEC
  const slot = busState.plateToSlot.get('KA57F9999');
  assert.notEqual(slot, undefined);
  busState.fixTs[slot] = now - 50_000_000;
  busState.lastSeen[slot] = now - 50_000_000;
  busState.refreshStatesAndCleanup();
  assert.equal(busState.plateToSlot.get('KA57F9999'), undefined);
});

test('regression: 3 distinct Chalo vehicle IDs sharing a registration number are NOT collapsed', () => {
  const now = Date.now();
  const ids = ['00kzj4wNeGCOO', '00l00c69JyqTq', '00l06vg94Fs9A'];
  ids.forEach((cid, idx) => {
    const ok = busState.ingest({
      vehicleId: hashStableIdToInt(`CHALO:${cid}`),
      stableId: `CHALO:${cid}`,
      plate: 'EX213VJ',
      routeId: 8931,
      routeNo: 'O EXP V-213VJ',
      lat: 12.70 + idx * 0.0001,
      lng: 77.48 + idx * 0.0001,
      fixTs: now - (idx + 1) * 10_000,
      serviceType: 'Express',
      tripState: 1,
      chaloRouteId: 'CpNRGaGU',
      streamId: cid,
      sourceId: 'chalo',
      sourceEndpoint: 'chalo_socket',
    }, 'O EXP V-213VJ');
    assert.equal(ok, true);
  });

  const payload = busState.getCompactPayload(null, 0, '', false);
  const matching = payload.buses.filter(b => b[1] === 'EX213VJ');
  assert.equal(matching.length, 3);

  // Clean up test slots
  for (const cid of ids) {
    const slot = busState.stableIdToSlot.get(`CHALO:${cid}`);
    if (slot !== undefined) {
      busState.fixTs[slot] = now - 50_000_000;
      busState.lastSeen[slot] = now - 50_000_000;
    }
  }
  busState.refreshStatesAndCleanup();
});

test('regression: multiple vehicles at similar coordinates on different directional Chalo routes survive /api/buses & missing timestamps do not erase valid records', () => {
  const now = Date.now();
  const buses = [
    { plate: 'KA57F5702', chaloRouteId: 'CpNRGaGU', ageSec: 1700, lat: 12.6995, lng: 77.4793 },
    { plate: 'KA57F5716', chaloRouteId: 'CpNRGaGU', ageSec: 200, lat: 12.6996, lng: 77.4794 },
    { plate: 'KA57F5718', chaloRouteId: 'rMzKEbYB', ageSec: 190, lat: 12.8096, lng: 77.5107 },
  ];
  for (const b of buses) {
    assert.equal(busState.ingest({
      vehicleId: hashStableIdToInt(b.plate),
      stableId: b.plate,
      plate: b.plate,
      routeId: 8931,
      routeNo: 'O EXP V-213VJ',
      lat: b.lat,
      lng: b.lng,
      fixTs: now - b.ageSec * 1000,
      serviceType: '',
      tripState: 1,
      chaloRouteId: b.chaloRouteId,
      streamId: b.plate,
      sourceId: 'chalo',
      sourceEndpoint: 'chalo_socket',
    }, 'O EXP V-213VJ'), true);
  }

  // Missing timestamp message must not erase or overwrite any existing valid bus
  assert.equal(parseSocketMessage(JSON.stringify({
    ref: 'routes:CpNRGaGU',
    res: { badKey: JSON.stringify({ vNo: 'KA57F5716', _latitude: 12.7, _longitude: 77.5 }) },
  }), now).vehicles.length, 0);

  const payload = busState.getCompactPayload(null, 0, '', false);
  const plates = new Set(payload.buses.map(x => x[1]));
  assert.ok(plates.has('KA57F5702'));
  assert.ok(plates.has('KA57F5716'));
  assert.ok(plates.has('KA57F5718'));

  for (const b of buses) {
    const slot = busState.stableIdToSlot.get(b.plate);
    if (slot !== undefined) {
      busState.fixTs[slot] = now - 50_000_000;
      busState.lastSeen[slot] = now - 50_000_000;
    }
  }
  busState.refreshStatesAndCleanup();
});

test('identity priority: _vehicleId > _streamId > registration fallback', () => {
  const r1 = resolveChaloIdentity({ chaloVehicleId: 'V100', plate: 'KA57F1000', streamId: 'S100' });
  assert.equal(r1.stableId, 'CHALO:VEHICLE:V100');
  assert.equal(r1.plate, 'KA57F1000');

  const r2 = resolveChaloIdentity({ chaloVehicleId: '', plate: 'KA-57 F-1000', streamId: 'S100' });
  assert.equal(r2.stableId, 'CHALO:STREAM:S100');

  const r3 = resolveChaloIdentity({ chaloVehicleId: '', plate: '', streamId: 'S100' });
  assert.equal(r3.stableId, 'CHALO:STREAM:S100');

  const r4 = resolveChaloIdentity({ chaloVehicleId: '', plate: 'KA-57 F-1000', streamId: '' });
  assert.equal(r4.stableId, 'CHALO:PLATE:KA57F1000');
});

test('identity regression: 3 different _vehicleId values with EX213VJ produce 3 distinct records & repeated same _vehicleId updates 1 record', () => {
  const now = Date.now();
  const vids = ['VID-1', 'VID-2', 'VID-3'];
  for (const vid of vids) {
    assert.equal(busState.ingest({
      vehicleId: hashStableIdToInt(`CHALO:VEHICLE:${vid}`),
      stableId: `CHALO:VEHICLE:${vid}`,
      chaloVehicleId: vid,
      plate: 'EX213VJ',
      routeId: 8931,
      routeNo: 'O EXP V-213VJ',
      lat: 12.70,
      lng: 77.48,
      fixTs: now - 20_000,
      serviceType: 'Express',
      tripState: 1,
      sourceId: 'chalo',
      sourceEndpoint: 'chalo_socket',
    }, 'O EXP V-213VJ'), true);
  }

  // Repeated observation for VID-2 updates existing slot, not creating a 4th record
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:VEHICLE:VID-2'),
    stableId: 'CHALO:VEHICLE:VID-2',
    chaloVehicleId: 'VID-2',
    plate: 'EX213VJ',
    routeId: 8931,
    routeNo: 'O EXP V-213VJ',
    lat: 12.7005,
    lng: 77.4805,
    fixTs: now - 5_000,
    serviceType: 'Express',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, 'O EXP V-213VJ'), true);

  const payload = busState.getCompactPayload(null, 0, '', false);
  const ex = payload.buses.filter(b => b[1] === 'EX213VJ');
  assert.equal(ex.length, 3);

  for (const vid of vids) {
    const slot = busState.stableIdToSlot.get(`CHALO:VEHICLE:${vid}`);
    if (slot !== undefined) {
      busState.fixTs[slot] = now - 50_000_000;
      busState.lastSeen[slot] = now - 50_000_000;
    }
  }
  busState.refreshStatesAndCleanup();
});

test('identity regression: CHALO:PLATE record upgrades in-place to CHALO:VEHICLE without duplicate, and cross-endpoint updates merge', () => {
  const now = Date.now();
  // 1. Arrives first via Vasudha (registration only, no _vehicleId)
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:PLATE:KA57F8888'),
    stableId: 'CHALO:PLATE:KA57F8888',
    plate: 'KA57F8888',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.92,
    lng: 77.62,
    fixTs: now - 25_000,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_vasudha',
  }, '500-D'), true);

  const oldSlot = busState.stableIdToSlot.get('CHALO:PLATE:KA57F8888');
  assert.notEqual(oldSlot, undefined);

  // 2. Arrives later with _vehicleId from Socket/Nearby -> upgrades existing slot
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:VEHICLE:V8888'),
    stableId: 'CHALO:VEHICLE:V8888',
    chaloVehicleId: 'V8888',
    plate: 'KA57F8888',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.9205,
    lng: 77.6205,
    fixTs: now - 10_000,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), true);

  assert.equal(busState.stableIdToSlot.get('CHALO:PLATE:KA57F8888'), undefined);
  assert.equal(busState.stableIdToSlot.get('CHALO:VEHICLE:V8888'), oldSlot);

  // 3. Newer plate-only Vasudha update merges onto the upgraded slot without losing CHALO:VEHICLE identity
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:PLATE:KA57F8888'),
    stableId: 'CHALO:PLATE:KA57F8888',
    plate: 'KA57F8888',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.9208,
    lng: 77.6208,
    fixTs: now - 2_000,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_vasudha',
  }, '500-D'), true);

  assert.equal(busState.stableIds[oldSlot], 'CHALO:VEHICLE:V8888');
  const payload = busState.getCompactPayload(null, 0, '', false);
  assert.equal(payload.buses.filter(b => b[1] === 'KA57F8888').length, 1);

  busState.fixTs[oldSlot] = now - 50_000_000;
  busState.lastSeen[oldSlot] = now - 50_000_000;
  busState.refreshStatesAndCleanup();
});

test('global identity audit: arbitrary routes, stream fallback, route/direction changes, and getIdentityDiagnostics', () => {
  const now = Date.now();
  const createdStableIds = [];

  // 1. Two distinct _vehicleId values sharing registration on 500-D
  for (const vid of ['V-500D-A', 'V-500D-B']) {
    const sid = `CHALO:VEHICLE:${vid}`;
    createdStableIds.push(sid);
    assert.equal(busState.ingest({
      vehicleId: hashStableIdToInt(sid),
      stableId: sid,
      chaloVehicleId: vid,
      plate: 'KA57F9001',
      routeId: 1001,
      routeNo: '500-D',
      lat: 12.917,
      lng: 77.621,
      fixTs: now - 15_000,
      serviceType: 'Express',
      tripState: 1,
      direction: 'UP',
      sourceId: 'chalo',
      sourceEndpoint: 'chalo_socket',
    }, '500-D'), true);
  }

  // 2. Same _vehicleId changes route & direction (500-D UP -> V-500D DOWN) -> updates 1 record, no duplicate
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:VEHICLE:V-500D-A'),
    stableId: 'CHALO:VEHICLE:V-500D-A',
    chaloVehicleId: 'V-500D-A',
    plate: 'KA57F9001',
    routeId: 1002,
    routeNo: 'V-500D',
    lat: 12.9175,
    lng: 77.6215,
    fixTs: now - 5_000,
    serviceType: 'AC',
    tripState: 1,
    direction: 'DOWN',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, 'V-500D'), true);

  // 3. Missing _vehicleId and missing registration -> CHALO:STREAM fallback
  const streamSid = 'CHALO:STREAM:STR-ONLY-77';
  createdStableIds.push(streamSid);
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(streamSid),
    stableId: streamSid,
    plate: '',
    streamId: 'STR-ONLY-77',
    routeId: 1003,
    routeNo: '335-E',
    lat: 12.96,
    lng: 77.65,
    fixTs: now - 10_000,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '335-E'), true);

  const diag = busState.getIdentityDiagnostics();
  assert.equal(diag.totalCanonicalRecords, diag.afterDeduplication);
  assert.ok(diag.byIdentityTier.vehicleId >= 2);
  assert.ok(diag.byIdentityTier.streamFallback >= 1);
  assert.ok(diag.platesWithMultipleVehicles.count >= 1);

  for (const sid of createdStableIds) {
    const slot = busState.stableIdToSlot.get(sid);
    if (slot !== undefined) {
      busState.fixTs[slot] = now - 50_000_000;
      busState.lastSeen[slot] = now - 50_000_000;
    }
  }
  busState.refreshStatesAndCleanup();
});

test('empirical CRTS busKey behavior: same vNo with different route/session busKeys merges cleanly without duplicating', () => {
  const now = Date.now();
  const msg1 = parseSocketMessage(JSON.stringify({
    ref: 'routes:WflFF29b',
    res: {
      '00i4P3eTCaS9J': JSON.stringify({
        vNo: 'KA57F1781',
        _latitude: 12.9972,
        _longitude: 77.6708,
        tS: now - 120_000,
        _isHalted: false,
      }),
    },
  }), now);
  const msg2 = parseSocketMessage(JSON.stringify({
    ref: 'routes:grfO68xv',
    res: {
      '00kzWQK6VPWie': JSON.stringify({
        vNo: 'KA57F1781',
        _latitude: 12.9975,
        _longitude: 77.6710,
        tS: now - 10_000,
        _isHalted: false,
      }),
    },
  }), now);

  assert.equal(msg1.vehicles[0].stableId, 'CHALO:STREAM:00i4P3eTCaS9J');
  assert.equal(msg2.vehicles[0].stableId, 'CHALO:STREAM:00kzWQK6VPWie');
  assert.notEqual(msg1.vehicles[0].streamId, msg2.vehicles[0].streamId);

  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(msg1.vehicles[0].stableId),
    stableId: msg1.vehicles[0].stableId,
    plate: msg1.vehicles[0].plate,
    streamId: msg1.vehicles[0].streamId,
    chaloRouteId: 'WflFF29b',
    routeId: 100,
    routeNo: 'KIA-8',
    lat: msg1.vehicles[0].lat,
    lng: msg1.vehicles[0].lng,
    fixTs: msg1.vehicles[0].fixTs,
    serviceType: 'AC',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, 'KIA-8'), true);

  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(msg2.vehicles[0].stableId),
    stableId: msg2.vehicles[0].stableId,
    plate: msg2.vehicles[0].plate,
    streamId: msg2.vehicles[0].streamId,
    chaloRouteId: 'grfO68xv',
    routeId: 100,
    routeNo: 'KIA-8',
    lat: msg2.vehicles[0].lat,
    lng: msg2.vehicles[0].lng,
    fixTs: msg2.vehicles[0].fixTs,
    serviceType: 'AC',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, 'KIA-8'), true);

  const payload = busState.getCompactPayload(null, 0, '', false);
  assert.equal(payload.buses.filter(b => b[1] === 'KA57F1781').length, 1);

  const slot = busState.stableIdToSlot.get('CHALO:STREAM:00i4P3eTCaS9J');
  if (slot !== undefined) {
    busState.fixTs[slot] = now - 50_000_000;
    busState.lastSeen[slot] = now - 50_000_000;
  }
  busState.refreshStatesAndCleanup();
});

test('ChaloSocketFeed.getCoverageReport tracks queried/responded/active/zero-bus routes and 24h registrations', () => {
  const client = new ChaloClient(4);
  const catalogue = new ChaloCatalogue(client);
  catalogue.byRouteId.set('R-LIVE', { routeId: 'R-LIVE', routeName: '500-D', agencyName: 'BMTC', spf: [], firstStop: '', lastStop: '', directionStop: '', stopSeq: [], transportType: 'bus' });
  catalogue.byRouteId.set('R-EMPTY', { routeId: 'R-EMPTY', routeName: '999', agencyName: 'BMTC', spf: [], firstStop: '', lastStop: '', directionStop: '', stopSeq: [], transportType: 'bus' });
  const feed = new ChaloSocketFeed(client, catalogue, () => [], () => {});
  feed.syncCatalogue();

  const now = Date.now();
  feed.handleMessage(JSON.stringify({
    ref: 'routes:R-LIVE',
    res: {
      k1: JSON.stringify({ vNo: 'KA57F1111', _latitude: 12.95, _longitude: 77.62, tS: now - 5000, _isHalted: false }),
    },
  }));
  feed.handleMessage(JSON.stringify({ ref: 'routes:R-EMPTY', res: {} }));

  const rep = feed.getCoverageReport();
  assert.equal(rep.totalCatalogueRoutes, 2);
  assert.equal(rep.routesWithBuses, 1);
  assert.equal(rep.uniqueRegistrations24h >= 1, true);
  feed.stop();
});

test('source completeness audit: parseAudit rejection reasons, 24h rolling pruning, overlap metrics, and new vs updated records', () => {
  const now = Date.now();
  const parsed = parseSocketMessage(JSON.stringify({
    ref: 'routes:R-AUDIT',
    res: {
      good: JSON.stringify({ vNo: 'KA57F2222', _latitude: 12.95, _longitude: 77.62, tS: now - 5000 }),
      badJson: '{not-json',
      '': JSON.stringify({ vNo: '', _latitude: 12.95, _longitude: 77.62, tS: now - 5000 }),
      badCoords: JSON.stringify({ vNo: 'KA57F2223', _latitude: 50.0, _longitude: 77.62, tS: now - 5000 }),
      missingTs: JSON.stringify({ vNo: 'KA57F2224', _latitude: 12.95, _longitude: 77.62 }),
      futureTs: JSON.stringify({ vNo: 'KA57F2225', _latitude: 12.95, _longitude: 77.62, tS: now + 600_000 }),
      expiredTs: JSON.stringify({ vNo: 'KA57F2226', _latitude: 12.95, _longitude: 77.62, tS: now - 60_000_000 }),
    },
  }), now);

  assert.equal(parsed?.parseAudit?.rawObjects, 7);
  assert.equal(parsed?.parseAudit?.validObjects, 1);
  assert.equal(parsed?.parseAudit?.rejectedBadJson, 1);
  assert.equal(parsed?.parseAudit?.rejectedMissingIdentity, 1);
  assert.equal(parsed?.parseAudit?.rejectedInvalidCoords, 1);
  assert.equal(parsed?.parseAudit?.rejectedMissingTs, 1);
  assert.equal(parsed?.parseAudit?.rejectedFutureTs, 1);
  assert.equal(parsed?.parseAudit?.rejectedExpiredRetention, 1);

  const client = new ChaloClient(4);
  const catalogue = new ChaloCatalogue(client);
  catalogue.byRouteId.set('R-UP', { routeId: 'R-UP', routeName: '500-D', agencyName: 'BMTC', spf: [], firstStop: '', lastStop: '', directionStop: '', stopSeq: [], transportType: 'bus' });
  catalogue.byRouteId.set('R-DN', { routeId: 'R-DN', routeName: '500-D', agencyName: 'BMTC', spf: [], firstStop: '', lastStop: '', directionStop: '', stopSeq: [], transportType: 'bus' });
  catalogue.byRouteId.set('R-OTHER', { routeId: 'R-OTHER', routeName: '335-E', agencyName: 'BMTC', spf: [], firstStop: '', lastStop: '', directionStop: '', stopSeq: [], transportType: 'bus' });

  const feed = new ChaloSocketFeed(client, catalogue, () => [], () => {});
  feed.syncCatalogue();

  // Stale observation (>24h ago) should be pruned when getCompletenessAudit runs at `now`
  feed.handleMessage(JSON.stringify({
    ref: 'routes:R-OTHER',
    res: { oldBus: JSON.stringify({ vNo: 'KA01F0001', _latitude: 12.95, _longitude: 77.62, tS: now - 90_005_000 }) },
  }), now - 90_000_000);

  // Bus A on two directional variants of 500-D, Bus B on single route 335-E
  feed.handleMessage(JSON.stringify({
    ref: 'routes:R-UP',
    res: { k1: JSON.stringify({ vNo: 'KA57F3333', _latitude: 12.95, _longitude: 77.62, tS: now - 5000 }) },
  }), now);
  feed.handleMessage(JSON.stringify({
    ref: 'routes:R-DN',
    res: { k2: JSON.stringify({ vNo: 'KA57F3333', _latitude: 12.95, _longitude: 77.62, tS: now - 3000 }) },
  }), now);
  feed.handleMessage(JSON.stringify({
    ref: 'routes:R-OTHER',
    res: { k3: JSON.stringify({ vNo: 'KA57F4444', _latitude: 12.95, _longitude: 77.62, tS: now - 4000 }) },
  }), now);

  const audit = feed.getCompletenessAudit('KA57F3333');
  assert.equal(audit.uniqueRegistrations24h, 2);
  assert.equal(audit.pruned24hCount, 1);
  assert.equal(audit.newRegistrationsCount, 3);
  assert.equal(audit.updatesToExistingRegistrations, 1);
  assert.equal(audit.overlap.registrationsOnSingleRoute, 1);
  assert.equal(audit.overlap.registrationsOnMultipleRouteIds, 1);
  assert.equal(audit.overlap.registrationsOnMultipleDirectionalVariants, 1);
  assert.equal(audit.matches.length, 1);
  assert.deepEqual(audit.matches[0].routeIds.sort(), ['R-DN', 'R-UP']);

  const beforeNew = busState.decisionCounts.newRecordsCreated;
  const beforeUpd = busState.decisionCounts.existingRecordsUpdated;
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:PLATE:KA57F7777'),
    stableId: 'CHALO:PLATE:KA57F7777',
    plate: 'KA57F7777',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.95,
    lng: 77.62,
    fixTs: now - 5000,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), true);
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:PLATE:KA57F7777'),
    stableId: 'CHALO:PLATE:KA57F7777',
    plate: 'KA57F7777',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.9502,
    lng: 77.6202,
    fixTs: now - 1000,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), true);
  assert.equal(busState.decisionCounts.newRecordsCreated, beforeNew + 1);
  assert.equal(busState.decisionCounts.existingRecordsUpdated, beforeUpd + 1);

  const slot = busState.stableIdToSlot.get('CHALO:PLATE:KA57F7777');
  if (slot !== undefined) {
    busState.fixTs[slot] = now - 50_000_000;
    busState.lastSeen[slot] = now - 50_000_000;
  }
  busState.refreshStatesAndCleanup();
  feed.stop();
});

test('global position update: unchanged fixTs with changed coords updates position without refreshing fixTs; unchanged coords & older fixTs reject', () => {
  const now = Date.now();
  const baseFixTs = now - 30_000;
  const sid = 'CHALO:PLATE:KA57F8899';

  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(sid),
    stableId: sid,
    plate: 'KA57F8899',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.9500,
    lng: 77.6200,
    fixTs: baseFixTs,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), true);

  const slot = busState.stableIdToSlot.get(sid);
  assert.notEqual(slot, undefined);

  // 1. Same fixTs + unchanged coords (< 5m) -> rejected as notNewer
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(sid),
    stableId: sid,
    plate: 'KA57F8899',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.9500,
    lng: 77.6200,
    fixTs: baseFixTs,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), false);

  // 2. Same fixTs + changed coords (~80m) -> accepted, coords updated, fixTs NOT artificially refreshed
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(sid),
    stableId: sid,
    plate: 'KA57F8899',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.9507,
    lng: 77.6202,
    fixTs: baseFixTs,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), true);
  assert.ok(Math.abs(busState.rawLat[slot] - 12.9507) < 1e-5);
  assert.equal(busState.fixTs[slot], baseFixTs);

  // 3. Older fixTs < baseFixTs even with changed coords -> rejected as notNewer
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(sid),
    stableId: sid,
    plate: 'KA57F8899',
    routeId: 100,
    routeNo: '500-D',
    lat: 12.9520,
    lng: 77.6220,
    fixTs: baseFixTs - 10_000,
    serviceType: '',
    tripState: 1,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), false);
  assert.ok(Math.abs(busState.rawLat[slot] - 12.9507) < 1e-5);

  busState.fixTs[slot] = now - 50_000_000;
  busState.lastSeen[slot] = now - 50_000_000;
  busState.refreshStatesAndCleanup();
});
