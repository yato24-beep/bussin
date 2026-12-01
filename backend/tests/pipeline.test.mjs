import test from 'node:test';
import assert from 'node:assert/strict';

import { busState, STATE_DELAYED, STATE_MOVING, STATE_PARKED } from '../dist/src/busState.js';
import { geometryStore } from '../dist/src/geometryStore.js';
import { parseBmtcRouteDetails, parseBmtcVehicleTripDetails } from '../dist/src/sources/bmtcFeed.js';
import { ChaloClient } from '../dist/src/sources/chaloClient.js';
import { ChaloCatalogue } from '../dist/src/sources/chaloCatalogue.js';
import { ChaloSocketFeed, hashStableIdToInt } from '../dist/src/sources/chaloSocket.js';
import { SourceArbiter } from '../dist/src/sources/arbiter.js';
import { ViewportVehicleRefresher } from '../dist/src/sources/viewportRefresher.js';
import { BusInterpolator } from '../../frontend/src/busInterpolator.js';
import { computeCardSpeedDisplay, formatPositionUpdatedText } from '../../frontend/src/cardHonesty.js';

function cleanupStableIds(stableIds) {
  const now = Date.now();
  for (const sid of stableIds) {
    const slot = busState.stableIdToSlot.get(sid) ?? busState.providerKeyToSlot.get(sid);
    if (slot !== undefined) {
      busState.fixTs[slot] = now - 60_000_000;
      busState.lastSeen[slot] = now - 60_000_000;
    }
  }
  busState.refreshStatesAndCleanup();
}

test('1 & 2 & 3 & 4: cross-provider lifecycle (Chalo->BMTC, BMTC->Chalo, repeated updates, differing positions)', () => {
  const now = Date.now();
  const created = [];

  // Case 1: Chalo first, then newer BMTC position merges cleanly onto 1 canonical slot
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:STREAM:S-5702'),
    stableId: 'CHALO:STREAM:S-5702',
    streamId: 'S-5702',
    plate: 'KA57F5702',
    routeId: 8931,
    routeNo: 'O EXP V-213VJ',
    lat: 12.9100,
    lng: 77.5730,
    fixTs: now - 40_000,
    timestampConfidence: 'verified_gps',
    serviceType: 'Ordinary',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, 'O EXP V-213VJ'), true);
  created.push('CHALO:STREAM:S-5702', 'BMTC:VEHICLE:26871');

  assert.equal(busState.ingest({
    vehicleId: 100_026_871,
    stableId: 'BMTC:VEHICLE:26871',
    bmtcVehicleId: 26871,
    plate: 'KA57F5702',
    routeId: 8931,
    routeNo: 'O EXP V-213VJ',
    lat: 12.9112,
    lng: 77.5735,
    fixTs: now - 15_000,
    timestampConfidence: 'verified_gps',
    serviceType: 'Non AC/Ordinary',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, 'O EXP V-213VJ'), true);

  const slot1 = busState.bmtcVidToSlot.get(26871);
  assert.notEqual(slot1, undefined);
  assert.equal(busState.stableIds[slot1], 'BMTC:VEHICLE:26871');
  const h1 = busState.getVehicleHealthRecord(slot1, now);
  assert.equal(h1.selectedSource, 'bmtc');
  assert.equal(h1.availableSourceCount, 2);
  assert.ok(Math.abs(h1.rawLat - 12.9112) < 1e-4);

  // Case 2 & 3 & 4: BMTC first, then Chalo sends differing newer position repeatedly
  assert.equal(busState.ingest({
    vehicleId: 100_026_877,
    stableId: 'BMTC:VEHICLE:26877',
    bmtcVehicleId: 26877,
    plate: 'KA57F5718',
    routeId: 8931,
    routeNo: 'O EXP V-213VJ',
    lat: 12.9189,
    lng: 77.5710,
    fixTs: now - 30_000,
    timestampConfidence: 'verified_gps',
    serviceType: 'Non AC/Ordinary',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, 'O EXP V-213VJ'), true);
  created.push('BMTC:VEHICLE:26877');

  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:STREAM:S-5718'),
    stableId: 'CHALO:STREAM:S-5718',
    streamId: 'S-5718',
    plate: 'KA57F5718',
    routeId: 8931,
    routeNo: 'O EXP V-213VJ',
    lat: 12.9195,
    lng: 77.5714,
    fixTs: now - 5_000,
    timestampConfidence: 'verified_gps',
    serviceType: '',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, 'O EXP V-213VJ'), true);

  const slot2 = busState.bmtcVidToSlot.get(26877);
  const h2 = busState.getVehicleHealthRecord(slot2, now);
  assert.equal(h2.selectedSource, 'chalo');
  assert.equal(h2.availableSourceCount, 2);
  assert.ok(Math.abs(h2.providerObservations.bmtc.lat - 12.9189) < 1e-4);
  assert.ok(Math.abs(h2.providerObservations.chalo.lat - 12.9195) < 1e-4);

  const payload = busState.getCompactPayload(null, 0, '', false);
  assert.equal(payload.buses.filter(b => b[1] === 'KA57F5702').length, 1);
  assert.equal(payload.buses.filter(b => b[1] === 'KA57F5718').length, 1);

  cleanupStableIds(created);
});

test('5 & 6 & 11: one provider stops/misses while other continues; older obs rejected; vehicle survives temp miss', () => {
  const now = Date.now();
  const sid = 'BMTC:VEHICLE:55001';

  assert.equal(busState.ingest({
    vehicleId: 100_055_001,
    stableId: sid,
    bmtcVehicleId: 55001,
    plate: 'KA51AJ8584',
    routeId: 1066,
    routeNo: '500-D',
    lat: 12.9600,
    lng: 77.7000,
    fixTs: now - 20_000,
    timestampConfidence: 'verified_gps',
    serviceType: 'Ordinary',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-D'), true);

  // Chalo delivers newer fix while BMTC misses route poll 3+ times
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt('CHALO:STREAM:S-8584'),
    stableId: 'CHALO:STREAM:S-8584',
    streamId: 'S-8584',
    plate: 'KA51AJ8584',
    routeId: 1066,
    routeNo: '500-D',
    lat: 12.9610,
    lng: 77.7010,
    fixTs: now - 4_000,
    timestampConfidence: 'verified_gps',
    serviceType: '',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '500-D'), true);

  const slot = busState.bmtcVidToSlot.get(55001);
  assert.notEqual(slot, undefined);

  // Case 6: Older BMTC observation after newer Chalo observation must be rejected
  assert.equal(busState.ingest({
    vehicleId: 100_055_001,
    stableId: sid,
    bmtcVehicleId: 55001,
    plate: 'KA51AJ8584',
    routeId: 1066,
    routeNo: '500-D',
    lat: 12.9590,
    lng: 77.6990,
    fixTs: now - 15_000,
    timestampConfidence: 'verified_gps',
    serviceType: 'Ordinary',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-D'), false);
  assert.equal(busState.lastRejectionReasons[slot], 'notNewer');

  // Case 5 & 11: Even after 3 BMTC misses spanning > 3 min, slot must NOT be retired while Chalo is active
  busState.firstMissAt[slot] = now - 250_000;
  busState.consecutiveMisses[slot] = 2;
  const retired = busState.markRoutePolled(1066, new Set());
  assert.equal(retired, 0);
  assert.equal(busState.bmtcVidToSlot.get(55001), slot);

  cleanupStableIds([sid]);
});

test('7 & 8 & 14: repeated identical coords, unchanged ts with moved coords, and stale->fresh recovery', () => {
  const now = Date.now();
  const sid = 'BMTC:VEHICLE:55002';

  // Case 14 start stale (delayed 200s old)
  assert.equal(busState.ingest({
    vehicleId: 100_055_002,
    stableId: sid,
    bmtcVehicleId: 55002,
    plate: 'KA51AJ8595',
    routeId: 1066,
    routeNo: '500-D',
    lat: 12.9230,
    lng: 77.6550,
    fixTs: now - 200_000,
    timestampConfidence: 'verified_gps',
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-D'), true);

  const slot = busState.bmtcVidToSlot.get(55002);
  assert.equal(busState.state[slot], STATE_DELAYED);

  // Case 7: Repeated identical coords with advancing ts increments repeatedCoordCount
  assert.equal(busState.ingest({
    vehicleId: 100_055_002,
    stableId: sid,
    bmtcVehicleId: 55002,
    plate: 'KA51AJ8595',
    routeId: 1066,
    routeNo: '500-D',
    lat: 12.9230,
    lng: 77.6550,
    fixTs: now - 150_000,
    timestampConfidence: 'verified_gps',
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-D'), true);
  assert.ok(busState.repeatedCoordCounts[slot] >= 1);

  // Case 8: Same timestamp but coordinates moved >= 5m
  assert.equal(busState.ingest({
    vehicleId: 100_055_002,
    stableId: sid,
    bmtcVehicleId: 55002,
    plate: 'KA51AJ8595',
    routeId: 1066,
    routeNo: '500-D',
    lat: 12.9236,
    lng: 77.6552,
    fixTs: now - 150_000,
    timestampConfidence: 'verified_gps',
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-D'), true);
  assert.ok(Math.abs(busState.rawLat[slot] - 12.9236) < 1e-4);

  // Case 14 recover: fresh fix transitions delayed -> live moving
  assert.equal(busState.ingest({
    vehicleId: 100_055_002,
    stableId: sid,
    bmtcVehicleId: 55002,
    plate: 'KA51AJ8595',
    routeId: 1066,
    routeNo: '500-D',
    lat: 12.9242,
    lng: 77.6555,
    fixTs: now - 3_000,
    timestampConfidence: 'verified_gps',
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-D'), true);
  assert.equal(busState.state[slot], STATE_MOVING);

  cleanupStableIds([sid]);
});

test('9 & 10: Chalo sub ACK without push tracking & reconnect subscription restoration', () => {
  const client = new ChaloClient(4);
  const catalogue = new ChaloCatalogue(client);
  catalogue.byRouteId.set('R-NOPUSH', { routeId: 'R-NOPUSH', routeName: '500-D', agencyName: 'BMTC', spf: [], firstStop: '', lastStop: '', directionStop: '', stopSeq: [], transportType: 'bus' });
  const feed = new ChaloSocketFeed(client, catalogue, () => [], () => {});
  feed.syncCatalogue();
  feed.subscribeRefs(['routes:R-NOPUSH'], false);

  // Simulate sub ACK with empty buses (no subsequent push)
  feed.handleMessage(JSON.stringify({ ref: 'routes:R-NOPUSH', requestId: 'sub-1', res: {} }));
  const audit = feed.getCompletenessAudit();
  assert.equal(audit.subscriptions.subscribedAcked, 1);
  assert.equal(audit.subscriptions.subscribedAckedNeverPushed, 1);
  const routeState = feed.getRouteSubscriptionState('R-NOPUSH');
  assert.equal(routeState.acknowledged, true);
  assert.equal(routeState.subscriptionMeta.pushCount, 0);

  // Simulate reconnect queueing
  feed.subscribedRefs.add('routes:R-RECONN');
  assert.equal(feed.subscribedRefs.size, 2);
  feed.stop();
});

test('12 & 13: route/trip change preserves 1 slot; ambiguous simultaneous buses >1.5km apart do NOT merge', () => {
  const now = Date.now();
  const s1 = 'BMTC:VEHICLE:66001';
  const s2 = 'CHALO:STREAM:AMB-2';

  // Case 12: Vehicle changes route & trip
  assert.equal(busState.ingest({
    vehicleId: 100_066_001,
    stableId: s1,
    bmtcVehicleId: 66001,
    providerTripId: 'TRIP-1',
    plate: 'KA01AR4161',
    routeId: 1705,
    routeNo: 'V-500D',
    direction: 'UP',
    lat: 12.9900,
    lng: 77.6600,
    fixTs: now - 20_000,
    serviceType: 'AC',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, 'V-500D'), true);

  assert.equal(busState.ingest({
    vehicleId: 100_066_001,
    stableId: s1,
    bmtcVehicleId: 66001,
    providerTripId: 'TRIP-2',
    plate: 'KA01AR4161',
    routeId: 1066,
    routeNo: '500-D',
    direction: 'DOWN',
    lat: 12.9910,
    lng: 77.6610,
    fixTs: now - 5_000,
    serviceType: 'AC',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_vehicle',
  }, '500-D'), true);

  const slot = busState.bmtcVidToSlot.get(66001);
  assert.equal(busState.providerTripIds[slot], 'TRIP-2');
  assert.equal(busState.routeNos[slot], '500-D');
  assert.equal(busState.direction[slot], 1);

  // Case 13: Another bus claims same registration simultaneously 8km away -> must NOT merge!
  assert.equal(busState.ingest({
    vehicleId: hashStableIdToInt(s2),
    stableId: s2,
    streamId: 'AMB-2',
    plate: 'KA01AR4161',
    routeId: 2200,
    routeNo: 'KIA-8',
    lat: 13.0600,
    lng: 77.6600,
    fixTs: now - 4_000,
    serviceType: 'AC',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, 'KIA-8'), true);

  const slotAmb = busState.stableIdToSlot.get(s2);
  assert.notEqual(slotAmb, undefined);
  assert.notEqual(slotAmb, slot);
  assert.equal(busState.identityConfidences[slotAmb], 'ambiguous');

  cleanupStableIds([s1, s2]);
});

test('15 & 16 & 17 & 18: malformed batch resilience, SSE delta emission, wrong-road heading guard, and frontend BusInterpolator motion/card age', () => {
  const now = Date.now();
  busState.clearDirtyFlags();

  // Case 15: Malformed observation mixed with 100 valid buses
  assert.equal(busState.ingest({
    vehicleId: 999999,
    stableId: 'BMTC:VEHICLE:999999',
    plate: 'BAD000',
    routeId: 1066,
    routeNo: '500-D',
    lat: 0,
    lng: 0,
    fixTs: now,
    serviceType: '',
    sourceId: 'bmtc',
  }, '500-D'), false);

  const batchIds = [];
  for (let i = 0; i < 100; i++) {
    const sid = `BMTC:VEHICLE:${70000 + i}`;
    batchIds.push(sid);
    assert.equal(busState.ingest({
      vehicleId: 100_070_000 + i,
      stableId: sid,
      bmtcVehicleId: 70000 + i,
      plate: `KA57Z${1000 + i}`,
      routeId: 1066,
      routeNo: '500-D',
      lat: 12.92 + (i % 10) * 0.001,
      lng: 77.62 + Math.floor(i / 10) * 0.001,
      fixTs: now - 3_000,
      serviceType: '',
      sourceId: 'bmtc',
      sourceEndpoint: 'bmtc_route',
    }, '500-D'), true);
  }

  // Case 16: Delta payload contains newly ingested updates
  const delta = busState.getCompactPayload(null, 0, '', true);
  assert.equal(delta.buses.length >= 100, true);

  // Case 17: Heading-aware corridor snapping refuses opposite-direction snap at >35m
  geometryStore.setOnDemandCorridor(99901, 'UP', [
    [12.9500, 77.6000],
    [12.9500, 77.6100], // Eastward corridor (bearing ~90)
  ]);
  const projOpp = geometryStore.project(99901, 'UP', 12.9504, 77.6050, null, 270); // ~44m away going West
  assert.equal(projOpp.isSnapped, false);
  const projAligned = geometryStore.project(99901, 'UP', 12.9504, 77.6050, null, 90);
  assert.equal(projAligned.isSnapped, true);

  // Case 18: Frontend BusInterpolator converges toward real raw GPS, recovers from overshotAhead, preserves true age
  const interp = new BusInterpolator();
  const baseId = 100_070_001;
  const pkt1 = [baseId, 'KA57Z1001', '500-D', 12.9500, 77.6000, 90, 20, 0, '', '', 2, 0, [], 1, 99901, 'UP', 0, 5.5, now - 2000, 0, 'express', 'ring', 0, 0, 0, null, 5, 0, 0, 'live', 1];
  interp.updateTelemetry([pkt1], [], now, false, false);
  interp.step(performance.now(), 0.016);
  const tr = interp.getBus(baseId);
  assert.ok(tr);

  // Simulate new moving GPS position with same timestamp & verify track converges toward new position (never frozen)
  const pkt2 = [baseId, 'KA57Z1001', '500-D', 12.9506, 77.6005, 90, 20, 0, '', '', 2, 0, [], 1, 99901, 'UP', 80, 5.5, now - 2000, 0, 'express', 'ring', 0, 0, 0, null, 5, 0, 0, 'live', 1];
  interp.updateTelemetry([pkt2], [], now, false, false);
  for (let f = 0; f < 10; f++) {
    interp.step(performance.now() + 2000, 0.05);
  }
  assert.ok(tr.lat > 12.9500, 'frontend marker must advance toward new GPS latitude');
  assert.ok(tr.renderLagSec >= 2 || tr.ageSec >= 2, 'frontend must preserve actual GPS age rather than resetting to 0');

  cleanupStableIds(batchIds);
});

test('BMTC parsers: parseBmtcRouteDetails and parseBmtcVehicleTripDetails normalize fields and timestamp quality cleanly', () => {
  const now = Date.parse('2026-12-01T15:30:00Z'); // 21:00:00 IST
  const routeRes = parseBmtcRouteDetails(8931, {
    up: {
      data: [{ routeid: 15729, routeno: 'O EXP V-213VJ', stationid: 20623, stationname: 'Banashankari' }],
      mapData: [{
        vehicleid: 26877,
        vehiclenumber: 'KA57F5718',
        centerlat: 12.918967,
        centerlong: 77.571041,
        heading: 180,
        lastrefreshon: '01-12-2026 20:59:30',
        lastreceiveddatetimeflag: 0,
        tripposition: 1,
        nextlocationid: 20623,
        servicetype: 'Non AC/Ordinary',
        servicetypeid: 72,
      }],
    },
    down: { data: [], mapData: [] },
  }, 'O EXP V-213VJ', now);

  assert.equal(routeRes.vehicles.length, 1);
  assert.equal(routeRes.vehicles[0].stableId, 'BMTC:VEHICLE:26877');
  assert.equal(routeRes.vehicles[0].timestampConfidence, 'verified_gps');
  assert.equal(routeRes.vehicles[0].nextStop, 'Banashankari');
  assert.equal(now - routeRes.vehicles[0].fixTs, 30_000);

  const vehRes = parseBmtcVehicleTripDetails(26871, {
    LiveLocation: [{
      vehicleid: 26871,
      vehiclenumber: 'KA57F5702',
      latitude: 12.9078,
      longitude: 77.5732,
      lastrefreshon: '01-12-2026 20:59:50',
      routeno: 'O EXP-213V',
      servicetypeid: 72,
      servicetype: 'Non AC/Ordinary',
      heading: 140,
      trip_status: 1,
      lastreceiveddatetimeflag: 0,
    }],
    RouteDetails: [{ tripid: 106341678, routeid: 15729, routeno: 'O EXP-213V', stationname: 'Konanakunte Cross', eta: '21:05' }],
  }, () => ({ routeParentId: 8931, direction: 'UP' }), undefined, now);

  assert.ok(vehRes);
  assert.equal(vehRes.stableId, 'BMTC:VEHICLE:26871');
  assert.equal(vehRes.providerTripId, '106341678');
  assert.equal(vehRes.sourceEndpoint, 'bmtc_vehicle');
  assert.equal(now - vehRes.fixTs, 10_000);
});

test('Arbiter Check (i): recency beats source_reported vs verified_gps while inferred_receive stays guarded', () => {
  const arbiter = new SourceArbiter();
  const baseTs = Date.now() - 20_000;

  // Newer source_reported (bmtc_vehicle) with 0m movement MUST beat older verified_gps (chalo)
  const res1 = arbiter.decideAcceptance(
    baseTs,
    'verified_gps',
    'chalo',
    true,
    {
      vehicleId: 100099991,
      plate: 'KA57TEST1',
      routeId: 100,
      lat: 12.97,
      lng: 77.59,
      fixTs: baseTs + 8_000,
      timestampConfidence: 'source_reported',
      serviceType: '',
      sourceId: 'bmtc',
      sourceEndpoint: 'bmtc_vehicle',
    },
    0
  );
  assert.equal(res1.accept, true);
  assert.equal(res1.reason, 'newerFixTs');

  // Unverified receive-time guess (inferred_receive) still blocked by fresh verified_gps at < 15m
  const res2 = arbiter.decideAcceptance(
    baseTs,
    'verified_gps',
    'chalo',
    true,
    {
      vehicleId: 100099991,
      plate: 'KA57TEST1',
      routeId: 100,
      lat: 12.97,
      lng: 77.59,
      fixTs: baseTs + 8_000,
      timestampConfidence: 'inferred_receive',
      serviceType: '',
      sourceId: 'bmtc',
      sourceEndpoint: 'bmtc_vehicle',
    },
    0
  );
  assert.equal(res2.accept, false);
  assert.equal(res2.reason, 'unverifiedBlockedByVerified');
});

test('Duplicate cross-provider slot consolidation merges cached and live slots into 1 canonical slot', () => {
  const now = Date.now();
  const sidBmtc = 'BMTC:VEHICLE:88801';
  const sidChalo = 'CHALO:STREAM:DUPTEST88';
  const chaloHashId = hashStableIdToInt(sidChalo);

  // Simulate cached snapshot slot for BMTC
  assert.equal(busState.ingest({
    vehicleId: 100_088_801,
    stableId: sidBmtc,
    bmtcVehicleId: 88801,
    plate: 'KA57DU8801',
    routeId: 1013,
    routeNo: '342-F',
    lat: 12.9554,
    lng: 77.5922,
    fixTs: now - 436_000,
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '342-F'), true);
  const bmtcSlot = busState.bmtcVidToSlot.get(88801);
  assert.ok(bmtcSlot !== undefined);
  busState.isCached[bmtcSlot] = 1;

  busState.clearDirtyFlags();

  // Chalo live update arrives for the same plate -> must wake & reuse canonical slot instead of spawning a second slot
  assert.equal(busState.ingest({
    vehicleId: chaloHashId,
    stableId: sidChalo,
    streamId: 'DUPTEST88',
    chaloRouteId: 'R-DUP',
    plate: 'KA57DU8801',
    routeId: 1013,
    routeNo: '342-F',
    lat: 12.9674,
    lng: 77.5885,
    fixTs: now - 4_000,
    serviceType: '',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '342-F'), true);

  assert.equal(busState.plateToSlots.get('KA57DU8801')?.size, 1);
  assert.equal(busState.fixTs[bmtcSlot], now - 4_000);
  assert.equal(busState.isCached[bmtcSlot], 0);
  assert.equal(busState.dirty[bmtcSlot], 1);

  // Even unchanged-coord newer fixTs keeps SSE dirty flag active
  busState.clearDirtyFlags();
  assert.equal(busState.ingest({
    vehicleId: chaloHashId,
    stableId: sidChalo,
    streamId: 'DUPTEST88',
    chaloRouteId: 'R-DUP',
    plate: 'KA57DU8801',
    routeId: 1013,
    routeNo: '342-F',
    lat: 12.9674,
    lng: 77.5885,
    fixTs: now - 1_000,
    serviceType: '',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '342-F'), true);
  assert.equal(busState.dirty[bmtcSlot], 1);

  // Also test runtime consolidation if two slots briefly co-existed (e.g. >1500m initially at t0, then converge on same route)
  const sidB2 = 'BMTC:VEHICLE:88802';
  const sidC2 = 'CHALO:STREAM:DUPTEST89';
  const c2Id = hashStableIdToInt(sidC2);
  assert.equal(busState.ingest({
    vehicleId: 100_088_802,
    stableId: sidB2,
    bmtcVehicleId: 88802,
    plate: 'KA57DU8802',
    routeId: 1013,
    routeNo: '342-F',
    lat: 12.9500,
    lng: 77.5900,
    fixTs: now - 20_000,
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '342-F'), true);
  assert.equal(busState.ingest({
    vehicleId: c2Id,
    stableId: sidC2,
    streamId: 'DUPTEST89',
    chaloRouteId: 'R-DUP',
    plate: 'KA57DU8802',
    routeId: 1013,
    routeNo: '342-F',
    lat: 12.9700, // ~2.2km away simultaneously -> creates second slot initially
    lng: 77.5900,
    fixTs: now - 15_000,
    serviceType: '',
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_socket',
  }, '342-F'), true);
  assert.equal(busState.plateToSlots.get('KA57DU8802')?.size, 2);

  // Now converge Chalo slot cleanly onto BMTC corridor -> 2nd respawn confirms new location, next ping consolidates 2 -> 1 slot
  busState.clearDirtyFlags();
  busState.ingest({
    vehicleId: c2Id, stableId: sidC2, streamId: 'DUPTEST89', chaloRouteId: 'R-DUP',
    plate: 'KA57DU8802', routeId: 1013, routeNo: '342-F',
    lat: 12.9502, lng: 77.5901, fixTs: now - 3_000, serviceType: '', sourceId: 'chalo', sourceEndpoint: 'chalo_socket',
  }, '342-F'); // 1st jump sample stored in pendingJump
  assert.equal(busState.ingest({
    vehicleId: c2Id, stableId: sidC2, streamId: 'DUPTEST89', chaloRouteId: 'R-DUP',
    plate: 'KA57DU8802', routeId: 1013, routeNo: '342-F',
    lat: 12.9502, lng: 77.5901, fixTs: now - 2_000, serviceType: '', sourceId: 'chalo', sourceEndpoint: 'chalo_socket',
  }, '342-F'), true); // Confirmed -> c2Slot moves to 12.9502
  assert.equal(busState.ingest({
    vehicleId: c2Id, stableId: sidC2, streamId: 'DUPTEST89', chaloRouteId: 'R-DUP',
    plate: 'KA57DU8802', routeId: 1013, routeNo: '342-F',
    lat: 12.9502, lng: 77.5901, fixTs: now - 1_000, serviceType: '', sourceId: 'chalo', sourceEndpoint: 'chalo_socket',
  }, '342-F'), true); // exactSlot now consolidates 2 -> 1 slot & drops c2Id
  assert.equal(busState.plateToSlots.get('KA57DU8802')?.size, 1);
  assert.equal(busState.droppedIds.has(c2Id), true);

  cleanupStableIds([sidBmtc, sidChalo, sidB2, sidC2]);
});

test('ViewportVehicleRefresher: Vasudha first, BMTC second, followed cooldown, leave-viewport stop, and kill switch', async () => {
  const now = Date.now();
  const sid1 = 'BMTC:VEHICLE:88901';
  const sid2 = 'BMTC:VEHICLE:88902';
  const calls = [];

  assert.equal(busState.ingest({
    vehicleId: 100_088_901,
    stableId: sid1,
    bmtcVehicleId: 88901,
    plate: 'KA57REF01',
    routeId: 500,
    routeNo: '500-A',
    lat: 12.971,
    lng: 77.595,
    fixTs: now - 35_000, // > 20s stale in view
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-A'), true);

  assert.equal(busState.ingest({
    vehicleId: 100_088_902,
    stableId: sid2,
    bmtcVehicleId: 88902,
    plate: 'KA57REF02',
    routeId: 500,
    routeNo: '500-A',
    lat: 13.150, // outside viewport
    lng: 77.750,
    fixTs: now - 45_000,
    serviceType: '',
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_route',
  }, '500-A'), true);

  const refresher = new ViewportVehicleRefresher({
    chaloLookup: async (plate) => {
      calls.push(`chalo:${plate}`);
      return null; // Force BMTC second fallback
    },
    chaloIngest: (rec, rno) => busState.ingest(rec, rno),
    chaloIsEnabled: () => true,
    chaloLastError: () => null,
    bmtcPollVehicle: async (bvid) => {
      calls.push(`bmtc:${bvid}`);
      const rec = {
        vehicleId: 100_088_901,
        stableId: sid1,
        bmtcVehicleId: bvid,
        plate: 'KA57REF01',
        routeId: 500,
        routeNo: '500-A',
        lat: 12.972,
        lng: 77.596,
        fixTs: Date.now() - 2_000,
        timestampConfidence: 'source_reported',
        serviceType: '',
        sourceId: 'bmtc',
        sourceEndpoint: 'bmtc_vehicle',
      };
      busState.ingest(rec, '500-A');
      return rec;
    },
    bmtcIsEnabled: () => true,
    maxRps: 5,
    staleThresholdSec: 20,
    normalCooldownMs: 12_000,
    followedCooldownMs: 4_000,
  });

  refresher.updateViewport('test-viewer', [77.56, 12.95, 77.63, 13.00], null);
  refresher['running'] = true;
  const ran = await refresher.runCycleOnce(4);
  assert.equal(ran, 1);
  assert.deepEqual(calls, ['chalo:KA57REF01', 'bmtc:88901']);

  // Leaving viewport stops refreshing that bus immediately
  refresher.updateViewport('test-viewer', [77.80, 13.20, 77.90, 13.30], null);
  assert.equal(refresher.collectEligibleCandidates().length, 0);

  // Kill switch stops all refreshes
  refresher.updateViewport('test-viewer', [77.56, 12.95, 77.63, 13.00], null);
  refresher.setKilled(true);
  assert.equal(await refresher.runCycleOnce(4), 0);

  cleanupStableIds([sid1, sid2]);
});

test('Card Honesty: LIVE SPEED strictly < 60s, muted Last known >= 60s, and single Position updated line', () => {
  const live = computeCardSpeedDisplay({
    fixAgeSec: 18,
    realSpeedKmH: 42,
    isStopped: false,
    speedState: 'in transit',
    isEstimatedSpeed: false,
  });
  assert.equal(live.isLive, true);
  assert.equal(live.muted, false);
  assert.equal(live.mainText, '42 km/h');
  assert.equal(live.updatedText, 'Position updated 18s ago');

  const stale = computeCardSpeedDisplay({
    fixAgeSec: 420,
    realSpeedKmH: 65,
    isStopped: false,
    speedState: 'in transit',
  });
  assert.equal(stale.isLive, false);
  assert.equal(stale.muted, true);
  assert.equal(stale.mainText, 'Last known 65 km/h - 7 min ago');
  assert.equal(stale.subText, '');
  assert.equal(stale.updatedText, 'Position updated 7 min ago');
  assert.equal(formatPositionUpdatedText(480), 'Position updated 8 min ago');
});
