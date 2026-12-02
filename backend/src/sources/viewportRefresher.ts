import { CONFIG } from '../config.js';
import { busState } from '../busState.js';
import { TokenBucket } from './tokenBucket.js';
import { normalizePlate } from './chaloSocket.js';
import type { NormalizedVehicleRecord } from './types.js';

export interface ViewportEntry {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
  followedBusId: number | null;
  expiresAt: number;
}

export interface VehicleRefreshState {
  lastAttemptAt: number;
  lastSuccessFixTs: number;
  consecutiveMisses: number;
  nextDueAt: number;
}

export interface ViewportRefresherDeps {
  chaloLookup: (plate: string, routeId: number, routeNo: string, maxCacheMs: number) => Promise<NormalizedVehicleRecord | null>;
  chaloIngest: (rec: NormalizedVehicleRecord, routeNo: string) => void;
  chaloIsEnabled: () => boolean;
  chaloLastError: () => string | null;
  bmtcPollVehicle: (bmtcVehicleId: number) => Promise<NormalizedVehicleRecord | null>;
  bmtcLookupVidByPlate?: (plate: string) => Promise<number | null>;
  bmtcIsEnabled: () => boolean;
  maxRps?: number;
  staleThresholdSec?: number;
  normalCooldownMs?: number;
  followedCooldownMs?: number;
}

export class ViewportVehicleRefresher {
  private readonly deps: ViewportRefresherDeps;
  private readonly combinedBucket: TokenBucket;
  private readonly viewports = new Map<string, ViewportEntry>();
  private readonly busStates = new Map<number, VehicleRefreshState>();
  private readonly missingBmtcPlateUntil = new Map<string, number>();
  private readonly reqTimestamps: number[] = [];

  private running = false;
  private killed = !CONFIG.VIEWPORT_REFRESH_ENABLED;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chaloBackoffUntil = 0;
  private bmtcBackoffUntil = 0;
  private chaloErrStreak = 0;
  private bmtcErrStreak = 0;

  public totalRequests = 0;
  public chaloRequests = 0;
  public chaloHits = 0;
  public bmtcRequests = 0;
  public bmtcHits = 0;
  public lastCycleAt = 0;
  public lastEligibleCount = 0;
  public stoppedByViewportLeaveCount = 0;

  constructor(deps: ViewportRefresherDeps) {
    this.deps = deps;
    const cap = () => Math.min(15, Math.max(1, this.deps.maxRps ?? CONFIG.VIEWPORT_REFRESH_MAX_RPS));
    this.combinedBucket = new TokenBucket(cap, 2);
  }

  updateViewport(
    viewerKey: string,
    bbox: [number, number, number, number],
    followedBusId: number | null = null,
    ttlMs = 25_000
  ): void {
    const now = Date.now();
    this.viewports.set(viewerKey, {
      minLng: bbox[0],
      minLat: bbox[1],
      maxLng: bbox[2],
      maxLat: bbox[3],
      followedBusId: followedBusId && Number.isFinite(followedBusId) ? followedBusId : null,
      expiresAt: now + ttlMs,
    });
    this.pruneExpiredViewports(now);
  }

  removeViewport(viewerKey: string): void {
    this.viewports.delete(viewerKey);
  }

  setFollowedBus(viewerKey: string, busId: number | null): void {
    const vp = this.viewports.get(viewerKey);
    if (vp) {
      vp.followedBusId = busId && Number.isFinite(busId) ? busId : null;
      vp.expiresAt = Date.now() + 25_000;
    }
  }

  setKilled(killed: boolean): void {
    this.killed = killed;
  }

  isKilled(): boolean {
    return this.killed;
  }

  private pruneExpiredViewports(now = Date.now()): void {
    for (const [k, v] of this.viewports.entries()) {
      if (v.expiresAt < now) this.viewports.delete(k);
    }
  }

  private recordReq(now = Date.now()): void {
    this.totalRequests++;
    this.reqTimestamps.push(now);
    const cut = now - 65_000;
    while (this.reqTimestamps.length > 0 && this.reqTimestamps[0] < cut) {
      this.reqTimestamps.shift();
    }
  }

  getActiveFollowedIds(now = Date.now()): Set<number> {
    this.pruneExpiredViewports(now);
    const out = new Set<number>();
    for (const vp of this.viewports.values()) {
      if (vp.followedBusId) out.add(vp.followedBusId);
    }
    return out;
  }

  collectEligibleCandidates(now = Date.now()): Array<{
    slot: number;
    vehicleId: number;
    plate: string;
    bmtcVehicleId: number;
    routeParentId: number;
    routeNo: string;
    fixTs: number;
    ageSec: number;
    isFollowed: boolean;
    priority: number;
  }> {
    this.pruneExpiredViewports(now);
    if (this.viewports.size === 0) {
      // Stop refreshing all tracked state once no active viewport exists
      this.busStates.clear();
      return [];
    }

    const staleSec = this.deps.staleThresholdSec ?? CONFIG.VIEWPORT_REFRESH_STALE_SEC;
    const normalCooldown = this.deps.normalCooldownMs ?? CONFIG.VIEWPORT_REFRESH_COOLDOWN_MS;
    const followedCooldown = this.deps.followedCooldownMs ?? CONFIG.VIEWPORT_REFRESH_FOLLOWED_MS;

    const inViewSlots = new Set<number>();
    const activeFollowed = new Set<number>();
    for (const vp of this.viewports.values()) {
      if (vp.followedBusId) activeFollowed.add(vp.followedBusId);
      for (const s of busState.queryBboxSlots(vp.minLng, vp.minLat, vp.maxLng, vp.maxLat)) {
        if (busState.isCached[s] === 1) continue;
        const lat = busState.rawLat[s];
        const lng = busState.rawLng[s];
        if (lng >= vp.minLng && lng <= vp.maxLng && lat >= vp.minLat && lat <= vp.maxLat) {
          inViewSlots.add(s);
        }
      }
    }

    // Stop refreshing buses that left all active viewports
    const inViewVehicleIds = new Set<number>();
    for (const s of inViewSlots) {
      inViewVehicleIds.add(busState.ids[s]);
    }
    for (const vid of Array.from(this.busStates.keys())) {
      if (!inViewVehicleIds.has(vid)) {
        this.busStates.delete(vid);
        this.stoppedByViewportLeaveCount++;
      }
    }

    const candidates: Array<{
      slot: number;
      vehicleId: number;
      plate: string;
      bmtcVehicleId: number;
      routeParentId: number;
      routeNo: string;
      fixTs: number;
      ageSec: number;
      isFollowed: boolean;
      priority: number;
    }> = [];

    for (const s of inViewSlots) {
      const vid = busState.ids[s];
      const fixTs = busState.fixTs[s];
      const ageSec = (now - fixTs) / 1000;
      const isFollowed = activeFollowed.has(vid);

      if (!isFollowed) {
        if (ageSec <= staleSec || ageSec > CONFIG.DELAYED_MAX_AGE_SEC) continue;
      } else {
        if (ageSec < 3 || ageSec > CONFIG.DELAYED_MAX_AGE_SEC) continue;
      }

      const normPlate = normalizePlate(busState.plates[s] || '');
      const hasValidPlate = /^[A-Z]{2}\d{1,2}[A-Z0-9]{1,6}$/.test(normPlate);
      const bmtcVid = busState.bmtcVehicleIds[s] || (hasValidPlate ? (busState.plateToBmtcVehicleId.get(normPlate) || 0) : 0);
      if (!hasValidPlate && !bmtcVid) continue;

      let st = this.busStates.get(vid);
      if (st && fixTs > st.lastSuccessFixTs) {
        // Upstream pushed or polled a fresher fix externally — reset backoff immediately
        st.lastSuccessFixTs = fixTs;
        st.consecutiveMisses = 0;
        st.nextDueAt = fixTs + (isFollowed ? followedCooldown : normalCooldown);
      }

      if (st && now < st.nextDueAt) continue;

      // Priority: followed first, then 20s-180s actively moving candidates, then 180s-900s, then >900s
      const overdueMs = st ? Math.max(0, now - st.nextDueAt) : 60_000;
      const bandBias = isFollowed ? 1_000_000 : (ageSec <= 180 ? 200_000 : (ageSec <= 900 ? 50_000 : 1_000));
      const priority = bandBias + overdueMs + Math.min(30_000, ageSec * 50);

      candidates.push({
        slot: s,
        vehicleId: vid,
        plate: normPlate,
        bmtcVehicleId: bmtcVid,
        routeParentId: busState.routeParentId[s],
        routeNo: busState.routeNos[s] || '',
        fixTs,
        ageSec,
        isFollowed,
        priority,
      });
    }

    candidates.sort((a, b) => b.priority - a.priority);
    this.lastEligibleCount = candidates.length;
    return candidates;
  }

  async refreshOne(c: {
    slot: number;
    vehicleId: number;
    plate: string;
    bmtcVehicleId: number;
    routeParentId: number;
    routeNo: string;
    fixTs: number;
    isFollowed: boolean;
  }): Promise<boolean> {
    if (this.killed) return false;
    const normalCooldown = this.deps.normalCooldownMs ?? CONFIG.VIEWPORT_REFRESH_COOLDOWN_MS;
    const followedCooldown = this.deps.followedCooldownMs ?? CONFIG.VIEWPORT_REFRESH_FOLLOWED_MS;
    const now = Date.now();

    let st = this.busStates.get(c.vehicleId);
    if (!st) {
      st = { lastAttemptAt: 0, lastSuccessFixTs: c.fixTs, consecutiveMisses: 0, nextDueAt: 0 };
      this.busStates.set(c.vehicleId, st);
    }

    const baseCooldown = c.isFollowed ? followedCooldown : normalCooldown;
    st.lastAttemptAt = now;

    // If the bus left viewport while queued, abort immediately
    const slot0 = busState.idToSlot.get(c.vehicleId) ?? c.slot;
    if (!c.isFollowed) {
      const slotStillInView = Array.from(this.viewports.values()).some(vp =>
        vp.expiresAt >= now &&
        busState.rawLng[slot0] >= vp.minLng && busState.rawLng[slot0] <= vp.maxLng &&
        busState.rawLat[slot0] >= vp.minLat && busState.rawLat[slot0] <= vp.maxLat
      );
      if (!slotStillInView) {
        this.busStates.delete(c.vehicleId);
        return false;
      }
    }

    const fixBefore = busState.fixTs[slot0] || c.fixTs;
    let gotNewerFix = false;

    // 1. Chalo Vasudha bus endpoint FIRST
    if (!this.killed && this.deps.chaloIsEnabled() && c.plate.length >= 6 && now >= this.chaloBackoffUntil) {
      await this.combinedBucket.acquire();
      if (this.killed) return false;
      const reqNow = Date.now();
      this.recordReq(reqNow);
      this.chaloRequests++;
      const errBefore = this.deps.chaloLastError();
      const cacheMs = c.isFollowed ? 2500 : 9000;
      const rec = await this.deps.chaloLookup(c.plate, c.routeParentId, c.routeNo, cacheMs).catch(() => null);
      busState.recordSourceRoutePoll('chalo', 'chalo_vasudha', c.routeParentId, rec ? 1 : 0, undefined, c.vehicleId);

      const errAfter = this.deps.chaloLastError();
      if (errAfter && errAfter !== errBefore && (errAfter.includes('403') || errAfter.includes('429'))) {
        this.chaloErrStreak++;
        this.chaloBackoffUntil = reqNow + Math.min(120_000, 10_000 * (2 ** Math.min(4, this.chaloErrStreak - 1)));
      } else if (rec) {
        this.chaloErrStreak = 0;
        if (rec.fixTs > fixBefore) {
          this.deps.chaloIngest(rec, c.routeNo);
          const curSlot = busState.idToSlot.get(c.vehicleId) ?? slot0;
          if (busState.fixTs[curSlot] > fixBefore) {
            this.chaloHits++;
            gotNewerFix = true;
          }
        }
      }
    }

    // 2. BMTC VehicleTripDetails_v2 SECOND (only if Chalo Vasudha did not deliver a fresher fix)
    let bmtcVid = c.bmtcVehicleId;
    if (!bmtcVid && !gotNewerFix && !this.killed && this.deps.bmtcIsEnabled() && this.deps.bmtcLookupVidByPlate && c.plate.length >= 6 && Date.now() >= this.bmtcBackoffUntil) {
      const missUntil = this.missingBmtcPlateUntil.get(c.plate) || 0;
      if (Date.now() >= missUntil) {
        await this.combinedBucket.acquire();
        if (this.killed) return false;
        this.recordReq(Date.now());
        this.bmtcRequests++;
        const resolvedVid = await this.deps.bmtcLookupVidByPlate(c.plate).catch(() => null);
        if (resolvedVid && resolvedVid > 0) {
          bmtcVid = resolvedVid;
        } else {
          this.missingBmtcPlateUntil.set(c.plate, Date.now() + 30 * 60_000);
          if (this.missingBmtcPlateUntil.size > 3000) {
            this.missingBmtcPlateUntil.delete(this.missingBmtcPlateUntil.keys().next().value!);
          }
        }
      }
    }
    if (!gotNewerFix && !this.killed && this.deps.bmtcIsEnabled() && bmtcVid > 0 && Date.now() >= this.bmtcBackoffUntil) {
      await this.combinedBucket.acquire();
      if (this.killed) return false;
      const reqNow = Date.now();
      this.recordReq(reqNow);
      this.bmtcRequests++;
      try {
        const rec = await this.deps.bmtcPollVehicle(bmtcVid);
        busState.recordSourceRoutePoll('bmtc', 'bmtc_vehicle', c.routeParentId, rec ? 1 : 0, undefined, c.vehicleId);
        this.bmtcErrStreak = 0;
        const curSlot = busState.idToSlot.get(c.vehicleId) ?? slot0;
        if (busState.fixTs[curSlot] > fixBefore) {
          this.bmtcHits++;
          gotNewerFix = true;
        }
      } catch {
        this.bmtcErrStreak++;
        this.bmtcBackoffUntil = reqNow + Math.min(120_000, 10_000 * (2 ** Math.min(4, this.bmtcErrStreak - 1)));
      }
    }

    const doneAt = Date.now();
    const curSlot = busState.idToSlot.get(c.vehicleId) ?? slot0;
    if (gotNewerFix) {
      st.lastSuccessFixTs = busState.fixTs[curSlot];
      st.consecutiveMisses = 0;
      st.nextDueAt = doneAt + baseCooldown;
    } else {
      st.consecutiveMisses = Math.min(6, st.consecutiveMisses + 1);
      // Exponential backoff when neither source has newer data for this stale vehicle
      const backoffMult = c.isFollowed
        ? (st.consecutiveMisses >= 3 ? 2 : 1)
        : (2 ** Math.min(3, st.consecutiveMisses - 1));
      st.nextDueAt = doneAt + Math.min(90_000, baseCooldown * backoffMult);
    }

    return gotNewerFix;
  }

  async runCycleOnce(maxBatch = 6): Promise<number> {
    if (this.killed) return 0;
    const now = Date.now();
    this.lastCycleAt = now;
    const candidates = this.collectEligibleCandidates(now);
    if (candidates.length === 0) return 0;

    const queue = candidates.slice(0, maxBatch);
    let idx = 0;
    let executed = 0;
    const concurrency = Math.min(2, queue.length);
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (idx < queue.length && !this.killed && this.running) {
          const item = queue[idx++];
          executed++;
          await this.refreshOne(item);
        }
      })
    );
    return executed;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        if (!this.killed) {
          await this.runCycleOnce(6);
        }
      } catch {} finally {
        if (this.running) {
          this.timer = setTimeout(loop, 250);
        }
      }
    };
    this.timer = setTimeout(loop, 1200);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  getDiagnostics(now = Date.now()) {
    this.pruneExpiredViewports(now);
    const cut10 = now - 10_000;
    const cut60 = now - 60_000;
    let c10 = 0;
    let c60 = 0;
    for (const t of this.reqTimestamps) {
      if (t >= cut10) c10++;
      if (t >= cut60) c60++;
    }
    return {
      enabled: CONFIG.VIEWPORT_REFRESH_ENABLED,
      killed: this.killed,
      maxRpsCap: Math.min(5, CONFIG.VIEWPORT_REFRESH_MAX_RPS),
      staleThresholdSec: CONFIG.VIEWPORT_REFRESH_STALE_SEC,
      normalCooldownMs: CONFIG.VIEWPORT_REFRESH_COOLDOWN_MS,
      followedCooldownMs: CONFIG.VIEWPORT_REFRESH_FOLLOWED_MS,
      activeViewports: this.viewports.size,
      followedBusIds: Array.from(this.getActiveFollowedIds(now)),
      trackedInViewCount: this.busStates.size,
      lastEligibleCount: this.lastEligibleCount,
      stoppedByViewportLeaveCount: this.stoppedByViewportLeaveCount,
      totalRequests: this.totalRequests,
      chaloRequests: this.chaloRequests,
      chaloHits: this.chaloHits,
      bmtcRequests: this.bmtcRequests,
      bmtcHits: this.bmtcHits,
      recentReqPerSec10s: Number((c10 / 10).toFixed(2)),
      recentReqPerSec60s: Number((c60 / 60).toFixed(2)),
      chaloBackoffActive: this.chaloBackoffUntil > now,
      bmtcBackoffActive: this.bmtcBackoffUntil > now,
      lastCycleAt: this.lastCycleAt || null,
    };
  }
}
