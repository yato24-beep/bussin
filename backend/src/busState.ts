import fs from 'fs';
import { CONFIG } from './config.js';
import { geometryStore } from './geometryStore.js';
import { SourceArbiter } from './sources/arbiter.js';
import { classifyBusType } from '../routeClassifier.js';
import type { NormalizedVehicleRecord, SourceEndpoint, SourceId, TimestampConfidence } from './sources/types.js';

export const MAX_BUS_SLOTS = 15000;
export const STATE_MOVING = 0;
export const STATE_STOPPED = 1;
export const STATE_DELAYED = 2;
export const STATE_PARKED = 3;

const TYPE_TO_NUM: Record<string, number> = { standard: 0, ac: 1, express: 2, feeder: 3 };
const NUM_TO_TYPE = ['standard', 'ac', 'express', 'feeder'];
const SUB_TO_NUM: Record<string, number> = { std: 0, ac: 1, mf: 2, exp: 3, ring: 4, g: 5, kbs: 6 };
const NUM_TO_SUB = ['std', 'ac', 'mf', 'exp', 'ring', 'g', 'kbs'];

const ENDPOINT_CODE: Record<SourceEndpoint, number> = {
  chalo_socket: 0,
  chalo_nearby: 1,
  chalo_vasudha: 2,
  chalo_eta: 3,
  bmtc_route: 4,
  bmtc_vehicle: 5,
};

const CODE_TO_ENDPOINT: Record<number, SourceEndpoint> = {
  0: 'chalo_socket',
  1: 'chalo_nearby',
  2: 'chalo_vasudha',
  3: 'chalo_eta',
  4: 'bmtc_route',
  5: 'bmtc_vehicle',
};

export type IdentityConfidence = 'strong' | 'corroborated' | 'stream' | 'plate_inferred' | 'ambiguous';

export interface ProviderObsSnapshot {
  sourceId: SourceId;
  sourceEndpoint: SourceEndpoint;
  providerVehicleId: string;
  providerTripId?: string;
  providerRouteId?: string;
  routeNo: string;
  lat: number;
  lng: number;
  fixTs: number;
  receivedAt: number;
  timestampConfidence: TimestampConfidence;
  staleFlag?: number;
  heading?: number;
  speedKmh?: number;
  obsCount: number;
  distinctFixCount: number;
  repeatedCoordCount: number;
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizePlate(raw: string): string {
  return String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '');
}

function isRealRegistration(normPlate: string): boolean {
  if (!normPlate || normPlate.length < 7 || normPlate.length > 12) return false;
  if (/^BMTC\d*$/i.test(normPlate)) return false;
  if (/^(NA|NAN|NULL|NONE|UNKNOWN|0+)$/i.test(normPlate)) return false;
  // Standard Indian vehicle registration: 2-letter state + 2-digit RTO + optional series letters + 3-4 trailing digits (e.g. KA57F5718)
  return /^[A-Z]{2}\d{2}[A-Z]{0,3}\d{3,4}$/.test(normPlate);
}

function normalizeRouteToken(r?: string): string {
  return String(r || '')
    .toUpperCase()
    .replace(/\s+(UP|DOWN)$/i, '')
    .replace(/[\s\-_/]+/g, '')
    .trim();
}

function routesCompatible(a?: string, b?: string, aParentId = 0, bParentId = 0): boolean {
  if (aParentId > 0 && bParentId > 0 && aParentId === bParentId) return true;
  const na = normalizeRouteToken(a);
  const nb = normalizeRouteToken(b);
  if (!na || !nb) return true; // One side lacks route metadata (e.g., Vasudha point lookup)
  if (na === nb) return true;
  // Strip OEXP / EXP prefix when comparing e.g. OEXPV213VJ vs 213VJ or V500D vs 500D
  const stripExp = (s: string) => s.replace(/^O?EXP/, '');
  const sa = stripExp(na);
  const sb = stripExp(nb);
  if (sa && sb && (sa === sb || sa.includes(sb) || sb.includes(sa))) return true;
  return false;
}

function authorityRank(stableKey: string): number {
  if (stableKey.startsWith('BMTC:VEHICLE:')) return 5;
  if (stableKey.startsWith('CHALO:VEHICLE:')) return 4;
  if (stableKey.startsWith('CHALO:DEVICE:')) return 3;
  if (stableKey.startsWith('CHALO:STREAM:')) return 2;
  if (stableKey.startsWith('CHALO:PLATE:')) return 1;
  return 0;
}

export class BusStateStore {
  // Struct-of-Arrays (SoA) typed arrays for up to 15,000 buses
  public readonly ids = new Int32Array(MAX_BUS_SLOTS);
  public readonly fixTs = new Float64Array(MAX_BUS_SLOTS);
  public readonly lastSeen = new Float64Array(MAX_BUS_SLOTS);
  public readonly lat = new Float32Array(MAX_BUS_SLOTS);
  public readonly lng = new Float32Array(MAX_BUS_SLOTS);
  public readonly rawLat = new Float32Array(MAX_BUS_SLOTS);
  public readonly rawLng = new Float32Array(MAX_BUS_SLOTS);
  public readonly s = new Float32Array(MAX_BUS_SLOTS);
  public readonly speedMs = new Float32Array(MAX_BUS_SLOTS);
  public readonly obsSpeedMs = new Float32Array(MAX_BUS_SLOTS);
  public readonly heading = new Float32Array(MAX_BUS_SLOTS);
  public readonly perpDist = new Float32Array(MAX_BUS_SLOTS);
  public readonly routeParentId = new Int32Array(MAX_BUS_SLOTS);
  public readonly state = new Uint8Array(MAX_BUS_SLOTS); // 0=moving,1=stopped,2=delayed,3=parked
  public readonly direction = new Uint8Array(MAX_BUS_SLOTS); // 0=UP,1=DOWN
  public readonly typeClass = new Uint8Array(MAX_BUS_SLOTS);
  public readonly subFamily = new Uint8Array(MAX_BUS_SLOTS);
  public readonly serviceTypeId = new Uint16Array(MAX_BUS_SLOTS);
  public readonly isDetour = new Uint8Array(MAX_BUS_SLOTS);
  public readonly isSnapped = new Uint8Array(MAX_BUS_SLOTS);
  public readonly isExpress = new Uint8Array(MAX_BUS_SLOTS);
  public readonly isCached = new Uint8Array(MAX_BUS_SLOTS);
  public readonly staleFlag = new Int8Array(MAX_BUS_SLOTS).fill(-1);
  public readonly sourceId = new Uint8Array(MAX_BUS_SLOTS); // 1=chalo, 2=bmtc
  public readonly sourceEndpointCode = new Uint8Array(MAX_BUS_SLOTS);
  public readonly chaloFixTs = new Float64Array(MAX_BUS_SLOTS);
  public readonly bmtcFixTs = new Float64Array(MAX_BUS_SLOTS);
  public readonly dirty = new Uint8Array(MAX_BUS_SLOTS);
  public readonly distinctFixCounts = new Uint32Array(MAX_BUS_SLOTS);
  public readonly repeatedCoordCounts = new Uint32Array(MAX_BUS_SLOTS);
  public readonly rejectedCounts = new Uint32Array(MAX_BUS_SLOTS);

  // Parallel string/metadata arrays
  public readonly plates: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly stableIds: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly bmtcVehicleIds: number[] = new Array(MAX_BUS_SLOTS).fill(0);
  public readonly chaloVehicleIds: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly chaloDeviceIds: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly chaloRouteIds: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly streamIds: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly providerTripIds: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly routeNos: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly nextStops: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly etas: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly timestampConfidences: TimestampConfidence[] = new Array(MAX_BUS_SLOTS).fill('verified_gps');
  public readonly identityConfidences: IdentityConfidence[] = new Array(MAX_BUS_SLOTS).fill('stream');
  public readonly lastRejectionReasons: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly typeCodes: number[] = new Array(MAX_BUS_SLOTS).fill(0);
  public readonly gridCellKeys: number[] = new Array(MAX_BUS_SLOTS).fill(0);
  public readonly stationaryCount: Uint8Array = new Uint8Array(MAX_BUS_SLOTS);
  public readonly offRouteCount: Uint8Array = new Uint8Array(MAX_BUS_SLOTS);
  public readonly consecutiveMisses: Uint8Array = new Uint8Array(MAX_BUS_SLOTS);
  public readonly firstMissAt: Float64Array = new Float64Array(MAX_BUS_SLOTS);

  private lastSourceObs = new Map<number, { bmtc?: ProviderObsSnapshot; chalo?: ProviderObsSnapshot }>();
  private lastSeenRouteHistory = new Map<number, { routeId: number; ts: number }[]>();
  private recentlyRetired = new Map<number, { routeId: number; retiredAt: number }>();
  public retirementLog: { vehicleId: number; plate: string; routeId: number; routeNo: string; retiredAt: string; lastUpstreamTs: string; seenOnOtherRoute10m: boolean; missSpanSec: number }[] = [];
  public ghostStats = { totalRetirements: 0, falseRetirements: 0, deferredBy3MinRule: 0, deferredByOtherRouteRule: 0, deferredByOtherSourceRule: 0 };

  public idToSlot = new Map<number, number>();
  public stableIdToSlot = new Map<string, number>();
  public providerKeyToSlot = new Map<string, number>();
  public bmtcVidToSlot = new Map<number, number>();
  public chaloDeviceIdToSlot = new Map<string, number>();
  public streamIdToSlot = new Map<string, number>();
  public plateToSlot = new Map<string, number>();
  public plateToSlots = new Map<string, Set<number>>();
  public plateToBmtcVehicleId = new Map<string, number>();

  // Bounded targeted vehicle/route trace (populated dynamically via /debug/vehicle/:query)
  public traceQueries = new Set<string>();
  public identityUpgrades = 0;
  public crossSourceMerges = 0;
  public ambiguousIdentityEvents = 0;
  public traceEvents: Array<{
    ts: number;
    vehicleId: number;
    stableId: string;
    plate: string;
    streamId: string;
    bmtcVehicleId?: number;
    chaloRouteId: string;
    routeName: string;
    direction: string;
    lat: number;
    lng: number;
    fixTs: number;
    timestampConfidence: string;
    sourceId: SourceId;
    sourceEndpoint: string;
    outcome: 'accepted' | 'merged' | 'rejected';
    reason?: string;
    canonicalSlot?: number;
  }> = [];
  public traceStats = {
    received: 0,
    merged: 0,
    rejected: 0,
    distinctVehicleIds: new Set<number>(),
    distinctStreamIds: new Set<string>(),
    distinctRouteIds: new Set<string>(),
  };

  // Ping ledger instrumentation (for fixed-viewport + 20-oldest forensic gap capture)
  public ledgerConfig: {
    active: boolean;
    startedAt: number;
    bbox: [number, number, number, number] | null;
    targetIds: Set<number>;
    targetRouteIds: Set<number>;
    maxRows: number;
  } = { active: false, startedAt: 0, bbox: null, targetIds: new Set(), targetRouteIds: new Set(), maxRows: 40000 };

  public ledgerRows: Array<{
    ts: number;
    vehicleId: number;
    slot: number;
    plate: string;
    routeNo: string;
    routeParentId: number;
    provider: string;
    sourceId: SourceId;
    rawFixTs: number;
    fixTs: number;
    receivedAt: number;
    fixMinusRecvMs: number;
    tsConfidence: string;
    displayedFixTsBefore: number;
    displayedConfBefore: string;
    movedM: number;
    decision: 'accepted' | 'merged' | 'rejected';
    reason: string;
    ambiguousUnmerged?: boolean;
    lat: number;
    lng: number;
    rawLat: number;
    rawLng: number;
    isSnapped?: boolean;
    isDetour?: boolean;
  }> = [];

  public ledgerSseEvents: Array<{ ts: number; vehicleIds: number[]; isDelta: boolean }> = [];
  public ledgerRoutePolls: Array<{ ts: number; sourceId: SourceId; endpoint: string; routeParentId: number; chaloRouteId?: string; vehicleCount: number; vehicleId?: number }> = [];

  startLedger(bbox: [number, number, number, number] | null, oldestN = 20): { startedAt: number; bbox: [number, number, number, number] | null; trackedInViewCount: number; oldestIds: number[] } {
    const now = Date.now();
    this.ledgerRows = [];
    this.ledgerSseEvents = [];
    this.ledgerRoutePolls = [];
    const targetIds = new Set<number>();
    const targetRouteIds = new Set<number>();
    const inView: Array<{ id: number; fixTs: number }> = [];
    for (const slot of this.getDeduplicatedSlots()) {
      if (this.isCached[slot] === 1) continue;
      const lat = this.rawLat[slot];
      const lng = this.rawLng[slot];
      if (!bbox || (lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3])) {
        const id = this.ids[slot];
        targetIds.add(id);
        if (this.routeParentId[slot] > 0) targetRouteIds.add(this.routeParentId[slot]);
        inView.push({ id, fixTs: this.fixTs[slot] });
      }
    }
    inView.sort((a, b) => a.fixTs - b.fixTs);
    const oldestIds = inView.slice(0, oldestN).map(x => x.id);
    this.ledgerConfig = { active: true, startedAt: now, bbox, targetIds, targetRouteIds, maxRows: 40000 };
    return { startedAt: now, bbox, trackedInViewCount: targetIds.size, oldestIds };
  }

  stopLedger(): void {
    this.ledgerConfig.active = false;
  }

  private matchesLedger(lat: number, lng: number, vehicleId: number, routeParentId = 0): boolean {
    if (!this.ledgerConfig.active) return false;
    if (this.ledgerConfig.targetIds.has(vehicleId)) {
      if (routeParentId > 0) this.ledgerConfig.targetRouteIds.add(routeParentId);
      return true;
    }
    const b = this.ledgerConfig.bbox;
    if (!b) return true;
    if (lng >= b[0] && lng <= b[2] && lat >= b[1] && lat <= b[3]) {
      this.ledgerConfig.targetIds.add(vehicleId);
      if (routeParentId > 0) this.ledgerConfig.targetRouteIds.add(routeParentId);
      return true;
    }
    return false;
  }

  recordSourceRoutePoll(sourceId: SourceId, endpoint: string, routeParentId: number, vehicleCount: number, chaloRouteId?: string, vehicleId?: number): void {
    if (!this.ledgerConfig.active) return;
    const isVehiclePoll = Boolean(vehicleId && this.ledgerConfig.targetIds.has(vehicleId));
    const isTargetRoutePoll = routeParentId > 0 && this.ledgerConfig.targetRouteIds.has(routeParentId);
    if (!isVehiclePoll && !isTargetRoutePoll) return;
    if (this.ledgerRoutePolls.length < 30000) {
      this.ledgerRoutePolls.push({ ts: Date.now(), sourceId, endpoint, routeParentId, chaloRouteId, vehicleCount, vehicleId });
    }
  }

  recordSseEmit(vehicleIds: number[], isDelta = true): void {
    if (!this.ledgerConfig.active || vehicleIds.length === 0) return;
    const matched = vehicleIds.filter(id => this.ledgerConfig.targetIds.has(id));
    if (matched.length > 0 && this.ledgerSseEvents.length < 10000) {
      this.ledgerSseEvents.push({ ts: Date.now(), vehicleIds: matched, isDelta });
    }
  }
  public livePolledRoutes = new Set<number>();
  public chaloRouteHitAt = new Map<number, number>();
  public bmtcRouteHitAt = new Map<number, number>();
  private freeSlots: number[] = [];
  private activeCount = 0;

  // 0.02° spatial grid index for bbox queries
  private grid = new Map<number, Set<number>>();

  // Per-(routeParentId, istHour) learned speed profile (m/s) in compact Float32Array
  private speedProfile = new Map<number, Float32Array>();

  public readonly arbiter = new SourceArbiter();
  public droppedIds = new Set<number>();
  public newFixTimestamps: number[] = [];
  public decisionCounts = {
    accepted: 0,
    newRecordsCreated: 0,
    existingRecordsUpdated: 0,
    notNewer: 0,
    invalidCoords: 0,
    noiseJump: 0,
    unverifiedBlocked: 0,
    ambiguousUnmerged: 0,
    retiredAfter3Misses: 0,
  };
  public snapshotTimestamp = 0;
  private pendingJump = new Map<number, { lat: number; lng: number; ts: number }>();

  constructor() {
    for (let i = MAX_BUS_SLOTS - 1; i >= 0; i--) {
      this.freeSlots.push(i);
    }
  }

  public readonly receiptAgeSumByClass: Record<string, number> = { standard: 0, ac: 0, express: 0, feeder: 0 };
  public readonly receiptAgeCountByClass: Record<string, number> = { standard: 0, ac: 0, express: 0, feeder: 0 };
  public onRouteDiscovered?: (routeId: number, routeNo: string) => void;

  registerBmtcPlateMapping(rawPlate: string, vehicleId: number): void {
    const p = normalizePlate(rawPlate);
    if (isRealRegistration(p) && vehicleId > 0) {
      this.plateToBmtcVehicleId.set(p, vehicleId);
    }
  }

  hasFreshBusForRoute(routeId: number, maxAgeSec = 1800): boolean {
    const now = Date.now();
    for (const slot of this.idToSlot.values()) {
      if (this.isCached[slot] === 0 && this.routeParentId[slot] === routeId) {
        if ((now - this.fixTs[slot]) <= maxAgeSec * 1000) return true;
      }
    }
    return false;
  }

  get size(): number {
    return this.activeCount;
  }

  private gridKey(lat: number, lng: number): number {
    const iy = Math.floor(lat * 50);
    const ix = Math.floor(lng * 50);
    return (iy << 16) ^ ix;
  }

  private updateGrid(slot: number, lat: number, lng: number): void {
    const newKey = this.gridKey(lat, lng);
    const oldKey = this.gridCellKeys[slot];
    if (oldKey !== 0 && oldKey !== newKey) {
      this.grid.get(oldKey)?.delete(slot);
    }
    let set = this.grid.get(newKey);
    if (!set) { set = new Set(); this.grid.set(newKey, set); }
    set.add(slot);
    this.gridCellKeys[slot] = newKey;
  }

  private allocSlot(vehicleId: number): number {
    const existing = this.idToSlot.get(vehicleId);
    if (existing !== undefined) return existing;
    if (this.freeSlots.length === 0) {
      let oldestSlot = -1;
      let oldestTs = Infinity;
      for (const s of this.idToSlot.values()) {
        if (this.lastSeen[s] < oldestTs) {
          oldestTs = this.lastSeen[s];
          oldestSlot = s;
        }
      }
      if (oldestSlot >= 0) this.deleteSlot(oldestSlot);
    }
    const slot = this.freeSlots.pop()!;
    this.idToSlot.set(vehicleId, slot);
    this.ids[slot] = vehicleId;
    this.distinctFixCounts[slot] = 0;
    this.repeatedCoordCounts[slot] = 0;
    this.rejectedCounts[slot] = 0;
    this.lastRejectionReasons[slot] = '';
    this.bmtcVehicleIds[slot] = 0;
    this.chaloDeviceIds[slot] = '';
    this.providerTripIds[slot] = '';
    this.bmtcFixTs[slot] = 0;
    this.chaloFixTs[slot] = 0;
    this.activeCount++;
    return slot;
  }

  private deleteSlot(slot: number): void {
    const id = this.ids[slot];
    if (!id) return;
    this.idToSlot.delete(id);
    const normPlate = normalizePlate(this.plates[slot] || '');
    if (normPlate) {
      if (this.plateToSlot.get(normPlate) === slot) this.plateToSlot.delete(normPlate);
      this.plateToSlots.get(normPlate)?.delete(slot);
      if (this.plateToSlots.get(normPlate)?.size === 0) this.plateToSlots.delete(normPlate);
    }
    const sid = this.stableIds[slot];
    if (sid && this.stableIdToSlot.get(sid) === slot) this.stableIdToSlot.delete(sid);
    if (sid && this.providerKeyToSlot.get(sid) === slot) this.providerKeyToSlot.delete(sid);
    const bvid = this.bmtcVehicleIds[slot];
    if (bvid > 0) {
      if (this.bmtcVidToSlot.get(bvid) === slot) this.bmtcVidToSlot.delete(bvid);
      if (this.providerKeyToSlot.get(`BMTC:VEHICLE:${bvid}`) === slot) this.providerKeyToSlot.delete(`BMTC:VEHICLE:${bvid}`);
    }
    const cvid = this.chaloVehicleIds[slot];
    if (cvid && this.providerKeyToSlot.get(`CHALO:VEHICLE:${cvid}`) === slot) {
      this.providerKeyToSlot.delete(`CHALO:VEHICLE:${cvid}`);
    }
    const cdid = this.chaloDeviceIds[slot];
    if (cdid) {
      if (this.chaloDeviceIdToSlot.get(cdid) === slot) this.chaloDeviceIdToSlot.delete(cdid);
      if (this.providerKeyToSlot.get(`CHALO:DEVICE:${cdid}`) === slot) this.providerKeyToSlot.delete(`CHALO:DEVICE:${cdid}`);
    }
    const strm = this.streamIds[slot];
    if (strm) {
      if (this.streamIdToSlot.get(strm) === slot) this.streamIdToSlot.delete(strm);
      if (this.providerKeyToSlot.get(`CHALO:STREAM:${strm}`) === slot) this.providerKeyToSlot.delete(`CHALO:STREAM:${strm}`);
    }
    this.lastSourceObs.delete(slot);
    this.stableIds[slot] = '';
    this.bmtcVehicleIds[slot] = 0;
    this.chaloVehicleIds[slot] = '';
    this.chaloDeviceIds[slot] = '';
    this.chaloRouteIds[slot] = '';
    this.streamIds[slot] = '';
    this.providerTripIds[slot] = '';
    this.sourceId[slot] = 0;
    this.sourceEndpointCode[slot] = 0;
    this.chaloFixTs[slot] = 0;
    this.bmtcFixTs[slot] = 0;
    this.distinctFixCounts[slot] = 0;
    this.repeatedCoordCounts[slot] = 0;
    this.rejectedCounts[slot] = 0;
    this.lastRejectionReasons[slot] = '';
    const gk = this.gridCellKeys[slot];
    if (gk !== 0) this.grid.get(gk)?.delete(slot);
    this.gridCellKeys[slot] = 0;
    this.ids[slot] = 0;
    this.dirty[slot] = 0;
    this.freeSlots.push(slot);
    this.activeCount--;
    this.droppedIds.add(id);
  }

  recordRouteHourSpeed(routeId: number, hour: number, speedMsVal: number): void {
    if (!routeId || speedMsVal < 0.5 || speedMsVal > 25) return;
    let arr = this.speedProfile.get(routeId);
    if (!arr) {
      arr = new Float32Array(24);
      this.speedProfile.set(routeId, arr);
    }
    const h = ((hour % 24) + 24) % 24;
    arr[h] = arr[h] > 0 ? (arr[h] * 0.8 + speedMsVal * 0.2) : speedMsVal;
  }

  getRouteHourSpeed(routeId: number, hour: number): number {
    const arr = this.speedProfile.get(routeId);
    if (!arr) return 5.5;
    const h = ((hour % 24) + 24) % 24;
    return arr[h] > 0 ? arr[h] : 5.5;
  }

  private isTraceTarget(plate: string, routeNo: string, extra = ''): boolean {
    const p = plate.toUpperCase();
    const r = routeNo.toUpperCase();
    const x = extra.toUpperCase();
    for (const q of this.traceQueries) {
      if ((p && p.includes(q)) || (r && r.includes(q)) || (x && x.includes(q))) return true;
    }
    return false;
  }

  private recordTrace(
    rec: NormalizedVehicleRecord,
    normPlate: string,
    routeNo: string,
    outcome: 'accepted' | 'merged' | 'rejected',
    reason?: string,
    canonicalSlot?: number,
    dirStr = ''
  ): void {
    if (!this.isTraceTarget(normPlate, routeNo, `${rec.bmtcVehicleId || ''} ${rec.stableId || ''}`)) return;
    this.traceStats.received++;
    if (outcome === 'merged') this.traceStats.merged++;
    else if (outcome === 'rejected') this.traceStats.rejected++;
    this.traceStats.distinctVehicleIds.add(rec.vehicleId);
    if (rec.streamId) this.traceStats.distinctStreamIds.add(rec.streamId);
    if (rec.chaloRouteId) this.traceStats.distinctRouteIds.add(rec.chaloRouteId);

    this.traceEvents.push({
      ts: Date.now(),
      vehicleId: rec.vehicleId,
      stableId: rec.stableId || normPlate || String(rec.vehicleId),
      plate: normPlate || rec.plate,
      streamId: rec.streamId || '',
      bmtcVehicleId: rec.bmtcVehicleId,
      chaloRouteId: rec.chaloRouteId || '',
      routeName: routeNo,
      direction: dirStr || rec.direction || '',
      lat: rec.lat,
      lng: rec.lng,
      fixTs: rec.fixTs,
      timestampConfidence: rec.timestampConfidence || 'verified_gps',
      sourceId: rec.sourceId,
      sourceEndpoint: rec.sourceEndpoint || (rec.sourceId === 'bmtc' ? 'bmtc_route' : 'chalo_socket'),
      outcome,
      reason,
      canonicalSlot,
    });
    if (this.traceEvents.length > 300) {
      this.traceEvents.shift();
    }
  }

  private buildProviderKey(rec: NormalizedVehicleRecord, normPlate: string): string {
    const bmtcVid = rec.bmtcVehicleId || (rec.sourceId === 'bmtc' && rec.providerVehicleId ? Number(rec.providerVehicleId) : 0);
    if (rec.sourceId === 'bmtc' && bmtcVid > 0) return `BMTC:VEHICLE:${bmtcVid}`;
    if (rec.chaloVehicleId) return `CHALO:VEHICLE:${String(rec.chaloVehicleId).trim()}`;
    if (rec.chaloDeviceId) return `CHALO:DEVICE:${String(rec.chaloDeviceId).trim()}`;
    if (rec.stableId) return rec.stableId;
    if (rec.streamId) return `CHALO:STREAM:${String(rec.streamId).trim()}`;
    if (isRealRegistration(normPlate)) return `${rec.sourceId.toUpperCase()}:PLATE:${normPlate}`;
    return `${rec.sourceId.toUpperCase()}:ID:${rec.vehicleId}`;
  }

  private updateProviderObs(slot: number, rec: NormalizedVehicleRecord, fixTs: number, now: number, providerKey: string, routeNo: string): void {
    let entry = this.lastSourceObs.get(slot);
    if (!entry) {
      entry = {};
      this.lastSourceObs.set(slot, entry);
    }
    const prev = entry[rec.sourceId];
    const distM = prev ? haversineMeters(prev.lat, prev.lng, rec.lat, rec.lng) : 999;
    const isNewSourceFix = !prev || fixTs > prev.fixTs || (fixTs === prev.fixTs && distM >= 5);
    const isRepeated = Boolean(prev && distM < 5 && fixTs >= prev.fixTs);

    if (!prev || fixTs >= prev.fixTs || (fixTs === prev.fixTs && distM >= 5)) {
      entry[rec.sourceId] = {
        sourceId: rec.sourceId,
        sourceEndpoint: rec.sourceEndpoint || (rec.sourceId === 'bmtc' ? 'bmtc_route' : 'chalo_socket'),
        providerVehicleId: providerKey,
        providerTripId: rec.providerTripId,
        providerRouteId: rec.providerRouteId || rec.chaloRouteId,
        routeNo: routeNo || prev?.routeNo || '',
        lat: rec.lat,
        lng: rec.lng,
        fixTs,
        receivedAt: rec.receivedTs || now,
        timestampConfidence: rec.timestampConfidence || 'verified_gps',
        staleFlag: rec.staleFlag,
        heading: rec.heading,
        speedKmh: rec.speedKmh,
        obsCount: (prev?.obsCount || 0) + 1,
        distinctFixCount: (prev?.distinctFixCount || 0) + (isNewSourceFix ? 1 : 0),
        repeatedCoordCount: (prev?.repeatedCoordCount || 0) + (isRepeated ? 1 : 0),
      };
    } else {
      prev.obsCount++;
    }
  }

  private canSlotsConsolidate(slotA: number, slotB: number, routeHint = ''): boolean {
    if (slotA === slotB) return false;
    // Never merge two DIFFERENT strong IDs from the SAME provider!
    if (this.bmtcVehicleIds[slotA] && this.bmtcVehicleIds[slotB] && this.bmtcVehicleIds[slotA] !== this.bmtcVehicleIds[slotB]) {
      return false;
    }
    if (this.chaloVehicleIds[slotA] && this.chaloVehicleIds[slotB] && this.chaloVehicleIds[slotA] !== this.chaloVehicleIds[slotB]) {
      return false;
    }
    if (this.chaloRouteIds[slotA] && this.chaloRouteIds[slotB] &&
        this.chaloRouteIds[slotA] === this.chaloRouteIds[slotB] &&
        this.streamIds[slotA] && this.streamIds[slotB] && this.streamIds[slotA] !== this.streamIds[slotB]) {
      // Only treat distinct Chalo streamIds on the same route as distinct vehicles while both are active within 90s;
      // if one stream stopped >90s earlier, Chalo re-keyed its session streamId for the same bus.
      if (Math.abs(this.fixTs[slotA] - this.fixTs[slotB]) <= 90_000) {
        return false;
      }
    }

    const eitherCached = this.isCached[slotA] === 1 || this.isCached[slotB] === 1;
    const distM = haversineMeters(this.rawLat[slotA], this.rawLng[slotA], this.rawLat[slotB], this.rawLng[slotB]);
    const sameRoute = routesCompatible(
      this.routeNos[slotA] || routeHint,
      this.routeNos[slotB] || routeHint,
      this.routeParentId[slotA],
      this.routeParentId[slotB]
    );

    if (eitherCached) {
      return distM <= 8000 || sameRoute;
    }

    const dtSec = Math.abs(this.fixTs[slotA] - this.fixTs[slotB]) / 1000;
    // Strict simultaneous disagreement guard: if observed within 60s and > 1500m apart, do NOT merge
    if (dtSec <= 60 && distM > 1500) {
      return false;
    }
    const maxPlausibleDist = Math.min(8000, Math.max(400, dtSec * 25 + 300));
    if (distM > maxPlausibleDist) {
      return false;
    }
    if (!sameRoute && distM > 250 && dtSec <= 180) {
      return false;
    }
    return true;
  }

  private mergeDuplicateSlots(slotA: number, slotB: number): number {
    const rankA = authorityRank(this.stableIds[slotA] || '');
    const rankB = authorityRank(this.stableIds[slotB] || '');
    let winner = slotA;
    if (rankB > rankA) {
      winner = slotB;
    } else if (rankB === rankA) {
      const liveA = this.isCached[slotA] === 0 ? 1 : 0;
      const liveB = this.isCached[slotB] === 0 ? 1 : 0;
      if (liveB !== liveA) winner = liveB > liveA ? slotB : slotA;
      else if (this.fixTs[slotB] > this.fixTs[slotA]) winner = slotB;
    }
    const loser = winner === slotA ? slotB : slotA;

    // Preserve secondary provider IDs and observations on winner before deleting loser
    if (!this.bmtcVehicleIds[winner] && this.bmtcVehicleIds[loser]) {
      this.bmtcVehicleIds[winner] = this.bmtcVehicleIds[loser];
      this.bmtcVidToSlot.set(this.bmtcVehicleIds[winner], winner);
      this.providerKeyToSlot.set(`BMTC:VEHICLE:${this.bmtcVehicleIds[winner]}`, winner);
    }
    if (this.bmtcFixTs[loser] > this.bmtcFixTs[winner]) this.bmtcFixTs[winner] = this.bmtcFixTs[loser];
    if (!this.chaloVehicleIds[winner] && this.chaloVehicleIds[loser]) {
      this.chaloVehicleIds[winner] = this.chaloVehicleIds[loser];
      this.providerKeyToSlot.set(`CHALO:VEHICLE:${this.chaloVehicleIds[winner]}`, winner);
    }
    if (!this.chaloDeviceIds[winner] && this.chaloDeviceIds[loser]) {
      this.chaloDeviceIds[winner] = this.chaloDeviceIds[loser];
      this.chaloDeviceIdToSlot.set(this.chaloDeviceIds[winner], winner);
      this.providerKeyToSlot.set(`CHALO:DEVICE:${this.chaloDeviceIds[winner]}`, winner);
    }
    if (!this.streamIds[winner] && this.streamIds[loser]) {
      this.streamIds[winner] = this.streamIds[loser];
      this.streamIdToSlot.set(this.streamIds[winner], winner);
      this.providerKeyToSlot.set(`CHALO:STREAM:${this.streamIds[winner]}`, winner);
    }
    if (!this.chaloRouteIds[winner] && this.chaloRouteIds[loser]) {
      this.chaloRouteIds[winner] = this.chaloRouteIds[loser];
    }
    if (this.chaloFixTs[loser] > this.chaloFixTs[winner]) this.chaloFixTs[winner] = this.chaloFixTs[loser];
    const loserStable = this.stableIds[loser];
    if (loserStable) {
      this.providerKeyToSlot.set(loserStable, winner);
      this.stableIdToSlot.set(loserStable, winner);
    }

    const wObs = this.lastSourceObs.get(winner) || {};
    const lObs = this.lastSourceObs.get(loser);
    if (lObs) {
      if (lObs.bmtc && (!wObs.bmtc || lObs.bmtc.fixTs > wObs.bmtc.fixTs)) wObs.bmtc = lObs.bmtc;
      if (lObs.chalo && (!wObs.chalo || lObs.chalo.fixTs > wObs.chalo.fixTs)) wObs.chalo = lObs.chalo;
      this.lastSourceObs.set(winner, wObs);
    }

    // If loser has strictly fresher live telemetry, promote its live fix fields onto winner while keeping winner's canonical ID
    if (this.isCached[loser] === 0 && (this.isCached[winner] === 1 || this.fixTs[loser] > this.fixTs[winner])) {
      this.fixTs[winner] = this.fixTs[loser];
      this.lastSeen[winner] = this.lastSeen[loser];
      this.rawLat[winner] = this.rawLat[loser];
      this.rawLng[winner] = this.rawLng[loser];
      this.lat[winner] = this.lat[loser];
      this.lng[winner] = this.lng[loser];
      this.s[winner] = this.s[loser];
      this.perpDist[winner] = this.perpDist[loser];
      this.speedMs[winner] = this.speedMs[loser];
      this.obsSpeedMs[winner] = this.obsSpeedMs[loser];
      this.heading[winner] = this.heading[loser];
      this.routeParentId[winner] = this.routeParentId[loser] || this.routeParentId[winner];
      this.routeNos[winner] = this.routeNos[loser] || this.routeNos[winner];
      this.direction[winner] = this.direction[loser];
      this.typeClass[winner] = this.typeClass[loser];
      this.subFamily[winner] = this.subFamily[loser];
      this.isExpress[winner] = this.isExpress[loser];
      this.typeCodes[winner] = this.typeCodes[loser];
      this.nextStops[winner] = this.nextStops[loser] || this.nextStops[winner];
      this.etas[winner] = this.etas[loser] || this.etas[winner];
      this.sourceId[winner] = this.sourceId[loser];
      this.sourceEndpointCode[winner] = this.sourceEndpointCode[loser];
      this.timestampConfidences[winner] = this.timestampConfidences[loser];
      this.staleFlag[winner] = this.staleFlag[loser];
      this.isDetour[winner] = this.isDetour[loser];
      this.isSnapped[winner] = this.isSnapped[loser];
      this.state[winner] = this.state[loser];
      this.isCached[winner] = 0;
      this.dirty[winner] = 1;
      this.updateGrid(winner, this.lat[winner], this.lng[winner]);
    }

    this.deleteSlot(loser);
    this.crossSourceMerges++;
    this.identityConfidences[winner] = 'corroborated';
    return winner;
  }

  /**
   * Cross-provider and multi-stream slot matching:
   * Never merges solely on registration string; verifies strong same-provider IDs do not conflict,
   * and requires geographic + temporal + route compatibility when matching across providers/streams.
   */
  private findCompatibleSlot(
    rec: NormalizedVehicleRecord,
    providerKey: string,
    normPlate: string,
    routeHint: string,
    fixTs: number
  ): { slot: number | undefined; upgradedIdentity: boolean; crossSourceMerge: boolean; confidence: IdentityConfidence; ambiguousRejected: boolean } {
    // 1. Exact provider key / stableId match
    const exactSlot =
      this.providerKeyToSlot.get(providerKey) ??
      this.stableIdToSlot.get(providerKey) ??
      (rec.stableId ? this.stableIdToSlot.get(rec.stableId) : undefined) ??
      (rec.bmtcVehicleId ? this.bmtcVidToSlot.get(rec.bmtcVehicleId) : undefined) ??
      (rec.chaloDeviceId ? this.chaloDeviceIdToSlot.get(rec.chaloDeviceId) : undefined) ??
      (rec.streamId ? this.streamIdToSlot.get(rec.streamId) : undefined);

    if (exactSlot !== undefined) {
      let resolvedSlot = exactSlot;
      if (isRealRegistration(normPlate)) {
        const siblings = this.plateToSlots.get(normPlate);
        if (siblings && siblings.size > 1) {
          for (const otherSlot of Array.from(siblings)) {
            if (otherSlot === resolvedSlot || !this.idToSlot.has(this.ids[otherSlot])) continue;
            if (this.canSlotsConsolidate(resolvedSlot, otherSlot, routeHint)) {
              resolvedSlot = this.mergeDuplicateSlots(resolvedSlot, otherSlot);
            }
          }
        }
      }
      const existingStable = this.stableIds[resolvedSlot] || '';
      const upg = authorityRank(providerKey) > authorityRank(existingStable);
      return {
        slot: resolvedSlot,
        upgradedIdentity: upg,
        crossSourceMerge: resolvedSlot !== exactSlot,
        confidence: this.identityConfidences[resolvedSlot] || (authorityRank(providerKey) >= 4 ? 'strong' : 'stream'),
        ambiguousRejected: false,
      };
    }

    // Direct numeric ID match (only if neither has conflicting strong IDs)
    const numSlot = this.idToSlot.get(rec.vehicleId);
    if (numSlot !== undefined) {
      const exBmtc = this.bmtcVehicleIds[numSlot];
      const exChaloVid = this.chaloVehicleIds[numSlot];
      const conflictBmtc = Boolean(rec.bmtcVehicleId && exBmtc && rec.bmtcVehicleId !== exBmtc);
      const conflictChalo = Boolean(rec.chaloVehicleId && exChaloVid && rec.chaloVehicleId !== exChaloVid);
      if (!conflictBmtc && !conflictChalo) {
        return {
          slot: numSlot,
          upgradedIdentity: authorityRank(providerKey) > authorityRank(this.stableIds[numSlot] || ''),
          crossSourceMerge: false,
          confidence: this.identityConfidences[numSlot] || 'stream',
          ambiguousRejected: false,
        };
      }
    }

    // 2. Corroborated cross-provider / cross-stream matching via real registration + geo + time + route
    if (!isRealRegistration(normPlate)) {
      return { slot: undefined, upgradedIdentity: false, crossSourceMerge: false, confidence: authorityRank(providerKey) >= 4 ? 'strong' : 'stream', ambiguousRejected: false };
    }

    const candidates = this.plateToSlots.get(normPlate);
    if (!candidates || candidates.size === 0) {
      const baseConf: IdentityConfidence = authorityRank(providerKey) >= 4
        ? 'strong'
        : (rec.streamId ? 'stream' : 'plate_inferred');
      return { slot: undefined, upgradedIdentity: false, crossSourceMerge: false, confidence: baseConf, ambiguousRejected: false };
    }

    let bestSlot: number | undefined;
    let bestScore = Infinity;
    let sawConflictOrFar = false;

    for (const candSlot of candidates) {
      // Never merge two DIFFERENT strong IDs from the SAME provider!
      if (rec.sourceId === 'bmtc' && rec.bmtcVehicleId && this.bmtcVehicleIds[candSlot] && rec.bmtcVehicleId !== this.bmtcVehicleIds[candSlot]) {
        sawConflictOrFar = true;
        continue;
      }
      if (rec.sourceId === 'chalo' && rec.chaloVehicleId && this.chaloVehicleIds[candSlot] && rec.chaloVehicleId !== this.chaloVehicleIds[candSlot]) {
        sawConflictOrFar = true;
        continue;
      }
      // Within the SAME Chalo route topic, distinct simultaneous (<90s) streamId values represent distinct buses
      if (rec.sourceId === 'chalo' && rec.chaloRouteId && this.chaloRouteIds[candSlot] === rec.chaloRouteId &&
          rec.streamId && this.streamIds[candSlot] && rec.streamId !== this.streamIds[candSlot] &&
          Math.abs(fixTs - this.fixTs[candSlot]) <= 90_000) {
        sawConflictOrFar = true;
        continue;
      }

      const candIsCached = this.isCached[candSlot] === 1;
      const distM = haversineMeters(this.rawLat[candSlot], this.rawLng[candSlot], rec.lat, rec.lng);
      const sameRoute = routesCompatible(this.routeNos[candSlot], routeHint, this.routeParentId[candSlot], rec.routeId);

      if (candIsCached) {
        if (distM > 8000 && !sameRoute) {
          sawConflictOrFar = true;
          continue;
        }
      } else {
        // Check temporal + geographic plausibility
        const dtSec = Math.abs(fixTs - this.fixTs[candSlot]) / 1000;
        const maxPlausibleDist = Math.min(8000, Math.max(400, dtSec * 25 + 300));
        if (distM > maxPlausibleDist) {
          sawConflictOrFar = true;
          continue;
        }
        // Strict simultaneous disagreement guard: if observed within 60s of each other and > 1500m apart, do NOT merge
        if (dtSec <= 60 && distM > 1500) {
          sawConflictOrFar = true;
          continue;
        }
        // Check route compatibility unless vehicles are physically co-located (< 250m)
        if (!sameRoute && distM > 250 && dtSec <= 180) {
          sawConflictOrFar = true;
          continue;
        }
      }

      // Compatible! Prefer live & strong BMTC/Chalo-vehicle slot and nearest distance
      const authPenalty = authorityRank(this.stableIds[candSlot] || '') >= 4 ? 0 : 1000;
      const cachedPenalty = candIsCached ? 300 : 0;
      const routePenalty = sameRoute ? 0 : 500;
      const score = distM + authPenalty + cachedPenalty + routePenalty;
      if (score < bestScore) {
        bestScore = score;
        bestSlot = candSlot;
      }
    }

    if (bestSlot !== undefined) {
      const existingStable = this.stableIds[bestSlot] || '';
      const upg = authorityRank(providerKey) > authorityRank(existingStable);
      const isCross = (rec.sourceId === 'bmtc' && this.chaloFixTs[bestSlot] > 0) ||
        (rec.sourceId === 'chalo' && this.bmtcFixTs[bestSlot] > 0);
      return {
        slot: bestSlot,
        upgradedIdentity: upg,
        crossSourceMerge: isCross,
        confidence: isCross || isRealRegistration(normPlate) ? 'corroborated' : 'stream',
        ambiguousRejected: false,
      };
    }

    const fallbackConf: IdentityConfidence = sawConflictOrFar
      ? 'ambiguous'
      : (authorityRank(providerKey) >= 4 ? 'strong' : (rec.streamId ? 'stream' : 'plate_inferred'));
    return {
      slot: undefined,
      upgradedIdentity: false,
      crossSourceMerge: false,
      confidence: fallbackConf,
      ambiguousRejected: sawConflictOrFar,
    };
  }

  ingest(rec: NormalizedVehicleRecord, routeNoFallback = ''): boolean {
    const now = Date.now();
    const normPlate = normalizePlate(rec.plate || '');
    const routeHint = rec.routeNo || routeNoFallback || '';
    const bmtcVid = rec.bmtcVehicleId || (rec.sourceId === 'bmtc' && rec.providerVehicleId ? Number(rec.providerVehicleId) : 0);
    const chaloVid = rec.chaloVehicleId ? String(rec.chaloVehicleId).trim() : '';
    const chaloDid = rec.chaloDeviceId ? String(rec.chaloDeviceId).trim() : '';
    const streamId = rec.streamId ? String(rec.streamId).trim() : '';

    if (bmtcVid > 0 && isRealRegistration(normPlate)) {
      this.plateToBmtcVehicleId.set(normPlate, bmtcVid);
    }

    const providerKey = this.buildProviderKey({ ...rec, bmtcVehicleId: bmtcVid || undefined }, normPlate);

    // 1. Validate coords (Karnataka bbox + 0/0)
    if (!Number.isFinite(rec.lat) || !Number.isFinite(rec.lng) ||
        rec.lat === 0 || rec.lng === 0 ||
        rec.lat < 11.5 || rec.lat > 18.5 || rec.lng < 74.0 || rec.lng > 78.6) {
      this.decisionCounts.invalidCoords++;
      this.recordTrace(rec, normPlate, routeHint, 'rejected', 'invalidCoords');
      return false;
    }

    // 2. Clock-skew correction (clamp future timestamps > 10s ahead of server clock)
    const rawFixTs = Number(rec.fixTs || 0);
    const fixTs = (!Number.isFinite(rawFixTs) || rawFixTs <= 0)
      ? now
      : (rawFixTs > now + 10000 ? now : rawFixTs);
    const tsConfidence: TimestampConfidence = rec.timestampConfidence || (rec.sourceFixAt === null ? 'inferred_receive' : 'verified_gps');

    const match = this.findCompatibleSlot(rec, providerKey, normPlate, routeHint, fixTs);
    const prevSlot = match.slot;
    if (match.ambiguousRejected) {
      this.ambiguousIdentityEvents++;
      this.decisionCounts.ambiguousUnmerged++;
    }
    if (match.crossSourceMerge) {
      this.crossSourceMerges++;
    }

    const dispFixBefore = (prevSlot !== undefined && this.isCached[prevSlot] === 0) ? this.fixTs[prevSlot] : 0;
    const dispConfBefore = (prevSlot !== undefined && this.isCached[prevSlot] === 0) ? (this.timestampConfidences[prevSlot] || 'verified_gps') : '';
    const movedFromPrevM = (prevSlot !== undefined && this.isCached[prevSlot] === 0)
      ? Math.round(haversineMeters(this.rawLat[prevSlot], this.rawLng[prevSlot], rec.lat, rec.lng))
      : 0;

    const pushLedger = (
      decision: 'accepted' | 'merged' | 'rejected',
      reason: string,
      targetSlot: number,
      drawnLat = rec.lat,
      drawnLng = rec.lng,
      isSnappedVal?: boolean,
      isDetourVal?: boolean
    ) => {
      if (!this.ledgerConfig.active || this.ledgerRows.length >= this.ledgerConfig.maxRows) return;
      const cid = targetSlot >= 0 ? this.ids[targetSlot] : rec.vehicleId;
      const rpid = rec.routeId || (targetSlot >= 0 ? this.routeParentId[targetSlot] : 0);
      if (!this.matchesLedger(rec.lat, rec.lng, cid, rpid)) return;
      const recvTs = rec.receivedTs || now;
      this.ledgerRows.push({
        ts: now,
        vehicleId: cid,
        slot: targetSlot,
        plate: normPlate || rec.plate || '',
        routeNo: routeHint,
        routeParentId: rec.routeId || (targetSlot >= 0 ? this.routeParentId[targetSlot] : 0),
        provider: rec.sourceEndpoint || rec.sourceId,
        sourceId: rec.sourceId,
        rawFixTs: rawFixTs,
        fixTs,
        receivedAt: recvTs,
        fixMinusRecvMs: rawFixTs - recvTs,
        tsConfidence,
        displayedFixTsBefore: dispFixBefore,
        displayedConfBefore: dispConfBefore,
        movedM: movedFromPrevM,
        decision,
        reason,
        ambiguousUnmerged: match.ambiguousRejected || undefined,
        lat: drawnLat,
        lng: drawnLng,
        rawLat: rec.lat,
        rawLng: rec.lng,
        isSnapped: isSnappedVal,
        isDetour: isDetourVal,
      });
    };

    if (prevSlot !== undefined && this.isCached[prevSlot] === 0) {
      if (rec.sourceId === 'bmtc' && fixTs > this.bmtcFixTs[prevSlot]) this.bmtcFixTs[prevSlot] = fixTs;
      if (rec.sourceId === 'chalo' && fixTs > this.chaloFixTs[prevSlot]) this.chaloFixTs[prevSlot] = fixTs;
      if (rec.routeId) {
        if (rec.sourceId === 'bmtc') this.bmtcRouteHitAt.set(rec.routeId, now);
        else this.chaloRouteHitAt.set(rec.routeId, now);
      }
      // Record raw provider observation for diagnostics even before deciding canonical winner
      this.updateProviderObs(prevSlot, rec, fixTs, now, providerKey, routeHint);
      // Link this provider key to prevSlot so subsequent pushes lookup in O(1)
      this.providerKeyToSlot.set(providerKey, prevSlot);
    }

    // 3. Per-vehicle multi-source reconciliation
    let sameTsCoordsChanged = false;
    if (prevSlot !== undefined && this.isCached[prevSlot] === 0) {
      const existingFix = this.fixTs[prevSlot];
      const existingConf = this.timestampConfidences[prevSlot] || 'verified_gps';
      const existingSrc: SourceId = this.sourceId[prevSlot] === 2 ? 'bmtc' : 'chalo';
      const existingRich = this.speedMs[prevSlot] > 0 || this.heading[prevSlot] > 0;
      const movedM = haversineMeters(this.rawLat[prevSlot], this.rawLng[prevSlot], rec.lat, rec.lng);

      const decision = this.arbiter.decideAcceptance(
        existingFix,
        existingConf,
        existingSrc,
        existingRich,
        { ...rec, fixTs, timestampConfidence: tsConfidence },
        movedM
      );

      if (!decision.accept) {
        if (movedM < 5 && fixTs >= existingFix) {
          this.repeatedCoordCounts[prevSlot] = Math.min(65535, this.repeatedCoordCounts[prevSlot] + 1);
        }
        this.rejectedCounts[prevSlot] = Math.min(65535, this.rejectedCounts[prevSlot] + 1);
        this.lastRejectionReasons[prevSlot] = decision.reason;
        this.lastSeen[prevSlot] = now;
        if (decision.reason === 'unverifiedBlockedByVerified') this.decisionCounts.unverifiedBlocked++;
        else this.decisionCounts.notNewer++;
        this.recordTrace(rec, normPlate, routeHint, 'rejected', decision.reason, prevSlot);
        pushLedger('rejected', decision.reason, prevSlot);
        return false;
      }

      if (decision.sameTsCoordChanged) {
        sameTsCoordsChanged = true;
      }
    }

    // 4. Noise-jump filter with 2-fix respawn acceptance
    const jumpKey = prevSlot !== undefined ? this.ids[prevSlot] : rec.vehicleId;
    if (prevSlot !== undefined && this.isCached[prevSlot] === 0 && (fixTs > this.fixTs[prevSlot] || sameTsCoordsChanged)) {
      const dtSec = sameTsCoordsChanged
        ? Math.max(10, (now - this.lastSeen[prevSlot]) / 1000)
        : Math.max(1, (fixTs - this.fixTs[prevSlot]) / 1000);
      const jumpM = haversineMeters(this.rawLat[prevSlot], this.rawLng[prevSlot], rec.lat, rec.lng);
      if (jumpM / dtSec > 35 || (jumpM > 900 && dtSec < 25)) {
        const pj = this.pendingJump.get(jumpKey);
        const pjDt = pj ? Math.max(1, (fixTs - pj.ts) / 1000) : 0;
        const pjDist = pj ? haversineMeters(pj.lat, pj.lng, rec.lat, rec.lng) : Infinity;
        if (pj && fixTs >= pj.ts && (pjDist <= 500 || pjDist / Math.max(1, pjDt) <= 35)) {
          this.pendingJump.delete(jumpKey);
        } else {
          this.pendingJump.set(jumpKey, { lat: rec.lat, lng: rec.lng, ts: fixTs });
          this.rejectedCounts[prevSlot] = Math.min(65535, this.rejectedCounts[prevSlot] + 1);
          this.lastRejectionReasons[prevSlot] = 'noiseJump';
          this.lastSeen[prevSlot] = now;
          this.decisionCounts.noiseJump++;
          this.recordTrace(rec, normPlate, routeHint, 'rejected', 'noiseJump', prevSlot);
          pushLedger('rejected', 'noiseJump', prevSlot);
          return false;
        }
      } else {
        this.pendingJump.delete(jumpKey);
      }
    }

    const slot = prevSlot !== undefined ? prevSlot : this.allocSlot(rec.vehicleId);

    // Ensure providerObs is recorded on newly allocated slot too
    if (prevSlot === undefined) {
      this.updateProviderObs(slot, rec, fixTs, now, providerKey, routeHint);
      this.identityConfidences[slot] = match.confidence;
    } else if (match.confidence === 'corroborated' || match.confidence === 'strong') {
      this.identityConfidences[slot] = match.confidence;
    }

    // Upgrade identity safely (preserve existing numeric frontend ID `this.ids[slot]` so frontend tracks stay continuous!)
    const oldStable = this.stableIds[slot] || '';
    if (prevSlot === undefined || match.upgradedIdentity) {
      if (match.upgradedIdentity && prevSlot !== undefined) {
        this.identityUpgrades++;
        if (oldStable && this.stableIdToSlot.get(oldStable) === slot && oldStable !== providerKey) {
          this.stableIdToSlot.delete(oldStable);
        }
      }
      this.stableIds[slot] = providerKey;
      this.stableIdToSlot.set(providerKey, slot);
    } else if (!oldStable) {
      this.stableIds[slot] = providerKey;
      this.stableIdToSlot.set(providerKey, slot);
    }
    this.providerKeyToSlot.set(providerKey, slot);

    if (rec.sourceId === 'bmtc' && fixTs > this.bmtcFixTs[slot]) this.bmtcFixTs[slot] = fixTs;
    if (rec.sourceId === 'chalo' && fixTs > this.chaloFixTs[slot]) this.chaloFixTs[slot] = fixTs;
    if (rec.routeId) {
      if (rec.sourceId === 'bmtc') this.bmtcRouteHitAt.set(rec.routeId, now);
      else this.chaloRouteHitAt.set(rec.routeId, now);
    }

    const isNewFix = prevSlot === undefined || this.isCached[slot] === 1 || fixTs > this.fixTs[slot] || sameTsCoordsChanged;
    const prevRouteId = this.routeParentId[slot];
    const effectiveRouteId = rec.routeId || (prevSlot !== undefined ? prevRouteId : 0);

    let dirStr: 'UP' | 'DOWN' = rec.direction === 'DOWN' ? 'DOWN' : (rec.direction === 'UP' ? 'UP' : (prevSlot !== undefined && this.direction[prevSlot] === 1 ? 'DOWN' : 'UP'));
    const prevS = (prevSlot !== undefined && prevRouteId === effectiveRouteId) ? this.s[slot] : null;
    const prevLat = prevSlot !== undefined ? this.rawLat[slot] : rec.lat;
    const prevLng = prevSlot !== undefined ? this.rawLng[slot] : rec.lng;
    const prevFixTs = prevSlot !== undefined ? this.fixTs[slot] : fixTs;
    const prevLastSeen = prevSlot !== undefined ? this.lastSeen[slot] : now;

    // 5. Heading-aware polyline projection & detour state
    const headingHint = rec.heading !== undefined ? rec.heading : (prevSlot !== undefined ? this.heading[prevSlot] : null);
    const movedHintM = prevSlot !== undefined ? haversineMeters(prevLat, prevLng, rec.lat, rec.lng) : 0;
    const speedHintMs = rec.speedKmh !== undefined ? (rec.speedKmh * 1000) / 3600 : (prevSlot !== undefined ? this.obsSpeedMs[prevSlot] : 0);
    const isMovingWithHeading = headingHint !== null && Number.isFinite(headingHint) && (speedHintMs > 1.5 || movedHintM > 15);
    let proj = geometryStore.project(effectiveRouteId, dirStr, rec.lat, rec.lng, prevS, headingHint);
    if (effectiveRouteId > 0 && (
      (!rec.direction && (!proj.isSnapped || proj.perpDist > 60)) ||
      (isMovingWithHeading && (!proj.isSnapped || (proj.angleDiff ?? 0) > 120))
    )) {
      const altDir: 'UP' | 'DOWN' = dirStr === 'UP' ? 'DOWN' : 'UP';
      const altProj = geometryStore.project(effectiveRouteId, altDir, rec.lat, rec.lng, null, headingHint);
      const altAligned = altProj.isSnapped && altProj.perpDist <= 60 && (!isMovingWithHeading || (altProj.angleDiff ?? 0) < 65);
      if (altAligned && (!proj.isSnapped || (proj.angleDiff ?? 0) > 120 || altProj.perpDist < proj.perpDist)) {
        dirStr = altDir;
        proj = altProj;
      }
    }
    const offRouteNow = !proj.isSnapped || proj.perpDist > 60;
    if (isNewFix) {
      this.offRouteCount[slot] = offRouteNow ? Math.min(255, this.offRouteCount[slot] + 1) : 0;
    }
    const detour = this.offRouteCount[slot] >= 2 || (this.isDetour[slot] === 1 && offRouteNow);

    // 6. Filtered observed speed
    const movedM = prevSlot !== undefined ? haversineMeters(prevLat, prevLng, rec.lat, rec.lng) : 999;
    const reportedMs = rec.speedKmh !== undefined && rec.speedKmh > 0 ? (rec.speedKmh * 1000) / 3600 : 0;
    const wasStopped = prevSlot !== undefined && this.stationaryCount[slot] >= 2;
    let obsMs = this.obsSpeedMs[slot];
    if (isNewFix && prevSlot !== undefined) {
      const dtSec = sameTsCoordsChanged
        ? Math.max(5, (now - prevLastSeen) / 1000)
        : Math.max(1, (fixTs - prevFixTs) / 1000);
      if (fixTs > prevFixTs || (sameTsCoordsChanged && movedM >= 5)) {
        const distM = (proj.isSnapped && prevS !== null && proj.s > prevS && !detour)
          ? (proj.s - prevS)
          : movedM;
        const effDtSec = (wasStopped && distM >= 15) ? Math.min(dtSec, 25) : dtSec;
        const instMs = Math.min(25, distM / effDtSec);
        obsMs = (wasStopped && distM >= 15) ? Math.max(4.5, instMs) : (obsMs > 0 ? (obsMs * 0.65 + instMs * 0.35) : instMs);
        if (instMs > 0.5 && dtSec <= 120 && effectiveRouteId > 0) {
          const istHour = new Date(fixTs + 5.5 * 3600 * 1000).getUTCHours();
          this.recordRouteHourSpeed(effectiveRouteId, istHour, instMs);
        }
      }
    } else if (reportedMs > 0 && obsMs === 0) {
      obsMs = reportedMs;
    }

    // 7. Stopped detection + distinct vs repeated coordinate tracking
    if (isNewFix) {
      if (movedM < 5 && prevSlot !== undefined) {
        this.repeatedCoordCounts[slot] = Math.min(65535, this.repeatedCoordCounts[slot] + 1);
      } else {
        this.distinctFixCounts[slot]++;
      }
      if (movedM < 10) {
        this.stationaryCount[slot] = Math.min(255, this.stationaryCount[slot] + 1);
      } else {
        this.stationaryCount[slot] = 0;
      }
    }
    const isStopped = this.stationaryCount[slot] >= 2;

    const routeNo = rec.routeNo || routeNoFallback || this.routeNos[slot] || '';
    const sameRoute = prevSlot !== undefined && (!routeNo || routeNo === this.routeNos[slot]);
    const effStId = rec.serviceTypeId || (sameRoute ? this.serviceTypeId[slot] : 0);
    if (rec.serviceTypeId) this.serviceTypeId[slot] = rec.serviceTypeId;
    else if (!sameRoute) this.serviceTypeId[slot] = 0;
    const cls = classifyBusType(rec.serviceType, routeNo, rec.plate, effStId);

    // Write SoA fields
    this.fixTs[slot] = fixTs;
    this.lastSeen[slot] = now;
    this.rawLat[slot] = rec.lat;
    this.rawLng[slot] = rec.lng;
    this.lat[slot] = detour ? rec.lat : proj.lat;
    this.lng[slot] = detour ? rec.lng : proj.lng;
    this.s[slot] = proj.s;
    this.perpDist[slot] = proj.perpDist;
    this.speedMs[slot] = isStopped ? 0 : reportedMs;
    this.obsSpeedMs[slot] = isStopped ? 0 : obsMs;
    this.heading[slot] = rec.heading !== undefined ? rec.heading : this.heading[slot];
    this.routeParentId[slot] = effectiveRouteId;
    this.direction[slot] = dirStr === 'DOWN' ? 1 : 0;
    this.typeClass[slot] = TYPE_TO_NUM[cls.typeCode] ?? 0;
    this.subFamily[slot] = SUB_TO_NUM[cls.subFamily] ?? 0;
    this.isExpress[slot] = cls.isExpress ? 1 : 0;
    this.timestampConfidences[slot] = tsConfidence;

    if (isNewFix && fixTs > 0) {
      const receiptAgeSec = Math.max(0, Math.floor((now - fixTs) / 1000));
      const tcKey = cls.typeCode || 'standard';
      if (this.receiptAgeSumByClass[tcKey] !== undefined) {
        this.receiptAgeSumByClass[tcKey] += receiptAgeSec;
        this.receiptAgeCountByClass[tcKey]++;
      }
    }
    if (effectiveRouteId && this.onRouteDiscovered) {
      this.onRouteDiscovered(effectiveRouteId, routeNo);
    }
    this.isDetour[slot] = detour ? 1 : 0;
    this.isSnapped[slot] = !detour && proj.isSnapped ? 1 : 0;
    this.isCached[slot] = 0;
    this.staleFlag[slot] = rec.staleFlag !== undefined ? rec.staleFlag : -1;
    this.consecutiveMisses[slot] = 0;
    this.firstMissAt[slot] = 0;

    const canonicalId = this.ids[slot];
    const ret = this.recentlyRetired.get(canonicalId);
    if (ret) {
      if (now - ret.retiredAt <= 1800000) {
        this.ghostStats.falseRetirements++;
      }
      this.recentlyRetired.delete(canonicalId);
    }
    let rhist = this.lastSeenRouteHistory.get(canonicalId);
    if (!rhist) { rhist = []; this.lastSeenRouteHistory.set(canonicalId, rhist); }
    const existingEntry = rhist.find(x => x.routeId === effectiveRouteId);
    if (existingEntry) existingEntry.ts = now;
    else rhist.push({ routeId: effectiveRouteId, ts: now });
    if (rhist.length > 6) rhist.shift();

    this.sourceId[slot] = rec.sourceId === 'bmtc' ? 2 : 1;
    const ep = rec.sourceEndpoint || (rec.sourceId === 'bmtc' ? 'bmtc_route' : 'chalo_socket');
    this.sourceEndpointCode[slot] = ENDPOINT_CODE[ep] ?? 0;
    this.dirty[slot] = 1;

    const ageSec = Math.max(0, Math.floor((now - fixTs) / 1000));
    this.state[slot] = ageSec > CONFIG.PARKED_AFTER_SEC ? STATE_PARKED
      : (ageSec > CONFIG.LIVE_MAX_AGE_SEC ? STATE_DELAYED : (isStopped ? STATE_STOPPED : STATE_MOVING));

    this.plates[slot] = normPlate || rec.plate || this.plates[slot];
    if (bmtcVid > 0) {
      this.bmtcVehicleIds[slot] = bmtcVid;
      this.bmtcVidToSlot.set(bmtcVid, slot);
    }
    if (chaloVid) this.chaloVehicleIds[slot] = chaloVid;
    if (chaloDid) {
      this.chaloDeviceIds[slot] = chaloDid;
      this.chaloDeviceIdToSlot.set(chaloDid, slot);
    }
    if (rec.chaloRouteId) this.chaloRouteIds[slot] = rec.chaloRouteId;
    if (rec.providerTripId) this.providerTripIds[slot] = rec.providerTripId;
    if (streamId) {
      this.streamIds[slot] = streamId;
      this.streamIdToSlot.set(streamId, slot);
    }
    if (normPlate.length >= 4) {
      this.plateToSlot.set(normPlate, slot);
      let pSet = this.plateToSlots.get(normPlate);
      if (!pSet) {
        pSet = new Set<number>();
        this.plateToSlots.set(normPlate, pSet);
      }
      pSet.add(slot);
    }
    this.routeNos[slot] = routeNo;
    if (rec.nextStop) this.nextStops[slot] = rec.nextStop;
    if (rec.eta) this.etas[slot] = rec.eta;
    this.typeCodes[slot] = cls.code;

    this.updateGrid(slot, this.lat[slot], this.lng[slot]);
    this.decisionCounts.accepted++;
    if (prevSlot !== undefined) this.decisionCounts.existingRecordsUpdated++;
    else this.decisionCounts.newRecordsCreated++;
    this.recordTrace(rec, normPlate, routeNo, prevSlot !== undefined ? 'merged' : 'accepted', sameTsCoordsChanged ? 'sameTsCoordChanged' : undefined, slot, dirStr);
    pushLedger(
      prevSlot !== undefined ? 'merged' : 'accepted',
      sameTsCoordsChanged ? 'sameTsCoordChanged' : (prevSlot === undefined ? 'newSlot' : 'newerFixTs'),
      slot,
      this.lat[slot],
      this.lng[slot],
      this.isSnapped[slot] === 1,
      this.isDetour[slot] === 1
    );
    if (isNewFix) {
      this.newFixTimestamps.push(now);
    }
    return true;
  }

  refreshStatesAndCleanup(): void {
    const now = Date.now();
    const maxRetainMs = CONFIG.STORE_RETENTION_SEC * 1000;
    for (const slot of Array.from(this.idToSlot.values())) {
      const ageMs = now - (this.fixTs[slot] || this.lastSeen[slot]);
      if (ageMs > maxRetainMs) {
        this.deleteSlot(slot);
        continue;
      }
      const ageSec = Math.max(0, Math.floor(ageMs / 1000));
      if (ageSec > CONFIG.PARKED_AFTER_SEC) this.state[slot] = STATE_PARKED;
      else if (ageSec > CONFIG.LIVE_MAX_AGE_SEC) this.state[slot] = STATE_DELAYED;
      else if (this.stationaryCount[slot] >= 2) this.state[slot] = STATE_STOPPED;
      else this.state[slot] = STATE_MOVING;
    }
    const cut60 = now - 60000;
    while (this.newFixTimestamps.length > 0 && this.newFixTimestamps[0] < cut60) {
      this.newFixTimestamps.shift();
    }
  }

  /**
   * Retire only if (a) its last route succeeded in 3 polls spanning >= 3 min without returning it,
   * (b) it has not been seen on any other route in the last 10 min,
   * AND (c) no other provider (e.g. Chalo) has a non-expired observation for this bus!
   */
  markRoutePolled(routeId: number, returnedBmtcVehicleIds: Set<number>): number {
    this.livePolledRoutes.add(routeId);
    const now = Date.now();
    let retired = 0;
    for (const slot of Array.from(this.idToSlot.values())) {
      if (this.isCached[slot] === 1 || this.routeParentId[slot] !== routeId) continue;
      // Only consider vehicles whose BMTC route tracking owns or saw them
      const bmtcVid = this.bmtcVehicleIds[slot];
      if (!bmtcVid && this.sourceId[slot] !== 2) continue;

      // Never retire if Chalo observed this bus within the active window!
      if (this.chaloFixTs[slot] > 0 && (now - this.chaloFixTs[slot]) <= CONFIG.DELAYED_MAX_AGE_SEC * 1000) {
        this.ghostStats.deferredByOtherSourceRule++;
        continue;
      }

      const canonicalId = this.ids[slot];
      const hit = bmtcVid > 0 ? returnedBmtcVehicleIds.has(bmtcVid) : returnedBmtcVehicleIds.has(canonicalId);
      if (hit) {
        this.consecutiveMisses[slot] = 0;
        this.firstMissAt[slot] = 0;
      } else {
        if (this.consecutiveMisses[slot] === 0) this.firstMissAt[slot] = now;
        this.consecutiveMisses[slot] = Math.min(255, this.consecutiveMisses[slot] + 1);
        if (this.consecutiveMisses[slot] >= 3) {
          const missSpanMs = now - (this.firstMissAt[slot] || now);
          if (missSpanMs < 180000) {
            this.ghostStats.deferredBy3MinRule++;
            continue;
          }
          const rhist = this.lastSeenRouteHistory.get(canonicalId) || [];
          const seenOther10m = rhist.some(x => x.routeId !== routeId && (now - x.ts) <= 600000);
          if (seenOther10m) {
            this.ghostStats.deferredByOtherRouteRule++;
            continue;
          }
          const plate = this.plates[slot];
          const routeNo = this.routeNos[slot];
          const lastUpTs = this.fixTs[slot] ? new Date(this.fixTs[slot]).toISOString() : '';
          this.deleteSlot(slot);
          this.decisionCounts.retiredAfter3Misses++;
          this.ghostStats.totalRetirements++;
          this.recentlyRetired.set(canonicalId, { routeId, retiredAt: now });
          this.retirementLog.push({
            vehicleId: canonicalId,
            plate,
            routeId,
            routeNo,
            retiredAt: new Date(now).toISOString(),
            lastUpstreamTs: lastUpTs,
            seenOnOtherRoute10m: seenOther10m,
            missSpanSec: Math.round(missSpanMs / 1000),
          });
          if (this.retirementLog.length > 1000) this.retirementLog.shift();
          retired++;
        }
      }
    }
    return retired;
  }

  public lastDedupedByPlateCount = 0;

  /**
   * Canonical slot list keeping distinct stable provider IDs distinct; only collapses
   * exact identical canonical stableIds.
   */
  getDeduplicatedSlots(): number[] {
    const bestByKey = new Map<string, number>();
    let deduped = 0;
    for (const slot of this.idToSlot.values()) {
      const sid = this.stableIds[slot] || '';
      const rawPlate = (this.plates[slot] || '').trim().toUpperCase();
      const pk = sid || (isRealRegistration(rawPlate) ? `PLATE:${rawPlate}` : `id:${this.ids[slot]}`);
      const prev = bestByKey.get(pk);
      if (prev === undefined) {
        bestByKey.set(pk, slot);
      } else {
        deduped++;
        if (this.fixTs[slot] > this.fixTs[prev]) {
          bestByKey.set(pk, slot);
        }
      }
    }
    this.lastDedupedByPlateCount = deduped;
    return Array.from(bestByKey.values());
  }

  queryBboxSlots(minLng: number, minLat: number, maxLng: number, maxLat: number): Set<number> {
    const out = new Set<number>();
    const y0 = Math.floor(minLat * 50) - 1;
    const y1 = Math.floor(maxLat * 50) + 1;
    const x0 = Math.floor(minLng * 50) - 1;
    const x1 = Math.floor(maxLng * 50) + 1;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const set = this.grid.get((y << 16) ^ x);
        if (set) for (const s of set) out.add(s);
      }
    }
    return out;
  }

  getSourcesDiagnostics() {
    const now = Date.now();
    const maxAgeMs = CONFIG.LIVE_MAX_AGE_SEC * 1000;
    const byEndpoint = {
      chalo_socket: 0,
      chalo_nearby: 0,
      chalo_vasudha: 0,
      chalo_eta: 0,
      bmtc_route: 0,
      bmtc_vehicle: 0,
    };
    let mergedUnique = 0;
    const byRoute = new Map<string, number>();

    for (const slot of this.getDeduplicatedSlots()) {
      if (this.isCached[slot] === 1) continue;
      if ((now - this.fixTs[slot]) > maxAgeMs) continue;
      mergedUnique++;
      const ep = CODE_TO_ENDPOINT[this.sourceEndpointCode[slot]] || 'chalo_socket';
      byEndpoint[ep] = (byEndpoint[ep] || 0) + 1;

      const rNo = this.routeNos[slot] || String(this.routeParentId[slot] || 'unknown');
      byRoute.set(rNo, (byRoute.get(rNo) || 0) + 1);
    }

    const top10Routes = Array.from(byRoute.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([routeNo, count]) => ({ routeNo, count }));

    return {
      liveWindowSec: CONFIG.LIVE_MAX_AGE_SEC,
      mergedUnique,
      byEndpoint,
      top10Routes,
    };
  }

  getCoverageAndFreshnessStats() {
    const now = Date.now();
    const liveMs = CONFIG.LIVE_MAX_AGE_SEC * 1000;
    const delayedMs = CONFIG.DELAYED_MAX_AGE_SEC * 1000;
    const ages: number[] = [];

    let totalUniqueVehicles = 0;
    let totalActiveVehicles = 0;
    let freshGpsVehicles = 0;
    let staleGpsVehicles = 0;
    let singleSourceVehicles = 0;
    let multiSourceVehicles = 0;
    let bmtcOnlyVehicles = 0;
    let chaloOnlyVehicles = 0;
    let seenByBothVehicles = 0;
    let duplicatePlateClusters = 0;
    let potentialDuplicateMarkers = 0;

    const slots = this.getDeduplicatedSlots();
    const plateGroups = new Map<string, number[]>();

    for (const slot of slots) {
      if (this.isCached[slot] === 1) continue;
      totalUniqueVehicles++;
      const ageMs = Math.max(0, now - this.fixTs[slot]);
      const ageSec = Math.floor(ageMs / 1000);
      ages.push(ageSec);
      if (ageMs <= delayedMs) totalActiveVehicles++;
      if (ageMs <= liveMs) freshGpsVehicles++;
      else staleGpsVehicles++;

      const obs = this.lastSourceObs.get(slot);
      const hasBmtc = Boolean(obs?.bmtc || this.bmtcFixTs[slot] > 0);
      const hasChalo = Boolean(obs?.chalo || this.chaloFixTs[slot] > 0);
      if (hasBmtc && hasChalo) {
        multiSourceVehicles++;
        seenByBothVehicles++;
      } else if (hasBmtc) {
        singleSourceVehicles++;
        bmtcOnlyVehicles++;
      } else if (hasChalo) {
        singleSourceVehicles++;
        chaloOnlyVehicles++;
      }

      const p = this.plates[slot];
      if (isRealRegistration(p)) {
        let g = plateGroups.get(p);
        if (!g) { g = []; plateGroups.set(p, g); }
        g.push(slot);
      }
    }

    for (const arr of plateGroups.values()) {
      if (arr.length > 1) {
        duplicatePlateClusters++;
        // Count as potential duplicate marker only if two unmerged slots for same plate are within 1km of each other simultaneously
        for (let i = 0; i < arr.length - 1; i++) {
          const sA = arr[i], sB = arr[i + 1];
          if (haversineMeters(this.rawLat[sA], this.rawLng[sA], this.rawLat[sB], this.rawLng[sB]) <= 1000) {
            potentialDuplicateMarkers++;
          }
        }
      }
    }

    ages.sort((a, b) => a - b);
    const pct = (p: number) => ages.length > 0 ? ages[Math.min(ages.length - 1, Math.floor(ages.length * p))] : null;

    return {
      totalUniqueVehicles,
      totalActiveVehicles,
      freshGpsVehicles,
      staleGpsVehicles,
      singleSourceVehicles,
      multiSourceVehicles,
      bmtcOnlyVehicles,
      chaloOnlyVehicles,
      seenByBothVehicles,
      unmatchedObservations: this.ambiguousIdentityEvents,
      duplicatePlateClusters,
      duplicateMarkerCount: potentialDuplicateMarkers,
      positionAgePercentilesSec: {
        p50: pct(0.5),
        p90: pct(0.9),
        p95: pct(0.95),
        p99: pct(0.99),
      },
    };
  }

  getIdentityDiagnostics() {
    let bmtcVehicleIdCount = 0;
    let chaloVehicleIdCount = 0;
    let chaloDeviceCount = 0;
    let streamFallbackCount = 0;
    let plateFallbackCount = 0;
    let otherCount = 0;

    for (const slot of this.idToSlot.values()) {
      const sid = this.stableIds[slot] || '';
      if (sid.startsWith('BMTC:VEHICLE:')) bmtcVehicleIdCount++;
      else if (sid.startsWith('CHALO:VEHICLE:')) chaloVehicleIdCount++;
      else if (sid.startsWith('CHALO:DEVICE:')) chaloDeviceCount++;
      else if (sid.startsWith('CHALO:STREAM:')) streamFallbackCount++;
      else if (sid.includes(':PLATE:') || sid.startsWith('CHALO:PLATE:')) plateFallbackCount++;
      else otherCount++;
    }

    const multiVehiclePlates: { plate: string; count: number; routeNos: string[] }[] = [];
    for (const [plate, slots] of this.plateToSlots.entries()) {
      if (slots.size > 1) {
        multiVehiclePlates.push({
          plate,
          count: slots.size,
          routeNos: Array.from(slots).map(s => this.routeNos[s] || '').filter(Boolean),
        });
      }
    }
    multiVehiclePlates.sort((a, b) => b.count - a.count);

    const beforeDeduplication = this.idToSlot.size;
    const deduped = this.getDeduplicatedSlots();

    return {
      totalCanonicalRecords: beforeDeduplication,
      afterDeduplication: deduped.length,
      byIdentityTier: {
        bmtcVehicleId: bmtcVehicleIdCount,
        vehicleId: bmtcVehicleIdCount + chaloVehicleIdCount,
        chaloVehicleId: chaloVehicleIdCount,
        chaloDevice: chaloDeviceCount,
        streamFallback: streamFallbackCount,
        plateFallback: plateFallbackCount,
        other: otherCount,
      },
      identityUpgrades: this.identityUpgrades,
      crossSourceMerges: this.crossSourceMerges,
      ambiguousIdentityEvents: this.ambiguousIdentityEvents,
      platesWithMultipleVehicles: {
        count: multiVehiclePlates.length,
        sample: multiVehiclePlates.slice(0, 10),
      },
      decisionCounts: {
        ...this.decisionCounts,
        dedupedByPlate: this.lastDedupedByPlateCount,
      },
    };
  }

  getVehicleHealthRecord(slot: number, now = Date.now(), apiBusIds?: Set<number>) {
    const ageSec = Math.max(0, Math.floor((now - this.fixTs[slot]) / 1000));
    const freshness = ageSec > CONFIG.PARKED_AFTER_SEC ? 'parked' : (ageSec > CONFIG.LIVE_MAX_AGE_SEC ? 'delayed' : 'live');
    const obs = this.lastSourceObs.get(slot);
    const availSources = [obs?.bmtc ? 'bmtc' : null, obs?.chalo ? 'chalo' : null].filter(Boolean);
    return {
      slot,
      vehicleId: this.ids[slot],
      stableId: this.stableIds[slot],
      identityConfidence: this.identityConfidences[slot],
      bmtcVehicleId: this.bmtcVehicleIds[slot] || null,
      chaloVehicleId: this.chaloVehicleIds[slot] || null,
      chaloDeviceId: this.chaloDeviceIds[slot] || null,
      streamId: this.streamIds[slot] || null,
      providerTripId: this.providerTripIds[slot] || null,
      chaloRouteId: this.chaloRouteIds[slot] || null,
      plate: this.plates[slot],
      routeNo: this.routeNos[slot],
      routeParentId: this.routeParentId[slot],
      direction: this.direction[slot] === 1 ? 'DOWN' : 'UP',
      selectedSource: this.sourceId[slot] === 2 ? 'bmtc' : 'chalo',
      selectedEndpoint: CODE_TO_ENDPOINT[this.sourceEndpointCode[slot]] || 'chalo_socket',
      availableSourceCount: availSources.length,
      availableSources: availSources,
      lat: Number(this.lat[slot].toFixed(6)),
      lng: Number(this.lng[slot].toFixed(6)),
      rawLat: Number(this.rawLat[slot].toFixed(6)),
      rawLng: Number(this.rawLng[slot].toFixed(6)),
      isSnapped: this.isSnapped[slot] === 1,
      isDetour: this.isDetour[slot] === 1,
      perpDistM: Math.round(this.perpDist[slot]),
      fixTs: this.fixTs[slot],
      fixAtIso: this.fixTs[slot] ? new Date(this.fixTs[slot]).toISOString() : null,
      lastReceivedAtIso: this.lastSeen[slot] ? new Date(this.lastSeen[slot]).toISOString() : null,
      timestampConfidence: this.timestampConfidences[slot],
      bmtcFixTs: this.bmtcFixTs[slot] || null,
      chaloFixTs: this.chaloFixTs[slot] || null,
      ageSec,
      freshness,
      distinctFixCount: this.distinctFixCounts[slot],
      repeatedCoordCount: this.repeatedCoordCounts[slot],
      rejectedObservationsCount: this.rejectedCounts[slot],
      lastRejectionReason: this.lastRejectionReasons[slot] || null,
      otherProviderUpdating: availSources.length > 1,
      providerObservations: obs || null,
      isCached: this.isCached[slot] === 1,
      inApiBuses: apiBusIds ? apiBusIds.has(this.ids[slot]) : undefined,
      hiddenByFrontendRule: ageSec > CONFIG.DELAYED_MAX_AGE_SEC,
    };
  }

  getCompactPayload(bbox?: [number, number, number, number] | null, sinceTs = 0, selectedRoute = '', onlyDirty = false) {
    const now = Date.now();
    const slots = this.getDeduplicatedSlots();
    const counts = {
      all: 0, live: 0, delayed: 0, parked: 0,
      standard: 0, ac: 0, express: 0, feeder: 0,
      subCounts: { all: 0, exp: 0, ring: 0, g: 0, kbs: 0 },
      liveMaxAgeSec: CONFIG.LIVE_MAX_AGE_SEC,
      delayedMaxAgeSec: CONFIG.DELAYED_MAX_AGE_SEC,
      parkedAfterSec: CONFIG.PARKED_AFTER_SEC,
      liveThresholdSec: CONFIG.LIVE_MAX_AGE_SEC
    };

    const marginLng = bbox ? Math.max(0.015, (bbox[2] - bbox[0]) * 0.12) : 0;
    const marginLat = bbox ? Math.max(0.015, (bbox[3] - bbox[1]) * 0.12) : 0;
    const buses: any[] = [];
    let cachedCount = 0;
    let liveSourceCount = 0;

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (this.isCached[slot]) cachedCount++;
      else liveSourceCount++;

      if (this.isCached[slot] === 1 && this.livePolledRoutes.has(this.routeParentId[slot])) continue;

      const ageSec = Math.max(0, Math.floor((now - this.fixTs[slot]) / 1000));
      const st = ageSec > CONFIG.PARKED_AFTER_SEC ? STATE_PARKED : (ageSec > CONFIG.LIVE_MAX_AGE_SEC ? STATE_DELAYED : this.state[slot]);
      const tc = NUM_TO_TYPE[this.typeClass[slot]] || 'standard';
      const sf = NUM_TO_SUB[this.subFamily[slot]] || 'std';

      if (this.isCached[slot] === 0) {
        if (st === STATE_PARKED) {
          counts.parked++;
        } else if (st === STATE_DELAYED) {
          counts.delayed++;
        } else {
          counts.live++;
          if (tc === 'express') {
            counts.express++;
            counts.subCounts.all++;
            if ((counts.subCounts as any)[sf] !== undefined) (counts.subCounts as any)[sf]++;
          } else if (tc === 'ac') counts.ac++;
          else if (tc === 'feeder') counts.feeder++;
          else counts.standard++;
        }
      }

      if (onlyDirty && !this.dirty[slot]) continue;
      if (sinceTs > 0 && this.lastSeen[slot] <= sinceTs) continue;

      const isSel = selectedRoute && (String(this.routeParentId[slot]) === selectedRoute || this.routeNos[slot] === selectedRoute);
      if (bbox && !isSel) {
        if (this.lng[slot] < bbox[0] - marginLng || this.lng[slot] > bbox[2] + marginLng ||
            this.lat[slot] < bbox[1] - marginLat || this.lat[slot] > bbox[3] + marginLat) {
          continue;
        }
      }

      const dirStr: 'UP' | 'DOWN' = this.direction[slot] === 1 ? 'DOWN' : 'UP';
      const stateStr = st === STATE_PARKED ? 'parked' : (st === STATE_DELAYED ? 'delayed' : 'live');
      const hasGeom = geometryStore.getCorridor(this.routeParentId[slot], dirStr) ? 1 : 0;

      buses.push([
        this.ids[slot],
        this.plates[slot],
        this.routeNos[slot],
        Math.round(this.lat[slot] * 1e5) / 1e5,
        Math.round(this.lng[slot] * 1e5) / 1e5,
        Math.round(this.heading[slot]),
        Math.round(this.obsSpeedMs[slot] * 3.6),
        this.typeCodes[slot],
        this.nextStops[slot],
        this.etas[slot],
        ageSec,
        this.isDetour[slot],
        [],
        this.isExpress[slot],
        this.routeParentId[slot],
        dirStr,
        Math.round(this.s[slot]),
        Number((this.obsSpeedMs[slot] || 0).toFixed(2)),
        this.fixTs[slot],
        this.isSnapped[slot],
        tc,
        sf,
        0,
        this.isDetour[slot],
        0,
        null,
        Math.round(this.perpDist[slot]),
        st === STATE_PARKED ? 1 : 0,
        st === STATE_STOPPED ? 1 : 0,
        stateStr,
        hasGeom
      ]);
    }

    counts.all = counts.live + counts.delayed;
    const isUsingCached = liveSourceCount === 0 && cachedCount > 0;
    return {
      serverTs: now,
      status: isUsingCached ? 'cached' : 'live',
      isCached: isUsingCached,
      cachedAgeSec: isUsingCached && this.snapshotTimestamp ? Math.floor((now - this.snapshotTimestamp) / 1000) : 0,
      counts,
      buses,
      dropped: Array.from(this.droppedIds),
      isPartial: Boolean(bbox || sinceTs > 0 || onlyDirty)
    };
  }

  clearDirtyFlags(): void {
    this.dirty.fill(0);
    this.droppedIds.clear();
  }

  saveSnapshot(): void {
    try {
      const now = Date.now();
      const rows: any[] = [];
      for (const slot of this.idToSlot.values()) {
        if (now - this.fixTs[slot] > CONFIG.STORE_RETENTION_SEC * 1000) continue;
        rows.push({
          id: this.ids[slot],
          stableId: this.stableIds[slot],
          bmtcVehicleId: this.bmtcVehicleIds[slot] || undefined,
          plate: this.plates[slot],
          routeNo: this.routeNos[slot],
          routeParentId: this.routeParentId[slot],
          lat: this.rawLat[slot],
          lng: this.rawLng[slot],
          heading: this.heading[slot],
          speedMs: this.obsSpeedMs[slot],
          fixTs: this.fixTs[slot],
          direction: this.direction[slot] === 1 ? 'DOWN' : 'UP',
          typeCode: this.typeCodes[slot],
          typeClass: NUM_TO_TYPE[this.typeClass[slot]] || 'standard',
          subFamily: NUM_TO_SUB[this.subFamily[slot]] || 'std',
          isExpress: this.isExpress[slot] === 1,
          nextStop: this.nextStops[slot],
          eta: this.etas[slot],
          sourceId: this.sourceId[slot] === 2 ? 'bmtc' : 'chalo'
        });
      }
      fs.promises.writeFile(CONFIG.FLEET_SNAPSHOT_FILE, JSON.stringify({
        savedAt: now,
        buses: rows
      })).catch(() => {});
    } catch {}
  }

  loadSnapshot(): number {
    try {
      if (!fs.existsSync(CONFIG.FLEET_SNAPSHOT_FILE)) return 0;
      const raw = JSON.parse(fs.readFileSync(CONFIG.FLEET_SNAPSHOT_FILE, 'utf8'));
      const list = Array.isArray(raw?.buses) ? raw.buses : [];
      const now = Date.now();
      this.snapshotTimestamp = Number(raw?.savedAt || raw?.timestamp || now);
      let loaded = 0;
      for (const b of list) {
        const fixTs = Number(b.fixTs || b.lastSeen || 0);
        if (!b.id || !b.lat || !b.lng || (now - fixTs) > CONFIG.STORE_RETENTION_SEC * 1000) continue;
        const ok = this.ingest({
          vehicleId: Number(b.id),
          stableId: b.stableId || undefined,
          bmtcVehicleId: b.bmtcVehicleId ? Number(b.bmtcVehicleId) : undefined,
          plate: String(b.plate || `BMTC-${b.id}`),
          routeId: Number(b.routeParentId || 0),
          routeNo: b.routeNo || b.route || '',
          lat: Number(b.lat),
          lng: Number(b.lng),
          fixTs,
          speedKmh: Number(b.speedMs || 0) * 3.6,
          heading: Number(b.heading || 0),
          serviceType: '',
          nextStop: b.nextStop || '',
          eta: b.eta || '',
          direction: b.direction === 'DOWN' ? 'DOWN' : 'UP',
          sourceId: b.sourceId === 'bmtc' ? 'bmtc' : 'chalo'
        });
        if (ok) {
          const slot = this.idToSlot.get(Number(b.id));
          if (slot !== undefined) this.isCached[slot] = 1;
          loaded++;
        }
      }
      console.log(`[BusStateStore] Loaded ${loaded} cached buses from snapshot`);
      return loaded;
    } catch {
      return 0;
    }
  }
}

export const busState = new BusStateStore();
