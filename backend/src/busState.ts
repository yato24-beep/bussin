import fs from 'fs';
import { CONFIG } from './config.js';
import { geometryStore } from './geometryStore.js';
import { SourceArbiter } from './sources/arbiter.js';
import { classifyBusType } from '../routeClassifier.js';
import type { NormalizedVehicleRecord } from './sources/types.js';

export const MAX_BUS_SLOTS = 7500;
export const STATE_MOVING = 0;
export const STATE_STOPPED = 1;
export const STATE_DELAYED = 2;
export const STATE_PARKED = 3;

const TYPE_TO_NUM: Record<string, number> = { standard: 0, ac: 1, express: 2, feeder: 3 };
const NUM_TO_TYPE = ['standard', 'ac', 'express', 'feeder'];
const SUB_TO_NUM: Record<string, number> = { std: 0, ac: 1, mf: 2, exp: 3, ring: 4, g: 5, kbs: 6 };
const NUM_TO_SUB = ['std', 'ac', 'mf', 'exp', 'ring', 'g', 'kbs'];

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export class BusStateStore {
  // Struct-of-Arrays (SoA) typed arrays for up to 7,500 buses
  public readonly ids = new Int32Array(MAX_BUS_SLOTS);
  public readonly fixTs = new Float64Array(MAX_BUS_SLOTS);
  public readonly lastSeen = new Float64Array(MAX_BUS_SLOTS);
  public readonly lat = new Float32Array(MAX_BUS_SLOTS);
  public readonly lng = new Float32Array(MAX_BUS_SLOTS);
  public readonly rawLat = new Float32Array(MAX_BUS_SLOTS);
  public readonly rawLng = new Float32Array(MAX_BUS_SLOTS);
  public readonly s = new Float32Array(MAX_BUS_SLOTS);
  public readonly speedMs = new Float32Array(MAX_BUS_SLOTS); // reported GPS speed (m/s)
  public readonly obsSpeedMs = new Float32Array(MAX_BUS_SLOTS); // filtered observed speed (m/s)
  public readonly heading = new Float32Array(MAX_BUS_SLOTS);
  public readonly perpDist = new Float32Array(MAX_BUS_SLOTS);
  public readonly routeParentId = new Int32Array(MAX_BUS_SLOTS);
  public readonly state = new Uint8Array(MAX_BUS_SLOTS); // 0=moving,1=stopped,2=delayed,3=parked
  public readonly direction = new Uint8Array(MAX_BUS_SLOTS); // 0=UP,1=DOWN
  public readonly typeClass = new Uint8Array(MAX_BUS_SLOTS);
  public readonly subFamily = new Uint8Array(MAX_BUS_SLOTS);
  public readonly isDetour = new Uint8Array(MAX_BUS_SLOTS);
  public readonly isSnapped = new Uint8Array(MAX_BUS_SLOTS);
  public readonly isExpress = new Uint8Array(MAX_BUS_SLOTS);
  public readonly isCached = new Uint8Array(MAX_BUS_SLOTS);
  public readonly staleFlag = new Int8Array(MAX_BUS_SLOTS).fill(-1);
  public readonly sourceId = new Uint8Array(MAX_BUS_SLOTS); // 0=bmtc,1=chalo
  public readonly dirty = new Uint8Array(MAX_BUS_SLOTS);

  // Parallel string/metadata arrays
  public readonly plates: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly routeNos: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly nextStops: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly etas: string[] = new Array(MAX_BUS_SLOTS).fill('');
  public readonly typeCodes: number[] = new Array(MAX_BUS_SLOTS).fill(0);
  public readonly gridCellKeys: number[] = new Array(MAX_BUS_SLOTS).fill(0);
  public readonly stationaryCount: Uint8Array = new Uint8Array(MAX_BUS_SLOTS);
  public readonly offRouteCount: Uint8Array = new Uint8Array(MAX_BUS_SLOTS);
  public readonly consecutiveMisses: Uint8Array = new Uint8Array(MAX_BUS_SLOTS);
  public readonly firstMissAt: Float64Array = new Float64Array(MAX_BUS_SLOTS);
  private lastSeenRouteHistory = new Map<number, { routeId: number; ts: number }[]>();
  private recentlyRetired = new Map<number, { routeId: number; retiredAt: number }>();
  public retirementLog: { vehicleId: number; plate: string; routeId: number; routeNo: string; retiredAt: string; lastUpstreamTs: string; seenOnOtherRoute10m: boolean; missSpanSec: number }[] = [];
  public ghostStats = { totalRetirements: 0, falseRetirements: 0, deferredBy3MinRule: 0, deferredByOtherRouteRule: 0 };

  public idToSlot = new Map<number, number>();
  public livePolledRoutes = new Set<number>();
  private freeSlots: number[] = [];
  private activeCount = 0;

  // 0.02° spatial grid index for bbox queries
  private grid = new Map<number, Set<number>>();

  // Per-(routeParentId, istHour) learned speed profile (m/s) in compact Float32Array
  private speedProfile = new Map<number, Float32Array>();

  public readonly arbiter = new SourceArbiter();
  public droppedIds = new Set<number>();
  public newFixTimestamps: number[] = [];
  public decisionCounts = { accepted: 0, notNewer: 0, invalidCoords: 0, noiseJump: 0, retiredAfter3Misses: 0 };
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
    const iy = Math.floor(lat * 50); // 0.02 deg cells (~2.2 km)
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
      // Evict oldest slot if at 7,500 cap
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
    this.activeCount++;
    return slot;
  }

  private deleteSlot(slot: number): void {
    const id = this.ids[slot];
    if (!id) return;
    this.idToSlot.delete(id);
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
    if (!arr) return 5.5; // ~20 km/h city fallback when no observation yet
    const h = ((hour % 24) + 24) % 24;
    return arr[h] > 0 ? arr[h] : 5.5;
  }

  ingest(rec: NormalizedVehicleRecord, routeNoFallback = ''): boolean {
    const now = Date.now();
    // 1. Validate coords (Karnataka bbox + 0/0)
    if (!Number.isFinite(rec.lat) || !Number.isFinite(rec.lng) ||
        rec.lat === 0 || rec.lng === 0 ||
        rec.lat < 11.5 || rec.lat > 18.5 || rec.lng < 74.0 || rec.lng > 78.6) {
      this.decisionCounts.invalidCoords++;
      return false;
    }

    // 2. Clock-skew correction (clamp future timestamps > 10s ahead of server clock)
    const fixTs = rec.fixTs > now + 10000 ? now : rec.fixTs;
    const prevSlot = this.idToSlot.get(rec.vehicleId);

    // 3. Source arbiter / stale-fix protection
    if (prevSlot !== undefined && this.isCached[prevSlot] === 0) {
      const existingFix = this.fixTs[prevSlot];
      const existingRich = this.speedMs[prevSlot] > 0 && this.heading[prevSlot] >= 0;
      if (fixTs < existingFix) {
        this.lastSeen[prevSlot] = now;
        this.decisionCounts.notNewer++;
        return false;
      }
      if (!this.arbiter.shouldAccept(existingFix, existingRich, { ...rec, fixTs })) {
        this.lastSeen[prevSlot] = now;
        this.decisionCounts.notNewer++;
        return false;
      }
    }

    // 4. Noise-jump filter with 2-fix respawn acceptance
    if (prevSlot !== undefined && this.isCached[prevSlot] === 0 && fixTs > this.fixTs[prevSlot]) {
      const dtSec = Math.max(1, (fixTs - this.fixTs[prevSlot]) / 1000);
      const jumpM = haversineMeters(this.rawLat[prevSlot], this.rawLng[prevSlot], rec.lat, rec.lng);
      if (jumpM / dtSec > 30 || (jumpM > 800 && dtSec < 25)) {
        const pj = this.pendingJump.get(rec.vehicleId);
        const pjDt = pj ? Math.max(1, (fixTs - pj.ts) / 1000) : 0;
        const pjDist = pj ? haversineMeters(pj.lat, pj.lng, rec.lat, rec.lng) : Infinity;
        if (pj && fixTs > pj.ts && (pjDist <= 500 || pjDist / pjDt <= 30)) {
          this.pendingJump.delete(rec.vehicleId);
        } else {
          this.pendingJump.set(rec.vehicleId, { lat: rec.lat, lng: rec.lng, ts: fixTs });
          this.lastSeen[prevSlot] = now;
          this.decisionCounts.noiseJump++;
          return false;
        }
      } else {
        this.pendingJump.delete(rec.vehicleId);
      }
    }

    const slot = this.allocSlot(rec.vehicleId);
    const isNewFix = prevSlot === undefined || this.isCached[slot] === 1 || fixTs > this.fixTs[slot];
    const dirStr: 'UP' | 'DOWN' = rec.direction === 'DOWN' ? 'DOWN' : 'UP';
    const prevS = (prevSlot !== undefined && this.routeParentId[slot] === rec.routeId) ? this.s[slot] : null;
    const prevLat = prevSlot !== undefined ? this.rawLat[slot] : rec.lat;
    const prevLng = prevSlot !== undefined ? this.rawLng[slot] : rec.lng;
    const prevFixTs = prevSlot !== undefined ? this.fixTs[slot] : fixTs;

    // 5. Polyline projection & detour state
    const proj = geometryStore.project(rec.routeId, dirStr, rec.lat, rec.lng, prevS);
    const offRouteNow = !proj.isSnapped || proj.perpDist > 60;
    if (isNewFix) {
      this.offRouteCount[slot] = offRouteNow ? Math.min(255, this.offRouteCount[slot] + 1) : 0;
    }
    const detour = this.offRouteCount[slot] >= 2 || (this.isDetour[slot] === 1 && offRouteNow);

    // 6. Filtered observed speed (never display predicted speed as measured)
    const reportedMs = rec.speedKmh !== undefined && rec.speedKmh > 0 ? (rec.speedKmh * 1000) / 3600 : 0;
    const wasStopped = prevSlot !== undefined && this.stationaryCount[slot] >= 2;
    let obsMs = this.obsSpeedMs[slot];
    if (isNewFix && prevSlot !== undefined && fixTs > prevFixTs) {
      const dtSec = Math.max(1, (fixTs - prevFixTs) / 1000);
      const distM = (proj.isSnapped && prevS !== null && proj.s > prevS && !detour)
        ? (proj.s - prevS)
        : haversineMeters(prevLat, prevLng, rec.lat, rec.lng);
      const effDtSec = (wasStopped && distM >= 15) ? Math.min(dtSec, 25) : dtSec;
      const instMs = Math.min(25, distM / effDtSec);
      obsMs = (wasStopped && distM >= 15) ? Math.max(4.5, instMs) : (obsMs > 0 ? (obsMs * 0.65 + instMs * 0.35) : instMs);
      if (instMs > 0.5 && dtSec <= 120) {
        const istHour = new Date(fixTs + 5.5 * 3600 * 1000).getUTCHours();
        this.recordRouteHourSpeed(rec.routeId, istHour, instMs);
      }
    } else if (reportedMs > 0 && obsMs === 0) {
      obsMs = reportedMs;
    }

    // 7. Stopped detection: ONLY when >= 2 distinct fixes have < 10 m movement (BMTC often reports speed=0 while moving)
    const movedM = prevSlot !== undefined ? haversineMeters(prevLat, prevLng, rec.lat, rec.lng) : 999;
    if (isNewFix) {
      if (movedM < 10) {
        this.stationaryCount[slot] = Math.min(255, this.stationaryCount[slot] + 1);
      } else {
        this.stationaryCount[slot] = 0;
      }
    }
    const isStopped = this.stationaryCount[slot] >= 2;

    const routeNo = rec.routeNo || routeNoFallback || this.routeNos[slot] || '';
    const cls = classifyBusType(rec.serviceType, routeNo, rec.plate, rec.serviceTypeId || 0);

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
    this.routeParentId[slot] = rec.routeId;
    this.direction[slot] = dirStr === 'DOWN' ? 1 : 0;
    this.typeClass[slot] = TYPE_TO_NUM[cls.typeCode] ?? 0;
    this.subFamily[slot] = SUB_TO_NUM[cls.subFamily] ?? 0;
    this.isExpress[slot] = cls.isExpress ? 1 : 0;

    if (isNewFix && fixTs > 0) {
      const receiptAgeSec = Math.max(0, Math.floor((now - fixTs) / 1000));
      const tcKey = cls.typeCode || 'standard';
      if (this.receiptAgeSumByClass[tcKey] !== undefined) {
        this.receiptAgeSumByClass[tcKey] += receiptAgeSec;
        this.receiptAgeCountByClass[tcKey]++;
      }
    }
    if (rec.routeId && this.onRouteDiscovered) {
      this.onRouteDiscovered(rec.routeId, routeNo);
    }
    this.isDetour[slot] = detour ? 1 : 0;
    this.isSnapped[slot] = !detour && proj.isSnapped ? 1 : 0;
    this.isCached[slot] = 0;
    this.staleFlag[slot] = rec.staleFlag !== undefined && !isNaN(rec.staleFlag) ? (rec.staleFlag ? 1 : 0) : -1;
    this.consecutiveMisses[slot] = 0;
    this.firstMissAt[slot] = 0;
    // Track per-vehicle route history (last 10 min) and check false-retirement audit
    const ret = this.recentlyRetired.get(rec.vehicleId);
    if (ret) {
      if (now - ret.retiredAt <= 1800000) {
        this.ghostStats.falseRetirements++;
      }
      this.recentlyRetired.delete(rec.vehicleId);
    }
    let rhist = this.lastSeenRouteHistory.get(rec.vehicleId);
    if (!rhist) { rhist = []; this.lastSeenRouteHistory.set(rec.vehicleId, rhist); }
    const existingEntry = rhist.find(x => x.routeId === rec.routeId);
    if (existingEntry) existingEntry.ts = now;
    else rhist.push({ routeId: rec.routeId, ts: now });
    if (rhist.length > 6) rhist.shift();
    this.sourceId[slot] = rec.sourceId === 'chalo' ? 1 : 0;
    this.dirty[slot] = 1;

    const ageSec = Math.max(0, Math.floor((now - fixTs) / 1000));
    this.state[slot] = ageSec > CONFIG.PARKED_AFTER_SEC ? STATE_PARKED
      : (ageSec > CONFIG.LIVE_MAX_AGE_SEC ? STATE_DELAYED : (isStopped ? STATE_STOPPED : STATE_MOVING));

    this.plates[slot] = rec.plate;
    this.routeNos[slot] = routeNo;
    this.nextStops[slot] = rec.nextStop || '';
    this.etas[slot] = rec.eta || '';
    this.typeCodes[slot] = cls.code;

    this.updateGrid(slot, this.lat[slot], this.lng[slot]);
    this.decisionCounts.accepted++;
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
   * Retire only if (a) its last route succeeded in 3 polls spanning >= 3 min without returning it
   * AND (b) it has not been seen on any other route in the last 10 min.
   */
  markRoutePolled(routeId: number, returnedVehicleIds: Set<number>): number {
    this.livePolledRoutes.add(routeId);
    const now = Date.now();
    let retired = 0;
    for (const slot of Array.from(this.idToSlot.values())) {
      if (this.isCached[slot] === 1 || this.routeParentId[slot] !== routeId) continue;
      const vid = this.ids[slot];
      if (returnedVehicleIds.has(vid)) {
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
          const rhist = this.lastSeenRouteHistory.get(vid) || [];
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
          this.recentlyRetired.set(vid, { routeId, retiredAt: now });
          this.retirementLog.push({
            vehicleId: vid,
            plate,
            routeId,
            routeNo,
            retiredAt: new Date(now).toISOString(),
            lastUpstreamTs: lastUpTs,
            seenOnOtherRoute10m: seenOther10m,
            missSpanSec: Math.round(missSpanMs / 1000)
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
   * Plate dedupe keeping newest fixTs; never collapses two physical buses sharing a placeholder plate.
   */
  getDeduplicatedSlots(): number[] {
    const bestByPlate = new Map<string, number>();
    let deduped = 0;
    for (const slot of this.idToSlot.values()) {
      const rawPlate = (this.plates[slot] || '').trim().toUpperCase();
      const isRealPlate = rawPlate.length >= 6 &&
        !/^BMTC[-_]?0*$/i.test(rawPlate) &&
        !/^(NA|N\/A|NULL|NONE|UNKNOWN|0+)$/i.test(rawPlate);
      const pk = isRealPlate ? rawPlate : `id:${this.ids[slot]}`;
      const prev = bestByPlate.get(pk);
      if (prev === undefined) {
        bestByPlate.set(pk, slot);
      } else {
        deduped++;
        if (this.fixTs[slot] > this.fixTs[prev]) {
          bestByPlate.set(pk, slot);
        }
      }
    }
    this.lastDedupedByPlateCount = deduped;
    return Array.from(bestByPlate.values());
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

      // Skip a cached bus only if its route has been polled live this session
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
          eta: this.etas[slot]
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
          sourceId: 'bmtc'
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
