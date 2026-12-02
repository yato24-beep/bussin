import io from 'socket.io-client';
import { CONFIG } from '../config.js';
import { SEED_ROUTES } from '../../routeStore.js';
import { ChaloClient } from './chaloClient.js';
import { ChaloCatalogue } from './chaloCatalogue.js';
import { busState } from '../busState.js';
import type { NormalizedVehicleRecord } from './types.js';

export function normalizePlate(raw: string): string {
  return String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '');
}

export function cleanIdToken(raw: unknown): string {
  return String(raw ?? '').trim();
}

export interface ResolvedChaloIdentity {
  stableId: string;
  chaloVehicleId?: string;
  chaloDeviceId?: string;
  plate: string;
  streamId?: string;
  vehicleIdInt: number;
}

/**
 * Primary Chalo vehicle identity (never bare registration number when provider ID exists):
 * 1. _vehicleId -> CHALO:VEHICLE:<vehicleId>
 * 2. dId (Vasudha device IMEI) -> CHALO:DEVICE:<deviceId>
 * 3. _streamId / CRTS busKey -> CHALO:STREAM:<streamId>
 * 4. registration fallback only if no provider ID exists -> CHALO:PLATE:<registration>
 */
export function resolveChaloIdentity(opts: {
  chaloVehicleId?: unknown;
  chaloDeviceId?: unknown;
  plate?: unknown;
  streamId?: unknown;
}): ResolvedChaloIdentity | null {
  const vid = cleanIdToken(opts.chaloVehicleId);
  const did = cleanIdToken(opts.chaloDeviceId);
  const normPlate = normalizePlate(String(opts.plate ?? ''));
  const sid = cleanIdToken(opts.streamId);

  let stableId = '';
  if (vid.length > 0) {
    stableId = `CHALO:VEHICLE:${vid}`;
  } else if (did.length > 0) {
    stableId = `CHALO:DEVICE:${did}`;
  } else if (sid.length > 0) {
    stableId = `CHALO:STREAM:${sid}`;
  } else if (normPlate.length >= 4) {
    stableId = `CHALO:PLATE:${normPlate}`;
  }

  if (!stableId) return null;
  return {
    stableId,
    chaloVehicleId: vid || undefined,
    chaloDeviceId: did || undefined,
    plate: normPlate,
    streamId: sid || undefined,
    vehicleIdInt: hashStableIdToInt(stableId),
  };
}

export function hashStableIdToInt(stableKey: string): number {
  let h = 2166136261;
  for (let i = 0; i < stableKey.length; i++) {
    h ^= stableKey.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 1000000 + (Math.abs(h) % 90000000);
}

export type TimestampRejectionReason = 'missingTs' | 'futureTs' | 'expiredRetention';

export function classifyTimestampMs(
  rawTime: unknown,
  now = Date.now(),
): { ts: number | null; reason?: TimestampRejectionReason } {
  if (rawTime === null || rawTime === undefined || rawTime === '') {
    return { ts: null, reason: 'missingTs' };
  }
  const n = Number(rawTime);
  if (!Number.isFinite(n) || n <= 0) {
    return { ts: null, reason: 'missingTs' };
  }
  // Seconds (< 1e12) -> milliseconds
  const ts = n < 1e12 ? n * 1000 : n;
  // Reject fixes > 5 min in the future or older than STORE_RETENTION_SEC
  if (ts > now + 300_000) return { ts: null, reason: 'futureTs' };
  if (ts < now - CONFIG.STORE_RETENTION_SEC * 1000) return { ts: null, reason: 'expiredRetention' };
  return { ts };
}

export function normalizeTimestampMs(rawTime: unknown, now = Date.now()): number | null {
  return classifyTimestampMs(rawTime, now).ts;
}

export interface RouteParseAudit {
  rawObjects: number;
  validObjects: number;
  rejectedBadJson: number;
  rejectedMissingIdentity: number;
  rejectedInvalidCoords: number;
  rejectedMissingTs: number;
  rejectedFutureTs: number;
  rejectedExpiredRetention: number;
}

export interface ParsedEtaRecord {
  stopRouteKey: string;
  busKey: string;
  vehicleNo: string;
  etaSec: number;
  isHalted: boolean;
  distM?: number;
  dest?: string;
  routeName?: string;
  fixTs: number;
}

export interface ParsedSocketMessage {
  kind: 'routes' | 'etas' | 'unknown';
  ref: string;
  requestId?: string;
  chaloRouteId?: string;
  vehicles: Array<{
    busKey: string;
    chaloVehicleId?: string;
    plate: string;
    streamId?: string;
    stableId: string;
    lat: number;
    lng: number;
    fixTs: number;
    bearing?: number;
    isHalted: boolean;
    etaSec?: number;
    nextStopId?: string;
    operatorId?: string;
  }>;
  etas: ParsedEtaRecord[];
  parseAudit?: RouteParseAudit;
}

export function parseSocketMessage(raw: unknown, now = Date.now()): ParsedSocketMessage | null {
  let msg: any = raw;
  if (typeof raw === 'string') {
    try { msg = JSON.parse(raw); } catch { return null; }
  }
  if (!msg || typeof msg !== 'object') return null;

  const ref = String(msg.ref || '').trim();
  const requestId = msg.requestId !== undefined ? String(msg.requestId) : undefined;
  const resMap = msg.res;
  if (!ref || !resMap || typeof resMap !== 'object') {
    return { kind: 'unknown', ref, requestId, vehicles: [], etas: [] };
  }

  if (ref.startsWith('routes:')) {
    const chaloRouteId = ref.slice(7);
    const vehicles: ParsedSocketMessage['vehicles'] = [];
    const parseAudit: RouteParseAudit = {
      rawObjects: 0,
      validObjects: 0,
      rejectedBadJson: 0,
      rejectedMissingIdentity: 0,
      rejectedInvalidCoords: 0,
      rejectedMissingTs: 0,
      rejectedFutureTs: 0,
      rejectedExpiredRetention: 0,
    };

    for (const [busKey, val] of Object.entries(resMap)) {
      parseAudit.rawObjects++;
      let v: any = val;
      if (typeof val === 'string') {
        try { v = JSON.parse(val); } catch {
          parseAudit.rejectedBadJson++;
          continue;
        }
      }
      if (!v || typeof v !== 'object') {
        parseAudit.rejectedBadJson++;
        continue;
      }

      const ident = resolveChaloIdentity({
        chaloVehicleId: v.vId ?? v._vehicleId ?? v.vehicleId,
        plate: v.vNo || v.vehicleNo || '',
        streamId: v._streamId || v.streamId || busKey,
      });
      if (!ident) {
        parseAudit.rejectedMissingIdentity++;
        continue;
      }

      const lat = Number(v._latitude ?? v.lat);
      const lng = Number(v._longitude ?? v.lon ?? v.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 11.5 || lat > 18.5 || lng < 74.0 || lng > 78.6) {
        parseAudit.rejectedInvalidCoords++;
        continue;
      }

      const tsResult = classifyTimestampMs(v.tS ?? v.time, now);
      if (tsResult.ts === null) {
        if (tsResult.reason === 'missingTs') parseAudit.rejectedMissingTs++;
        else if (tsResult.reason === 'futureTs') parseAudit.rejectedFutureTs++;
        else if (tsResult.reason === 'expiredRetention') parseAudit.rejectedExpiredRetention++;
        continue;
      }
      const fixTs = tsResult.ts;

      const bearingNum = Number(v.bearing);
      const etaNum = Number(v.eta);

      parseAudit.validObjects++;
      vehicles.push({
        busKey,
        chaloVehicleId: ident.chaloVehicleId,
        plate: ident.plate,
        streamId: ident.streamId || busKey,
        stableId: ident.stableId,
        lat,
        lng,
        fixTs,
        bearing: Number.isFinite(bearingNum) ? ((bearingNum % 360) + 360) % 360 : undefined,
        isHalted: Boolean(v._isHalted ?? v.isHalted),
        etaSec: Number.isFinite(etaNum) && etaNum >= 0 ? etaNum : undefined,
        nextStopId: v.sId ? String(v.sId) : undefined,
        operatorId: v.opId ? String(v.opId) : undefined,
      });
    }

    return { kind: 'routes', ref, requestId, chaloRouteId, vehicles, etas: [], parseAudit };
  }

  if (ref.startsWith('etas:')) {
    const stopRouteKey = ref.slice(5);
    const etas: ParsedEtaRecord[] = [];
    for (const [busKey, val] of Object.entries(resMap)) {
      let v: any = val;
      if (typeof val === 'string') {
        try { v = JSON.parse(val); } catch { continue; }
      }
      if (!v || typeof v !== 'object') continue;
      const fixTs = normalizeTimestampMs(v.tS ?? v.time, now) ?? now;
      const etaSec = Number(v.eta);
      if (!Number.isFinite(etaSec)) continue;
      etas.push({
        stopRouteKey,
        busKey,
        vehicleNo: normalizePlate(String(v.vNo || '')),
        etaSec: Math.max(0, Math.round(etaSec)),
        isHalted: Boolean(v.isHalted),
        distM: Number.isFinite(Number(v.dist)) ? Number(v.dist) : undefined,
        dest: v.dest ? String(v.dest) : undefined,
        routeName: v.rN ? String(v.rN) : undefined,
        fixTs,
      });
    }
    return { kind: 'etas', ref, requestId, vehicles: [], etas };
  }

  return { kind: 'unknown', ref, requestId, vehicles: [], etas: [] };
}

export interface ChaloSocketStats {
  connected: boolean;
  socketUrl: string | null;
  socketPath: string | null;
  catalogueSize: number;
  hotRouteCount: number;
  warmRouteCount: number;
  coldRouteCount: number;
  activeSubscriptions: number;
  subscriptionFailures: number;
  messagesReceived: number;
  vehiclesIngested: number;
  etaMessagesReceived: number;
  recentUniqueVehicles: number;
  lastMessageAt: number;
  lastError: string | null;
}

export class ChaloSocketFeed {
  private socket: ReturnType<typeof io> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private connected = false;
  private socketUrl: string | null = null;
  private socketPath: string | null = null;

  private allRouteIds: string[] = [];
  private hotSet = new Set<string>();
  private hotQueue: string[] = [];
  private hotCursor = 0;
  private warmSet = new Set<string>();
  private warmQueue: string[] = [];
  private warmCursor = 0;
  private coldQueue: string[] = [];
  private coldCursor = 0;
  private lastRouteHit = new Map<string, number>();

  // Continuous `subscribe` refs (deduplicated & restored on reconnect)
  private subscribedRefs = new Set<string>();
  private subscriptionMeta = new Map<string, {
    subscribedAt: number;
    ackReceivedAt: number;
    pushCount: number;
    lastPushAt: number;
    onceCount: number;
    lastOnceAt: number;
    priorityLevel: number;
  }>();
  private viewportRefs = new Map<string, number>();
  private evictionCooldownUntil = new Map<string, number>();
  private lastAllocationReason = new Map<string, string>();
  private pendingSubscribeQueue: string[] = [];
  private pendingSubscribeSet = new Set<string>();
  private inFlightAcks = new Map<string, { sentAt: number; retries: number }>();
  private failedSubscriptions = new Map<string, string>();
  private subscriptionRetries = 0;
  private disconnectCount = 0;
  private lastDisconnectReason: string | null = null;
  private detectedServerLimit: number | null = null;
  private feedStartedAt = Date.now();
  private maxContinuousSubscriptions = CONFIG.CHALO_MAX_CONTINUOUS_SUBSCRIPTIONS;
  private readonly minHoldMs = 30_000;
  private readonly evictionCooldownMs = 45_000;
  private reconnectCount = 0;
  private hasConnectedOnce = false;

  private recentVehicles = new Map<string, number>();
  private seen24h = new Map<string, number>();
  private registrationRegistry = new Map<string, {
    lastSeenAt: number;
    lastFixTs: number;
    seenCount: number;
    routes: Map<string, string>;
    streamIds: Set<string>;
  }>();
  private parseAuditTotals = {
    rawVehicleObjects: 0,
    validVehicleObjects: 0,
    rejectedBadJson: 0,
    rejectedMissingIdentity: 0,
    rejectedInvalidCoords: 0,
    rejectedMissingTs: 0,
    rejectedFutureTs: 0,
    rejectedExpiredRetention: 0,
  };
  private newRegistrationsCount = 0;
  private updatesToExistingRegistrations = 0;
  private pruned24hCount = 0;
  private lastPrunedAt = 0;
  private routeStats = new Map<string, {
    queriedCount: number;
    responseCount: number;
    firstQueriedAt: number;
    lastQueriedAt: number;
    lastResponseAt: number;
    lastBusSeenAt: number;
    lastBusCount: number;
    maxBusCount: number;
    uniqueVehicles: Set<string>;
  }>();
  private etaStore = new Map<string, { ts: number; records: ParsedEtaRecord[] }>();
  private messagesReceived = 0;
  private vehiclesIngested = 0;
  private etaMessagesReceived = 0;
  private subscriptionFailures = 0;
  private lastMessageAt = 0;
  private lastError: string | null = null;
  private reqSeq = 0;

  constructor(
    private readonly client: ChaloClient,
    private readonly catalogue: ChaloCatalogue,
    private readonly getSeedRouteNames: () => string[],
    private readonly onRecord: (rec: NormalizedVehicleRecord, routeName: string) => void
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.syncCatalogue();
    await this.connectSocket();
  }

  stop(): void {
    this.running = false;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.subscribedRefs.clear();
    if (this.socket) {
      try { this.socket.disconnect(); } catch {}
      this.socket = null;
    }
    this.connected = false;
  }

  syncCatalogue(): void {
    const ids = this.catalogue.getAllRouteIds();
    if (ids.length === 0) return;

    const seeds = new Set([...SEED_ROUTES, ...this.getSeedRouteNames()]);
    for (const rawName of seeds) {
      const matched = this.catalogue.findRoutesByName(rawName);
      for (const m of matched) {
        if (!this.hotSet.has(m.routeId)) this.warmSet.add(m.routeId);
      }
    }
    for (const id of ids) {
      const meta = this.catalogue.byRouteId.get(id);
      const rUpper = (meta?.routeName || '').toUpperCase();
      if (/^(500|V-500|KIA-|335|365|201|G-|MF-|O EXP V-213)/.test(rUpper)) {
        if (!this.hotSet.has(id)) this.warmSet.add(id);
      }
    }

    const hot: string[] = [];
    const warm: string[] = [];
    const cold: string[] = [];
    for (const id of ids) {
      if (this.hotSet.has(id)) hot.push(id);
      else if (this.warmSet.has(id)) warm.push(id);
      else cold.push(id);
    }

    this.allRouteIds = ids;
    this.hotQueue = hot;
    this.warmQueue = warm;
    this.coldQueue = cold;
    this.hotCursor = 0;
    this.warmCursor = 0;
    this.coldCursor = 0;
  }

  /**
   * Adds continuous `subscribe` references (e.g. `routes:<id>` or `etas:<stopId>:<routeId>`),
   * deduplicated and capped at maxContinuousSubscriptions.
   */
  getTargetSubscriptionCapacity(): number {
    const cap = this.maxContinuousSubscriptions;
    if (cap > 0) return this.allRouteIds.length > 0 ? Math.min(cap, this.allRouteIds.length) : cap;
    return this.allRouteIds.length;
  }

  getRoutePriority(routeId: string, now = Date.now()): { level: 1 | 2 | 3 | 4; label: 'cold' | 'warm' | 'hot' | 'viewport' } {
    const ref = `routes:${routeId}`;
    const vpExp = this.viewportRefs.get(ref);
    if (vpExp && vpExp > now) return { level: 4, label: 'viewport' };
    if (vpExp && vpExp <= now) this.viewportRefs.delete(ref);
    if (this.hotSet.has(routeId)) return { level: 3, label: 'hot' };
    if (this.warmSet.has(routeId)) return { level: 2, label: 'warm' };
    return { level: 1, label: 'cold' };
  }

  subscribeRefs(refs: string[], isViewport = false): number {
    let added = 0;
    const now = Date.now();
    const targetCap = this.getTargetSubscriptionCapacity();
    const effectiveCap = this.detectedServerLimit ? Math.min(targetCap, this.detectedServerLimit) : targetCap;

    for (const ref of refs) {
      if (!ref) continue;
      if (isViewport) {
        this.viewportRefs.set(ref, now + 120_000);
      }
      const rid = ref.startsWith('routes:') ? ref.slice(7) : '';
      const reqPri = isViewport ? 4 : (rid ? this.getRoutePriority(rid, now).level : 1);

      if (this.subscribedRefs.has(ref)) {
        const sm = this.subscriptionMeta.get(ref);
        if (sm && reqPri > sm.priorityLevel) sm.priorityLevel = reqPri;
        this.lastAllocationReason.delete(ref);
        continue;
      }

      if (this.detectedServerLimit && this.subscribedRefs.size >= this.detectedServerLimit && !isViewport) {
        this.lastAllocationReason.set(ref, 'server_limit_reached');
        continue;
      }

      if (effectiveCap > 0 && this.subscribedRefs.size >= effectiveCap) {
        const cooldownUntil = this.evictionCooldownUntil.get(ref) || 0;
        if (!isViewport && cooldownUntil > now) {
          this.lastAllocationReason.set(ref, 'cooldown');
          continue;
        }
        let evictRef: string | null = null;
        let worstKey = Infinity;
        for (const existing of this.subscribedRefs) {
          const eRid = existing.startsWith('routes:') ? existing.slice(7) : '';
          const ePri = eRid ? this.getRoutePriority(eRid, now).level : 1;
          const sm = this.subscriptionMeta.get(existing);
          const heldMs = sm ? (now - sm.subscribedAt) : this.minHoldMs;

          if (ePri > reqPri) continue;
          if (heldMs < this.minHoldMs && !(reqPri === 4 && ePri < 4)) continue;
          const rs = eRid ? this.routeStats.get(eRid) : undefined;
          const isEmptyOrStale = !rs || rs.lastBusCount === 0 || (now - rs.lastBusSeenAt) > 120_000;
          if (ePri === reqPri && !isEmptyOrStale && heldMs < 60_000) continue;

          const activeBonus = isEmptyOrStale ? 0 : 1_000_000_000;
          const priScore = ePri * 10_000_000_000 + activeBonus + (sm ? sm.subscribedAt : 0);
          if (priScore < worstKey) {
            worstKey = priScore;
            evictRef = existing;
          }
        }
        if (!evictRef) {
          this.lastAllocationReason.set(ref, this.detectedServerLimit ? 'server_limit_reached' : 'diagnostic_cap');
          continue;
        }
        this.subscribedRefs.delete(evictRef);
        this.subscriptionMeta.delete(evictRef);
        this.inFlightAcks.delete(evictRef);
        this.evictionCooldownUntil.set(evictRef, now + this.evictionCooldownMs);
        this.lastAllocationReason.set(evictRef, 'evicted');
        if (this.connected && this.socket) {
          this.emitUnsubscribe(evictRef);
        }
      }

      this.subscribedRefs.add(ref);
      this.failedSubscriptions.delete(ref);
      this.subscriptionMeta.set(ref, {
        subscribedAt: now,
        ackReceivedAt: 0,
        pushCount: 0,
        lastPushAt: 0,
        onceCount: 0,
        lastOnceAt: 0,
        priorityLevel: reqPri,
      });
      this.lastAllocationReason.delete(ref);
      added++;
      if (this.connected && this.socket) {
        if (isViewport || this.inFlightAcks.size < 250) {
          this.inFlightAcks.set(ref, { sentAt: now, retries: 0 });
          this.emitSubscribe(ref);
        } else if (!this.pendingSubscribeSet.has(ref)) {
          this.pendingSubscribeSet.add(ref);
          if (reqPri >= 3) this.pendingSubscribeQueue.unshift(ref);
          else this.pendingSubscribeQueue.push(ref);
        }
      }
    }
    return added;
  }

  requestOnce(ref: string): boolean {
    if (!this.connected || !this.socket || !ref) return false;
    try {
      this.reqSeq++;
      if (ref.startsWith('routes:')) {
        const rid = ref.slice(7);
        let rs = this.routeStats.get(rid);
        if (!rs) {
          rs = { queriedCount: 0, responseCount: 0, firstQueriedAt: Date.now(), lastQueriedAt: 0, lastResponseAt: 0, lastBusSeenAt: 0, lastBusCount: 0, maxBusCount: 0, uniqueVehicles: new Set() };
          this.routeStats.set(rid, rs);
        }
        rs.queriedCount++;
        rs.lastQueriedAt = Date.now();
      }
      this.socket.emit('once', JSON.stringify({
        requestId: `once-${this.reqSeq}`,
        ref,
      }));
      return true;
    } catch {
      this.subscriptionFailures++;
      return false;
    }
  }

  private emitSubscribe(ref: string): void {
    if (!this.socket || !this.connected) return;
    try {
      this.reqSeq++;
      this.socket.emit('subscribe', JSON.stringify({
        requestId: `sub-${this.reqSeq}`,
        ref,
      }));
    } catch {
      this.subscriptionFailures++;
    }
  }

  private emitUnsubscribe(ref: string): void {
    if (!this.socket || !this.connected) return;
    try {
      this.reqSeq++;
      this.socket.emit('unsubscribe', JSON.stringify({
        requestId: `unsub-${this.reqSeq}`,
        ref,
      }));
    } catch {
      // ignore
    }
  }

  getLatestEtas(stopId: string, routeId?: string): ParsedEtaRecord[] {
    const out: ParsedEtaRecord[] = [];
    const cutoff = Date.now() - 180_000;
    for (const [key, entry] of this.etaStore) {
      if (entry.ts < cutoff) {
        this.etaStore.delete(key);
        continue;
      }
      if (routeId && key === `${stopId}:${routeId}`) {
        out.push(...entry.records);
      } else if (!routeId && key.startsWith(`${stopId}:`)) {
        out.push(...entry.records);
      }
    }
    return out;
  }

  private pruneRolling24h(now: number): void {
    const cutoff24h = now - 86_400_000;
    for (const [k, ts] of this.seen24h) {
      if (ts < cutoff24h) this.seen24h.delete(k);
    }
    for (const [k, entry] of this.registrationRegistry) {
      if (entry.lastSeenAt < cutoff24h) {
        this.registrationRegistry.delete(k);
        this.pruned24hCount++;
      }
    }
    this.lastPrunedAt = now;
  }

  getCompletenessAudit(query?: string) {
    const now = Date.now();
    this.pruneRolling24h(now);

    let registrationsOnMultipleRouteIds = 0;
    let registrationsOnMultipleDirectionalVariants = 0;
    let registrationsOnMultipleRouteNames = 0;
    let registrationsOnSingleRoute = 0;

    const multiRouteSample: Array<{
      registration: string;
      lastSeenAt: string;
      lastFixTs: string;
      seenCount: number;
      routeCount: number;
      routeIds: string[];
      routeNames: string[];
      directionalVariants: string[];
      streamIdsCount: number;
    }> = [];

    const queryNorm = query ? normalizePlate(query) : '';
    const queryMatches: typeof multiRouteSample = [];

    for (const [reg, entry] of this.registrationRegistry) {
      const routeIds = Array.from(entry.routes.keys());
      const routeNamesSet = new Set<string>();
      const nameToRouteIds = new Map<string, number>();

      for (const name of entry.routes.values()) {
        if (!name) continue;
        routeNamesSet.add(name);
        nameToRouteIds.set(name, (nameToRouteIds.get(name) || 0) + 1);
      }

      const directionalVariants: string[] = [];
      for (const [name, cnt] of nameToRouteIds) {
        if (cnt > 1) directionalVariants.push(name);
      }

      if (routeIds.length > 1) registrationsOnMultipleRouteIds++;
      else registrationsOnSingleRoute++;

      if (directionalVariants.length > 0) registrationsOnMultipleDirectionalVariants++;
      if (routeNamesSet.size > 1) registrationsOnMultipleRouteNames++;

      const item = {
        registration: reg,
        lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
        lastFixTs: new Date(entry.lastFixTs).toISOString(),
        seenCount: entry.seenCount,
        routeCount: routeIds.length,
        routeIds,
        routeNames: Array.from(routeNamesSet),
        directionalVariants,
        streamIdsCount: entry.streamIds.size,
      };

      if (queryNorm && reg.includes(queryNorm) && queryMatches.length < 25) {
        queryMatches.push(item);
      }
      if (!queryNorm && routeIds.length > 1 && multiRouteSample.length < 15) {
        multiRouteSample.push(item);
      }
    }

    let subscribedAcked = 0;
    let subscribedReceivingPushes = 0;
    let subscribedReceivingOnceOnly = 0;
    let subscribedAckedNeverPushed = 0;
    let subscribedStoppedPushing = 0;
    let subscribedRoutesStale = 0;
    const subscribedStaleSample: string[] = [];
    const subscribedOnceOnlySample: Array<{ routeId: string; lastBusCount: number; responseCount: number; ageSinceBusSec: number | null }> = [];
    for (const ref of this.subscribedRefs) {
      const rid = ref.startsWith('routes:') ? ref.slice(7) : ref;
      const rs = this.routeStats.get(rid);
      const sm = this.subscriptionMeta.get(ref);
      if (sm && sm.ackReceivedAt > 0) {
        subscribedAcked++;
        if (sm.pushCount === 0) subscribedAckedNeverPushed++;
        else if ((now - sm.lastPushAt) > 120_000 && rs && rs.lastBusCount > 0) subscribedStoppedPushing++;
      }
      if (sm && sm.pushCount > 0 && (now - sm.lastPushAt) <= 120_000) {
        subscribedReceivingPushes++;
      } else if (rs && rs.responseCount >= 2 && (now - rs.lastResponseAt) <= 120_000) {
        subscribedReceivingOnceOnly++;
        if (subscribedOnceOnlySample.length < 10) {
          subscribedOnceOnlySample.push({
            routeId: rid,
            lastBusCount: rs.lastBusCount,
            responseCount: rs.responseCount,
            ageSinceBusSec: rs.lastBusSeenAt ? Math.round((now - rs.lastBusSeenAt) / 1000) : null,
          });
        }
      } else {
        subscribedRoutesStale++;
        if (subscribedStaleSample.length < 10) subscribedStaleSample.push(rid);
      }
    }

    const targetCap = this.getTargetSubscriptionCapacity();
    const waitingForSlotCount = Math.max(0, targetCap - this.subscribedRefs.size);
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const elapsedSec = Math.max(1, (now - this.feedStartedAt) / 1000);

    return {
      rollingWindowSec: 86400,
      lastPrunedAt: this.lastPrunedAt ? new Date(this.lastPrunedAt).toISOString() : null,
      pruned24hCount: this.pruned24hCount,
      parseAudit: { ...this.parseAuditTotals },
      subscriptions: {
        totalCatalogueRoutes: this.allRouteIds.length,
        targetContinuousSubscriptions: targetCap,
        configuredCapacity: this.maxContinuousSubscriptions,
        activeSubscriptions: this.subscribedRefs.size,
        subscribedAcked,
        subscribedReceivingPushes,
        subscribedReceivingOnceOnly,
        subscribedAckedNeverPushed,
        subscribedStoppedPushing,
        subscribedOnceOnlySample,
        subscribedRoutesStale,
        subscribedStaleSample,
        waitingForSlotCount,
        inFlightAckCount: this.inFlightAcks.size,
        failedSubscriptionsCount: this.failedSubscriptions.size,
        subscriptionRetries: this.subscriptionRetries,
        subscriptionFailures: this.subscriptionFailures,
        disconnectCount: this.disconnectCount,
        reconnectCount: this.reconnectCount,
        lastDisconnectReason: this.lastDisconnectReason,
        detectedServerLimit: this.detectedServerLimit,
        socketTraffic: {
          messagesReceived: this.messagesReceived,
          vehiclesIngested: this.vehiclesIngested,
          messagesPerSec: Math.round((this.messagesReceived / elapsedSec) * 10) / 10,
        },
        memory: {
          rssMB: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
          heapUsedMB: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
        },
        cpu: {
          userMs: Math.round(cpu.user / 1000),
          systemMs: Math.round(cpu.system / 1000),
        },
      },
      uniqueRegistrations24h: this.registrationRegistry.size,
      newRegistrationsCount: this.newRegistrationsCount,
      updatesToExistingRegistrations: this.updatesToExistingRegistrations,
      overlap: {
        registrationsOnSingleRoute,
        registrationsOnMultipleRouteIds,
        registrationsOnMultipleDirectionalVariants,
        registrationsOnMultipleRouteNames,
      },
      matches: queryNorm ? queryMatches : multiRouteSample,
    };
  }

  getRouteSubscriptionState(routeId: string) {
    const now = Date.now();
    const ref = `routes:${routeId}`;
    const rs = this.routeStats.get(routeId);
    const sm = this.subscriptionMeta.get(ref);
    const pri = this.getRoutePriority(routeId, now);
    const inSubscribedRefs = this.subscribedRefs.has(ref);
    const inflight = this.inFlightAcks.get(ref);
    return {
      routeId,
      ref,
      priority: pri.label,
      priorityLevel: pri.level,
      inSubscribedRefs,
      acknowledged: Boolean(sm && sm.ackReceivedAt > 0),
      waitingForSubscription: !inSubscribedRefs,
      notAllocatedReason: inSubscribedRefs ? null : (this.lastAllocationReason.get(ref) || 'waiting_in_queue'),
      retryCount: inflight ? inflight.retries : 0,
      subscriptionMeta: sm ? {
        subscribedAt: new Date(sm.subscribedAt).toISOString(),
        ackReceivedAt: sm.ackReceivedAt ? new Date(sm.ackReceivedAt).toISOString() : null,
        pushCount: sm.pushCount,
        lastPushAt: sm.lastPushAt ? new Date(sm.lastPushAt).toISOString() : null,
        onceCount: sm.onceCount,
        lastOnceAt: sm.lastOnceAt ? new Date(sm.lastOnceAt).toISOString() : null,
      } : null,
      routeStats: rs ? {
        queriedCount: rs.queriedCount,
        responseCount: rs.responseCount,
        lastQueriedAt: rs.lastQueriedAt ? new Date(rs.lastQueriedAt).toISOString() : null,
        lastResponseAt: rs.lastResponseAt ? new Date(rs.lastResponseAt).toISOString() : null,
        lastBusSeenAt: rs.lastBusSeenAt ? new Date(rs.lastBusSeenAt).toISOString() : null,
        lastBusCount: rs.lastBusCount,
      } : null,
    };
  }

  getSeenRegistrationEntries(): Array<{ registration: string; lastSeenAt: number; lastFixTs: number; routeIds: string[] }> {
    const out: Array<{ registration: string; lastSeenAt: number; lastFixTs: number; routeIds: string[] }> = [];
    for (const [reg, entry] of this.registrationRegistry) {
      out.push({
        registration: reg,
        lastSeenAt: entry.lastSeenAt,
        lastFixTs: entry.lastFixTs,
        routeIds: Array.from(entry.routes.keys()),
      });
    }
    return out;
  }

  getCoverageReport() {
    const now = Date.now();
    this.pruneRolling24h(now);

    let routesQueried = 0;
    let routesResponded = 0;
    let routesWithBuses = 0;
    let routesWithZeroBuses = 0;
    let activeLive = 0;
    let activeEmpty = 0;
    let inactive = 0;
    let unknown = 0;

    const topRoutes: Array<{ routeId: string; routeName: string; uniqueVehicles: number; lastBusCount: number; lastResponseAt: string | null }> = [];
    const zeroBusSample: Array<{ routeId: string; routeName: string; queriedCount: number }> = [];
    const staleRoutesSample: Array<{ routeId: string; routeName: string; ageSinceResponseSec: number; lastBusCount: number }> = [];

    for (const rid of this.allRouteIds) {
      const rs = this.routeStats.get(rid);
      const meta = this.catalogue.byRouteId.get(rid);
      const rName = meta?.routeName || '';

      if (!rs || (rs.queriedCount === 0 && rs.responseCount === 0)) {
        unknown++;
        continue;
      }
      if (rs.queriedCount > 0) routesQueried++;
      if (rs.responseCount > 0) routesResponded++;

      if (rs.uniqueVehicles.size > 0 || rs.lastBusCount > 0) {
        routesWithBuses++;
        if (rs.lastBusCount > 0 && (now - rs.lastBusSeenAt) <= 900_000) {
          activeLive++;
        } else {
          activeEmpty++;
        }
        topRoutes.push({
          routeId: rid,
          routeName: rName,
          uniqueVehicles: rs.uniqueVehicles.size,
          lastBusCount: rs.lastBusCount,
          lastResponseAt: rs.lastResponseAt ? new Date(rs.lastResponseAt).toISOString() : null,
        });
        if (rs.lastResponseAt > 0 && (now - rs.lastResponseAt) > 180_000 && staleRoutesSample.length < 15) {
          staleRoutesSample.push({
            routeId: rid,
            routeName: rName,
            ageSinceResponseSec: Math.round((now - rs.lastResponseAt) / 1000),
            lastBusCount: rs.lastBusCount,
          });
        }
      } else {
        routesWithZeroBuses++;
        const spanMs = rs.firstQueriedAt > 0 ? (now - rs.firstQueriedAt) : 0;
        // Only classify as inactive after >=10 empty responses spanning >=1h; never after 1-2 empty snapshots
        if (rs.responseCount >= 10 && spanMs >= 3600_000) inactive++;
        else activeEmpty++;

        if (zeroBusSample.length < 15) {
          zeroBusSample.push({ routeId: rid, routeName: rName, queriedCount: rs.queriedCount });
        }
      }
    }

    topRoutes.sort((a, b) => b.uniqueVehicles - a.uniqueVehicles || b.lastBusCount - a.lastBusCount);

    return {
      totalCatalogueRoutes: this.allRouteIds.length,
      routesQueried,
      routesResponded,
      routesUnqueried: Math.max(0, this.allRouteIds.length - routesQueried),
      routesWithBuses,
      routesWithZeroBuses,
      classification: {
        active_live: activeLive,
        active_empty: activeEmpty,
        inactive,
        unknown,
      },
      uniqueRegistrations24h: this.seen24h.size,
      topRoutesByVehicles: topRoutes.slice(0, 15),
      staleRoutesSample,
      zeroBusRoutesSample: zeroBusSample,
    };
  }

  getStats(): ChaloSocketStats {
    const cutoff = Date.now() - CONFIG.LIVE_MAX_AGE_SEC * 1000;
    let recentCount = 0;
    for (const [id, ts] of this.recentVehicles) {
      if (ts >= cutoff) recentCount++;
      else if (ts < Date.now() - 600_000) this.recentVehicles.delete(id);
    }
    return {
      connected: this.connected,
      socketUrl: this.socketUrl,
      socketPath: this.socketPath,
      catalogueSize: this.allRouteIds.length,
      hotRouteCount: this.hotQueue.length,
      warmRouteCount: this.warmQueue.length,
      coldRouteCount: this.coldQueue.length,
      activeSubscriptions: this.subscribedRefs.size,
      subscriptionFailures: this.subscriptionFailures,
      messagesReceived: this.messagesReceived,
      vehiclesIngested: this.vehiclesIngested,
      etaMessagesReceived: this.etaMessagesReceived,
      recentUniqueVehicles: recentCount,
      lastMessageAt: this.lastMessageAt,
      lastError: this.lastError,
    };
  }

  private promoteRoute(routeId: string): void {
    this.lastRouteHit.set(routeId, Date.now());
    if (!this.hotSet.has(routeId)) {
      this.hotSet.add(routeId);
      this.warmSet.delete(routeId);
      this.hotQueue.push(routeId);
    }
    const targetCap = this.getTargetSubscriptionCapacity();
    if (targetCap === 0 || this.subscribedRefs.size < targetCap) {
      this.subscribeRefs([`routes:${routeId}`]);
    }
  }

  private async connectSocket(): Promise<void> {
    if (!this.running) return;

    const cfg = await this.client.getSocketConfig(CONFIG.CHALO_CITY, true);
    if (!cfg?.connection?.baseUrl || !cfg?.connection?.path) {
      this.lastError = 'Failed to load CRTS socket config';
      setTimeout(() => {
        if (this.running) this.connectSocket().catch(() => {});
      }, 5000);
      return;
    }

    const conn = cfg.connection;
    this.socketUrl = conn.baseUrl;
    this.socketPath = conn.path;

    const sock = io(conn.baseUrl, {
      path: conn.path,
      transports: Array.isArray(conn.transports) && conn.transports.length > 0
        ? conn.transports
        : ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: conn.reconnectionDelay || 1000,
      reconnectionDelayMax: conn.reconnectionDelayMax || 15000,
      randomizationFactor: conn.randomizationFactor ?? 0.5,
      timeout: conn.timeout || 20000,
      extraHeaders: { 'User-Agent': CONFIG.USER_AGENT },
    });
    this.socket = sock;

    sock.on('connect', () => {
      this.connected = true;
      this.lastError = null;
      if (this.hasConnectedOnce) this.reconnectCount++;
      this.hasConnectedOnce = true;
      console.log(`[chalo-socket] Connected to ${conn.baseUrl}${conn.path} (id=${sock.id})`);

      // Pace-restore all active continuous subscriptions after reconnect (viewport & hot routes first)
      this.inFlightAcks.clear();
      this.pendingSubscribeQueue = [];
      this.pendingSubscribeSet.clear();
      const hotRefs: string[] = [];
      const otherRefs: string[] = [];
      for (const ref of this.subscribedRefs) {
        const rid = ref.startsWith('routes:') ? ref.slice(7) : '';
        if (this.viewportRefs.has(ref) || (rid && this.hotSet.has(rid))) hotRefs.push(ref);
        else otherRefs.push(ref);
      }
      for (const ref of [...hotRefs, ...otherRefs]) {
        this.pendingSubscribeSet.add(ref);
        this.pendingSubscribeQueue.push(ref);
      }
      this.startSweepLoop();
    });

    sock.on('disconnect', (reason: string) => {
      this.connected = false;
      this.disconnectCount++;
      this.lastDisconnectReason = reason;
      this.lastError = `disconnect: ${reason}`;
      if (this.disconnectCount >= 2 && this.subscribedRefs.size > 1000 && !this.detectedServerLimit) {
        this.detectedServerLimit = Math.max(1000, this.subscribedRefs.size - 100);
      }
      if (this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    });

    sock.on('connect_error', (err: any) => {
      this.connected = false;
      this.lastError = `connect_error: ${err?.message || err}`;
    });

    sock.on('error', (err: any) => {
      this.lastError = `socket error: ${err?.message || err}`;
    });

    sock.on('message', (raw: any) => {
      this.handleMessage(raw);
    });
  }

  private startSweepLoop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    const intervalMs = Math.max(150, CONFIG.CHALO_SOCKET_INTERVAL_MS || 250);

    // Paced continuous subscription pump + conservative `once` fallback ONLY for
    // unacked routes or previously-active subscribed routes whose pushes went silent (>90s)
    this.sweepTimer = setInterval(() => {
      if (!this.running || !this.connected || !this.socket || CONFIG.CHALO_KILL_SWITCH) return;

      const now = Date.now();
      const onceBatch: string[] = [];

      const considerOnce = (id: string, maxBatch: number, allowEmptyRefresh = false) => {
        if (onceBatch.length >= maxBatch) return;
        const ref = `routes:${id}`;
        const sm = this.subscriptionMeta.get(ref);
        const rs = this.routeStats.get(id);
        const acked = Boolean(sm && sm.ackReceivedAt > 0);
        const lastActivity = sm ? Math.max(sm.lastPushAt, sm.lastOnceAt) : 0;
        const silentActive = acked && rs && rs.lastBusCount > 0 && (now - lastActivity) > 25_000;
        const emptyRefresh = allowEmptyRefresh && acked && (now - Math.max(lastActivity, sm!.ackReceivedAt)) > 45_000;
        const recentlyQueried = rs && (now - rs.lastQueriedAt) < 12_000;
        if ((!acked || silentActive || emptyRefresh) && !recentlyQueried) {
          onceBatch.push(id);
        }
      };

      if (this.hotQueue.length > 0) {
        const count = Math.min(40, this.hotQueue.length);
        for (let steps = 0; steps < count && this.hotQueue.length > 0 && onceBatch.length < 10; steps++) {
          const idx = this.hotCursor % this.hotQueue.length;
          const id = this.hotQueue[idx];
          const lastHit = this.lastRouteHit.get(id) || 0;
          if (lastHit > 0 && (now - lastHit) > 1_800_000) {
            this.hotSet.delete(id);
            this.hotQueue.splice(idx, 1);
            if (!this.warmSet.has(id)) {
              this.warmSet.add(id);
              this.warmQueue.push(id);
            }
            if (this.hotQueue.length === 0) break;
            if (idx >= this.hotQueue.length) this.hotCursor = 0;
            continue;
          }
          this.hotCursor = (idx + 1) % this.hotQueue.length;
          considerOnce(id, 10, false);
        }
      }

      if (this.warmQueue.length > 0 && onceBatch.length < 16) {
        const count = Math.min(32, this.warmQueue.length);
        for (let i = 0; i < count && onceBatch.length < 16; i++) {
          const id = this.warmQueue[this.warmCursor % this.warmQueue.length];
          this.warmCursor = (this.warmCursor + 1) % this.warmQueue.length;
          if (!this.hotSet.has(id)) considerOnce(id, 16, true);
        }
      }

      if (this.coldQueue.length > 0 && onceBatch.length < 18) {
        const count = Math.min(12, this.coldQueue.length);
        for (let i = 0; i < count && onceBatch.length < 18; i++) {
          const id = this.coldQueue[this.coldCursor % this.coldQueue.length];
          this.coldCursor = (this.coldCursor + 1) % this.coldQueue.length;
          if (!this.hotSet.has(id) && !this.warmSet.has(id)) considerOnce(id, 18, true);
        }
      }

      for (const routeId of onceBatch) {
        this.requestOnce(`routes:${routeId}`);
      }

      // Paced continuous subscription pump (retries, backpressure, and full-catalogue expansion)
      this.pumpContinuousSubscriptions(now);
    }, intervalMs);
  }

  private pumpContinuousSubscriptions(now: number): void {
    if (!this.connected || !this.socket) return;

    // 1. Check timed-out ACKs for retries or failure reporting
    for (const [ref, inflight] of this.inFlightAcks) {
      if (now - inflight.sentAt < 10_000) continue;
      if (inflight.retries < 3) {
        inflight.retries++;
        inflight.sentAt = now;
        this.subscriptionRetries++;
        this.emitSubscribe(ref);
      } else {
        this.inFlightAcks.delete(ref);
        this.subscribedRefs.delete(ref);
        this.subscriptionMeta.delete(ref);
        this.failedSubscriptions.set(ref, 'ack_timeout');
        this.lastAllocationReason.set(ref, 'ack_timeout');
      }
    }

    // 2. Backpressure guard: pause new subscribes if >= 250 ACKs are in flight
    if (this.inFlightAcks.size >= 250) return;

    // 3. Emit paced batch of pending reconnect/queued subscribes (up to 50 per tick = 250/sec)
    let sentThisTick = 0;
    while (this.pendingSubscribeQueue.length > 0 && sentThisTick < 50 && this.inFlightAcks.size < 250) {
      const ref = this.pendingSubscribeQueue.shift()!;
      this.pendingSubscribeSet.delete(ref);
      if (this.subscribedRefs.has(ref)) {
        const sm = this.subscriptionMeta.get(ref);
        if (sm && sm.ackReceivedAt === 0 && !this.inFlightAcks.has(ref)) {
          this.inFlightAcks.set(ref, { sentAt: now, retries: 0 });
          this.emitSubscribe(ref);
          sentThisTick++;
        }
      }
    }

    // 4. Expand continuous subscriptions across hot -> warm -> cold queues up to target capacity
    const targetCap = this.getTargetSubscriptionCapacity();
    const effectiveCap = this.detectedServerLimit ? Math.min(targetCap, this.detectedServerLimit) : targetCap;
    if (this.subscribedRefs.size >= effectiveCap || sentThisTick >= 50) return;

    const toAdd: string[] = [];
    const maxBatch = Math.min(50 - sentThisTick, effectiveCap - this.subscribedRefs.size);
    const queues = [this.hotQueue, this.warmQueue, this.coldQueue];
    for (const q of queues) {
      for (const rid of q) {
        if (toAdd.length >= maxBatch) break;
        const ref = `routes:${rid}`;
        if (!this.subscribedRefs.has(ref) && !this.failedSubscriptions.has(ref)) {
          toAdd.push(ref);
        }
      }
      if (toAdd.length >= maxBatch) break;
    }
    if (toAdd.length > 0) {
      this.subscribeRefs(toAdd, false);
    }
  }

  public handleMessage(raw: unknown, now = Date.now()): void {
    const parsed = parseSocketMessage(raw, now);
    if (!parsed) return;

    this.messagesReceived++;
    this.lastMessageAt = now;
    if (this.messagesReceived % 1000 === 0) {
      this.pruneRolling24h(now);
    }

    if (parsed.kind === 'etas') {
      this.etaMessagesReceived++;
      if (parsed.etas.length > 0) {
        const key = parsed.ref.slice(5);
        this.etaStore.set(key, { ts: now, records: parsed.etas });
      }
      return;
    }

    if (parsed.kind !== 'routes' || !parsed.chaloRouteId) return;

    if (parsed.parseAudit) {
      this.parseAuditTotals.rawVehicleObjects += parsed.parseAudit.rawObjects;
      this.parseAuditTotals.validVehicleObjects += parsed.parseAudit.validObjects;
      this.parseAuditTotals.rejectedBadJson += parsed.parseAudit.rejectedBadJson;
      this.parseAuditTotals.rejectedMissingIdentity += parsed.parseAudit.rejectedMissingIdentity;
      this.parseAuditTotals.rejectedInvalidCoords += parsed.parseAudit.rejectedInvalidCoords;
      this.parseAuditTotals.rejectedMissingTs += parsed.parseAudit.rejectedMissingTs;
      this.parseAuditTotals.rejectedFutureTs += parsed.parseAudit.rejectedFutureTs;
      this.parseAuditTotals.rejectedExpiredRetention += parsed.parseAudit.rejectedExpiredRetention;
    }

    const chaloRouteId = parsed.chaloRouteId;
    const sm = this.subscriptionMeta.get(parsed.ref);
    if (sm) {
      if (parsed.requestId && parsed.requestId.startsWith('sub-')) {
        sm.ackReceivedAt = now;
        this.inFlightAcks.delete(parsed.ref);
      } else if (parsed.requestId && parsed.requestId.startsWith('once-')) {
        sm.onceCount++;
        sm.lastOnceAt = now;
      } else {
        sm.pushCount++;
        sm.lastPushAt = now;
      }
    }
    let rs = this.routeStats.get(chaloRouteId);
    if (!rs) {
      rs = { queriedCount: 0, responseCount: 0, firstQueriedAt: now, lastQueriedAt: 0, lastResponseAt: 0, lastBusSeenAt: 0, lastBusCount: 0, maxBusCount: 0, uniqueVehicles: new Set() };
      this.routeStats.set(chaloRouteId, rs);
    }
    rs.responseCount++;
    rs.lastResponseAt = now;
    rs.lastBusCount = parsed.vehicles.length;
    if (parsed.vehicles.length > 0) rs.lastBusSeenAt = now;
    if (parsed.vehicles.length > rs.maxBusCount) rs.maxBusCount = parsed.vehicles.length;
    busState.recordSourceRoutePoll('chalo', parsed.requestId?.startsWith('once-') ? 'chalo_once' : 'chalo_socket', 0, parsed.vehicles.length, chaloRouteId);

    const meta = this.catalogue.byRouteId.get(chaloRouteId);
    const routeName = meta?.routeName || '';
    const inferredServiceType = this.catalogue.inferServiceType(chaloRouteId);
    let sawRecent = false;

    for (const v of parsed.vehicles) {
      rs.uniqueVehicles.add(v.stableId);
      const regKey = v.plate || v.stableId;
      this.seen24h.set(regKey, now);
      let regEntry = this.registrationRegistry.get(regKey);
      if (!regEntry) {
        regEntry = {
          lastSeenAt: now,
          lastFixTs: v.fixTs,
          seenCount: 1,
          routes: new Map([[chaloRouteId, routeName]]),
          streamIds: new Set(v.streamId ? [v.streamId] : []),
        };
        this.registrationRegistry.set(regKey, regEntry);
        this.newRegistrationsCount++;
      } else {
        regEntry.lastSeenAt = Math.max(regEntry.lastSeenAt, now);
        regEntry.lastFixTs = Math.max(regEntry.lastFixTs, v.fixTs);
        regEntry.seenCount++;
        regEntry.routes.set(chaloRouteId, routeName);
        if (v.streamId) regEntry.streamIds.add(v.streamId);
        this.updatesToExistingRegistrations++;
      }
      if (v.fixTs >= now - CONFIG.DELAYED_MAX_AGE_SEC * 1000) {
        sawRecent = true;
      }

      const { routeId, lowConfidence } = this.catalogue.resolveRouteParentId(routeName, v.lat, v.lng);
      const direction = this.catalogue.resolveRouteDirection(chaloRouteId, routeId);

      const deliveryKind = parsed.requestId?.startsWith('sub-')
        ? 'sub_ack'
        : (parsed.requestId?.startsWith('once-') ? 'once' : 'push');

      const rec: NormalizedVehicleRecord = {
        vehicleId: hashStableIdToInt(v.stableId),
        stableId: v.stableId,
        providerVehicleId: v.chaloVehicleId || v.streamId || v.busKey,
        providerRouteId: chaloRouteId,
        chaloVehicleId: v.chaloVehicleId,
        plate: v.plate,
        routeId,
        routeNo: routeName || undefined,
        direction,
        lat: v.lat,
        lng: v.lng,
        fixTs: v.fixTs,
        sourceFixAt: v.fixTs,
        providerResponseAt: now,
        receivedTs: now,
        timestampConfidence: 'verified_gps',
        deliveryKind,
        speedKmh: v.isHalted ? 0 : undefined,
        heading: v.bearing,
        serviceType: inferredServiceType,
        tripState: v.isHalted ? 0 : 1,
        isHalted: v.isHalted,
        chaloRouteId,
        streamId: v.streamId || v.busKey,
        operatorId: v.operatorId,
        nextStopId: v.nextStopId,
        etaSec: v.etaSec,
        eta: v.etaSec !== undefined ? `${Math.max(1, Math.round(v.etaSec / 60))} min` : undefined,
        lowConfidence,
        sourceId: 'chalo',
        sourceEndpoint: 'chalo_socket',
      };

      this.recentVehicles.set(v.stableId, Math.max(this.recentVehicles.get(v.stableId) || 0, v.fixTs));
      this.vehiclesIngested++;
      this.onRecord(rec, routeName);
    }

    if (sawRecent) {
      this.promoteRoute(chaloRouteId);
    }
  }
}
