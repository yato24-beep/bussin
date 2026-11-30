import fs from 'fs';
import { CONFIG } from './config.js';
import { busState } from './busState.js';
import { geometryStore } from './geometryStore.js';
import { BmtcAdapter } from './sources/bmtcAdapter.js';
import { ChaloAdapter } from './sources/chaloAdapter.js';
import { getIstHour } from './sources/tokenBucket.js';

interface HeapItem {
  routeId: number;
  dueAt: number;
  tier: 'viewer' | 'live' | 'scheduled' | 'dead';
}

export class MinHeapScheduler {
  private heap: HeapItem[] = [];
  private indexByRoute = new Map<number, number>();
  private inFlight = new Set<number>();

  private routeLastPolled = new Map<number, number>();
  private routeLastHit = new Map<number, number>();
  private routeRecentHits = new Map<number, boolean[]>(); // last 10 poll outcomes
  private discoveryQueue: number[] = [];
  private warmupRouteIds: number[] = [];
  private routeFixIntervalSec = new Map<number, number>();
  private routeHourlyStats = new Map<number, Record<number, { h: number; p: number }>>();
  private viewerBboxes = new Map<string, { minLng: number; minLat: number; maxLng: number; maxLat: number; expiresAt: number }>();
  private viewerRoutes = new Set<number>();
  private minuteBuckets = new Map<number, { ts: number; requests: number; errors: number }>();
  private bootTs = Date.now();
  public admitted = {
    viewerRoutes: 0,
    activeRoutes: 0,
    idleRoutes: 0,
    baseIntervalsSec: { viewer: 25, active: 75, idle: 750 },
    rawRequiredRps: 0,
    capRps: 15,
    admittedIntervalsSec: { viewer: 25, active: 75, idle: 750 },
    budgetsRps: { viewer: 0, active: 0, idle: 0 }
  };

  public readonly bmtcAdapter: BmtcAdapter;
  public readonly chaloAdapter: ChaloAdapter;
  private routeMeta = new Map<number, { routeNo: string }>();
  private gtfsDepartures: Record<string, string[]> = {};

  // Concurrency & rate metrics
  public activeConcurrency: number;
  public readonly maxConcurrency: number;
  public readonly minConcurrency: number;
  public circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  public totalPolls = 0;
  public emptyResponses = 0;
  public errorCount = 0;
  public shedViewerTier = false;

  private latencyWindow: number[] = [];
  private pollTimestamps: number[] = [];
  private attemptWindow: { ts: number; isErr: boolean }[] = [];
  private outcomeWindow: { ts: number; isEmpty: boolean }[] = [];
  private liveRoutePollIntervals: number[] = [];
  private lastWarnAt = 0;
  private running = false;

  constructor(bmtcAdapter: BmtcAdapter, chaloAdapter: ChaloAdapter) {
    this.bmtcAdapter = bmtcAdapter;
    this.chaloAdapter = chaloAdapter;
    this.maxConcurrency = Math.max(2, CONFIG.POLLER_CONCURRENCY);
    this.minConcurrency = Math.min(4, this.maxConcurrency);
    this.activeConcurrency = this.maxConcurrency;
    this.bmtcAdapter.setPauseCheck(() => this.circuitState === 'OPEN');
  }

  loadCatalog(): void {
    try {
      if (fs.existsSync(CONFIG.ROUTES_CACHE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CONFIG.ROUTES_CACHE_FILE, 'utf8'));
        const list = Array.isArray(raw?.routes) ? raw.routes : (Array.isArray(raw) ? raw : []);
        for (const r of list) {
          const id = Number(r.routeParentId || r.id || 0);
          if (id) this.routeMeta.set(id, { routeNo: String(r.routeNo || '') });
        }
      }
      if (fs.existsSync(CONFIG.ROUTE_HOURLY_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CONFIG.ROUTE_HOURLY_FILE, 'utf8'));
        for (const [k, v] of Object.entries<any>(raw || {})) {
          this.routeHourlyStats.set(Number(k), v);
        }
      }
      const gtfsFile = `${CONFIG.DATA_DIR}/gtfs_lookup.json`;
      if (fs.existsSync(gtfsFile)) {
        const g = JSON.parse(fs.readFileSync(gtfsFile, 'utf8'));
        this.gtfsDepartures = g.departures || {};
      }
    } catch {}

    const now = Date.now();
    // Restore cached last-active times
    try {
      const lastActiveFile = `${CONFIG.DATA_DIR}/route_last_active.json`;
      if (fs.existsSync(lastActiveFile)) {
        const raw = JSON.parse(fs.readFileSync(lastActiveFile, 'utf8'));
        for (const [k, v] of Object.entries<any>(raw || {})) {
          const ts = Number(v);
          if (ts > 0) this.routeLastHit.set(Number(k), ts);
        }
      }
    } catch {}

    // Build startup order: routes hit within last 3h (newest first), then active_routes.json, then remaining
    let activeIds: number[] = [];
    try {
      if (fs.existsSync(CONFIG.ACTIVE_ROUTES_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CONFIG.ACTIVE_ROUTES_FILE, 'utf8'));
        if (Array.isArray(raw)) activeIds = raw.map(Number).filter(Boolean);
      }
    } catch {}

    const recentCutMs = now - 3 * 3600 * 1000;
    const recentHits = Array.from(this.routeLastHit.entries())
      .filter(([, ts]) => ts >= recentCutMs)
      .sort((a, b) => b[1] - a[1])
      .map(([rid]) => rid);

    const prioritySet = new Set<number>();
    const priorityList: number[] = [];
    for (const rid of recentHits) {
      if (!prioritySet.has(rid)) { prioritySet.add(rid); priorityList.push(rid); }
    }
    for (const rid of activeIds) {
      if (!prioritySet.has(rid)) { prioritySet.add(rid); priorityList.push(rid); }
    }

    this.warmupRouteIds = priorityList;
    this.discoveryQueue = [];
    for (let i = 0; i < priorityList.length; i++) {
      const rid = priorityList[i];
      if (!this.routeMeta.has(rid)) this.routeMeta.set(rid, { routeNo: String(rid) });
      this.upsert(rid, now + i * 25, 'live');
      this.discoveryQueue.push(rid);
    }
    const idleRoutes: number[] = [];
    for (const rid of this.routeMeta.keys()) {
      if (!prioritySet.has(rid)) {
        idleRoutes.push(rid);
        this.discoveryQueue.push(rid);
      }
    }
    const spreadStepMs = idleRoutes.length > 0 ? Math.floor(450000 / idleRoutes.length) : 100;
    for (let idx = 0; idx < idleRoutes.length; idx++) {
      this.upsert(idleRoutes[idx], now + 300000 + idx * spreadStepMs, 'scheduled');
    }
    console.log(`[Scheduler] Min-heap seeded with ${this.heap.length} routes (${recentHits.length} recent<=3h, ${priorityList.length} priority/warmup, ${this.discoveryQueue.length} queued)`);
  }

  saveLastActive(): void {
    try {
      const obj: Record<string, number> = {};
      for (const [rid, ts] of this.routeLastHit.entries()) {
        if (ts > 0) obj[String(rid)] = ts;
      }
      fs.writeFileSync(`${CONFIG.DATA_DIR}/route_last_active.json`, JSON.stringify(obj));
    } catch {}
  }

  private swap(i: number, j: number): void {
    const a = this.heap[i], b = this.heap[j];
    this.heap[i] = b;
    this.heap[j] = a;
    this.indexByRoute.set(b.routeId, i);
    this.indexByRoute.set(a.routeId, j);
  }

  private bubbleUp(i: number): void {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.heap[p].dueAt <= this.heap[i].dueAt) break;
      this.swap(i, p);
      i = p;
    }
  }

  private sinkDown(i: number): void {
    const n = this.heap.length;
    while (true) {
      let min = i;
      const l = i * 2 + 1, r = l + 1;
      if (l < n && this.heap[l].dueAt < this.heap[min].dueAt) min = l;
      if (r < n && this.heap[r].dueAt < this.heap[min].dueAt) min = r;
      if (min === i) break;
      this.swap(i, min);
      i = min;
    }
  }

  upsert(routeId: number, dueAt: number, tier: HeapItem['tier']): void {
    const idx = this.indexByRoute.get(routeId);
    if (idx !== undefined) {
      const prev = this.heap[idx].dueAt;
      this.heap[idx].dueAt = dueAt;
      this.heap[idx].tier = tier;
      if (dueAt < prev) this.bubbleUp(idx);
      else this.sinkDown(idx);
      return;
    }
    const i = this.heap.length;
    this.heap.push({ routeId, dueAt, tier });
    this.indexByRoute.set(routeId, i);
    this.bubbleUp(i);
  }

  private popReady(now: number): HeapItem | null {
    if (this.heap.length === 0) return null;
    // Startup discovery sweep: poll every neverPolled route ahead of regular schedule
    while (this.discoveryQueue.length > 0) {
      const rid = this.discoveryQueue[0];
      if (this.routeLastPolled.has(rid)) {
        this.discoveryQueue.shift();
        continue;
      }
      if (this.inFlight.has(rid)) break;
      this.discoveryQueue.shift();
      const idx = this.indexByRoute.get(rid);
      if (idx !== undefined) return this.heap[idx];
      return { routeId: rid, dueAt: now, tier: 'scheduled' };
    }
    // Pure Earliest-Deadline-First across ALL routes (viewer, active, idle)
    for (let k = 0; k < Math.min(32, this.heap.length); k++) {
      const item = this.heap[k];
      if (!this.inFlight.has(item.routeId) && item.dueAt <= now) {
        return item;
      }
    }
    // Fallback to earliest non-in-flight if slightly ahead
    for (let k = 0; k < Math.min(32, this.heap.length); k++) {
      if (!this.inFlight.has(this.heap[k].routeId)) return this.heap[k];
    }
    return null;
  }

  warmup(): { warming: boolean; scanned: number; total: number } {
    if (this.warmupRouteIds.length > 0) {
      const total = this.warmupRouteIds.length;
      let scanned = 0;
      for (let i = 0; i < total; i++) {
        if (this.routeLastPolled.has(this.warmupRouteIds[i])) scanned++;
      }
      return {
        warming: scanned < total,
        scanned,
        total
      };
    }
    const total = this.heap.length;
    const scanned = this.routeLastPolled.size;
    return {
      warming: this.discoveryQueue.length > 0 && scanned < total,
      scanned,
      total
    };
  }

  recordViewerBbox(minLng: number, minLat: number, maxLng: number, maxLat: number): void {
    const now = Date.now();
    const key = `${minLng.toFixed(2)},${minLat.toFixed(2)},${maxLng.toFixed(2)},${maxLat.toFixed(2)}`;
    this.viewerBboxes.set(key, { minLng, minLat, maxLng, maxLat, expiresAt: now + 45000 });
    this.viewerRoutes.clear();
    const pad = 0.025; // ~2.7km margin so approaching buses are boosted before entering view
    const maxAgeMs = (CONFIG.LIVE_MAX_AGE_SEC + 60) * 1000;
    const bestDistByRoute = new Map<number, number>();
    for (const [k, b] of this.viewerBboxes.entries()) {
      if (b.expiresAt < now) { this.viewerBboxes.delete(k); continue; }
      const cLat = (b.minLat + b.maxLat) * 0.5;
      const cLng = (b.minLng + b.maxLng) * 0.5;
      const slots = busState.queryBboxSlots(b.minLng - pad, b.minLat - pad, b.maxLng + pad, b.maxLat + pad);
      for (const s of slots) {
        if (busState.isCached[s] === 1) continue;
        if ((now - busState.fixTs[s]) > maxAgeMs) continue;
        const lat = busState.lat[s];
        const lng = busState.lng[s];
        if (lng < b.minLng - pad || lng > b.maxLng + pad || lat < b.minLat - pad || lat > b.maxLat + pad) continue;
        const rid = busState.routeParentId[s];
        if (!rid) continue;
        const d2 = (lat - cLat) * (lat - cLat) + (lng - cLng) * (lng - cLng);
        const prev = bestDistByRoute.get(rid);
        if (prev === undefined || d2 < prev) bestDistByRoute.set(rid, d2);
      }
    }
    const capped = Array.from(bestDistByRoute.entries())
      .sort((a, b) => a[1] - b[1])
      .slice(0, 150);
    for (const [rid] of capped) {
      this.viewerRoutes.add(rid);
    }
    if (!this.shedViewerTier) {
      for (const rid of this.viewerRoutes) {
        const idx = this.indexByRoute.get(rid);
        if (idx === undefined || this.heap[idx].tier !== 'viewer' || this.heap[idx].dueAt > now + 2000) {
          // Priority-boost viewer routes ahead of overdue background routes so they poll within 1-3s
          this.upsert(rid, now - 600000, 'viewer');
        }
      }
    }
  }

  private isRouteActive(routeId: number, now: number): boolean {
    const lastHit = this.routeLastHit.get(routeId) || 0;
    if (lastHit >= now - 1800000) return true;
    const recent = this.routeRecentHits.get(routeId);
    if (recent && recent.some(Boolean)) return true;
    return false;
  }

  private getEffectiveTier(routeId: number, now: number): 'viewer' | 'active' | 'idle' {
    const active = this.isRouteActive(routeId, now);
    if (!this.shedViewerTier && this.viewerRoutes.has(routeId) && active) return 'viewer';
    if (active) return 'active';
    return 'idle';
  }

  recomputeAdmissionControl(): void {
    const now = Date.now();
    let nViewer = 0;
    let nActive = 0;
    let nIdle = 0;
    for (const item of this.heap) {
      const t = this.getEffectiveTier(item.routeId, now);
      if (t === 'viewer') nViewer++;
      else if (t === 'active') nActive++;
      else nIdle++;
    }

    const baseV = 25, baseA = 75, baseI = 750;
    const reqV = nViewer / baseV;
    const reqA = nActive / baseA;
    const reqI = nIdle / baseI;
    const rawTotalRps = Number((reqV + reqA + reqI).toFixed(2));
    const cap = Math.max(3, this.getEffectiveCap() || CONFIG.POLLER_MAX_REQ_PER_SEC);

    let viewerIv = baseV;
    let activeIv = baseA;
    let idleIv = baseI;
    let viewerBudget = reqV;
    let activeBudget = reqA;
    let idleBudget = reqI;

    if (rawTotalRps > cap) {
      // Reserve >= 2 req/s for idle probes
      idleBudget = Math.max(2.0, Math.min(cap * 0.25, reqI || 2.0));
      const nonIdleCap = Math.max(1.0, cap - idleBudget);
      // Reserve >= 20% of total cap for active routes outside viewport
      const minActiveBudget = Math.min(nonIdleCap, cap * 0.20);
      const wV = nViewer > 0 ? (nViewer / baseV) * 2.0 : 0;
      const wA = nActive > 0 ? (nActive / baseA) * 1.0 : 0;
      const shareA = (wV + wA) > 0 ? (wA / (wV + wA)) : 1.0;
      activeBudget = Math.max(minActiveBudget, nonIdleCap * shareA);
      viewerBudget = Math.max(0, nonIdleCap - activeBudget);

      viewerIv = nViewer > 0 ? Math.max(baseV, Math.ceil(nViewer / Math.max(0.1, viewerBudget))) : baseV;
      activeIv = nActive > 0 ? Math.max(baseA, Math.ceil(nActive / Math.max(0.1, activeBudget))) : baseA;
      idleIv = nIdle > 0 ? Math.max(baseI, Math.ceil(nIdle / idleBudget)) : baseI;
    }

    this.admitted = {
      viewerRoutes: nViewer,
      activeRoutes: nActive,
      idleRoutes: nIdle,
      baseIntervalsSec: { viewer: baseV, active: baseA, idle: baseI },
      rawRequiredRps: rawTotalRps,
      capRps: cap,
      admittedIntervalsSec: { viewer: viewerIv, active: activeIv, idle: idleIv },
      budgetsRps: {
        viewer: Number(viewerBudget.toFixed(2)),
        active: Number(activeBudget.toFixed(2)),
        idle: Number(idleBudget.toFixed(2))
      }
    };
  }

  private computeNextIntervalMs(routeId: number, hadBuses: boolean): { ms: number; tier: HeapItem['tier'] } {
    const now = Date.now();
    const t = (!this.shedViewerTier && this.viewerRoutes.has(routeId) && (hadBuses || this.isRouteActive(routeId, now)))
      ? 'viewer'
      : ((hadBuses || this.isRouteActive(routeId, now)) ? 'active' : 'idle');
    if (t === 'viewer') {
      return { ms: this.admitted.admittedIntervalsSec.viewer * 1000, tier: 'viewer' };
    }
    if (t === 'active') {
      return { ms: this.admitted.admittedIntervalsSec.active * 1000, tier: 'live' };
    }
    return { ms: this.admitted.admittedIntervalsSec.idle * 1000, tier: 'scheduled' };
  }

  ensureRouteInLiveTier(routeId: number, routeNo = ''): void {
    if (!routeId) return;
    if (!this.routeMeta.has(routeId)) {
      this.routeMeta.set(routeId, { routeNo: routeNo || String(routeId) });
    }
    if (!this.indexByRoute.has(routeId)) {
      this.upsert(routeId, Date.now() + 5000, 'live');
    }
  }

  getRouteSchedulerInfo(routeId: number) {
    const idx = this.indexByRoute.get(routeId);
    const item = idx !== undefined ? this.heap[idx] : null;
    const lastPolledAt = this.routeLastPolled.get(routeId) || 0;
    const lastHitAt = this.routeLastHit.get(routeId) || 0;
    return {
      tier: item?.tier || 'unscheduled',
      intervalSec: item ? Math.max(0, Math.round((item.dueAt - (lastPolledAt || Date.now())) / 1000)) : null,
      lastPolledAgeSec: lastPolledAt ? Math.max(0, Math.round((Date.now() - lastPolledAt) / 1000)) : null,
      neverReturnedBus: !lastHitAt
    };
  }

  private adjustConcurrency(): void {
    const now = Date.now();
    const cut = now - 60000;
    while (this.attemptWindow.length > 0 && this.attemptWindow[0].ts < cut) this.attemptWindow.shift();
    while (this.outcomeWindow.length > 0 && this.outcomeWindow[0].ts < cut) this.outcomeWindow.shift();

    const total = this.attemptWindow.length;
    const errs = this.attemptWindow.filter(x => x.isErr).length;
    const errRate = total >= 10 ? errs / total : 0;
    const p50 = this.getLatencyP50();
    const capRate = this.getEffectiveCap();
    const littleTarget = p50 > 0
      ? Math.max(this.minConcurrency, Math.min(this.maxConcurrency, Math.ceil(capRate * (p50 / 1000) * 1.3)))
      : this.activeConcurrency;

    if (errRate >= 0.05) {
      this.activeConcurrency = Math.max(this.minConcurrency, this.activeConcurrency - 2);
      if (errRate >= 0.35 && total >= 20) {
        this.circuitState = 'OPEN';
        setTimeout(() => { this.circuitState = 'HALF_OPEN'; }, 15000);
      }
    } else if (errRate < 0.02) {
      if (this.circuitState === 'HALF_OPEN') this.circuitState = 'CLOSED';
      if (this.activeConcurrency < littleTarget) {
        this.activeConcurrency = Math.min(this.maxConcurrency, this.activeConcurrency + 1);
      } else if (this.activeConcurrency > littleTarget) {
        this.activeConcurrency = Math.max(littleTarget, this.activeConcurrency - 1);
      }
    }

    // Warn when budget cannot meet live tier targets
    if (now - this.lastWarnAt > 60000 && this.liveRoutePollIntervals.length >= 20) {
      const sorted = [...this.liveRoutePollIntervals].sort((a, b) => a - b);
      const p95 = sorted[Math.floor(sorted.length * 0.95)];
      if (p95 > 90) {
        this.lastWarnAt = now;
        console.warn(`[Scheduler] Budget warning: live-route poll interval p95=${p95}s > 90s target at ${capRate} req/s`);
      }
    }
  }

  getEffectiveCap(): number {
    if (this.bmtcAdapter.killed) return 0;
    const h = getIstHour();
    const overnight = h >= 23 || h < 5;
    const cap = this.bmtcAdapter.dynamicCap;
    return overnight ? Math.min(CONFIG.OVERNIGHT_MAX_REQ_PER_SEC, cap) : cap;
  }

  getLatencyP50(): number {
    if (this.latencyWindow.length === 0) return 0;
    const s = [...this.latencyWindow].sort((a, b) => a - b);
    return Math.round(s[Math.floor(s.length * 0.5)]);
  }

  getLatencyP95(): number {
    if (this.latencyWindow.length === 0) return 0;
    const s = [...this.latencyWindow].sort((a, b) => a - b);
    return Math.round(s[Math.floor(s.length * 0.95)]);
  }

  getLivePollIntervalStats(): { p50: number; p95: number } {
    if (this.liveRoutePollIntervals.length === 0) return { p50: 0, p95: 0 };
    const s = [...this.liveRoutePollIntervals].sort((a, b) => a - b);
    return {
      p50: s[Math.floor(s.length * 0.5)],
      p95: s[Math.floor(s.length * 0.95)]
    };
  }

  private recordMinuteRequest(now: number, isErr: boolean): void {
    const minKey = Math.floor(now / 60000);
    let b = this.minuteBuckets.get(minKey);
    if (!b) {
      b = { ts: minKey * 60000, requests: 0, errors: 0 };
      this.minuteBuckets.set(minKey, b);
      // Retain 65 min
      const cutKey = minKey - 65;
      for (const k of this.minuteBuckets.keys()) {
        if (k < cutKey) this.minuteBuckets.delete(k);
      }
    }
    b.requests++;
    if (isErr) b.errors++;
  }

  getRequestsPerMinuteHistory(): { minute: string; requests: number; errors: number }[] {
    return Array.from(this.minuteBuckets.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({
        minute: new Date(v.ts).toISOString().slice(0, 16) + 'Z',
        requests: v.requests,
        errors: v.errors
      }));
  }

  private tierAgeStats(ages: number[], targetIvSec: number) {
    if (ages.length === 0) return { count: 0, targetSec: targetIvSec, p50: 0, p95: 0, max: 0, overdue2x: 0 };
    ages.sort((a, b) => a - b);
    const thresh = targetIvSec * 2;
    let overdue2x = 0;
    for (let i = 0; i < ages.length; i++) if (ages[i] > thresh) overdue2x++;
    return {
      count: ages.length,
      targetSec: targetIvSec,
      p50: Math.round(ages[Math.floor(ages.length * 0.5)]),
      p95: Math.round(ages[Math.floor(ages.length * 0.95)]),
      max: Math.round(ages[ages.length - 1]),
      overdue2x
    };
  }

  getRouteLastPolledMs(routeId: number): number {
    return this.routeLastPolled.get(routeId) || 0;
  }

  getCoverageStats() {
    const now = Date.now();
    let neverPolled = 0;
    let polledLast60s = 0;
    let polledLast5m = 0;
    let polledLast15m = 0;
    let activeRoutes = 0;
    let idleRoutes = 0;
    let slowerThanTier = 0;
    const agesByTier: Record<'viewer' | 'active' | 'idle', number[]> = { viewer: [], active: [], idle: [] };

    for (const item of this.heap) {
      const last = this.routeLastPolled.get(item.routeId) || 0;
      const ageSec = last ? (now - last) / 1000 : (now - this.bootTs) / 1000;
      const t = this.getEffectiveTier(item.routeId, now);
      agesByTier[t].push(ageSec);

      if (!last) {
        neverPolled++;
      } else {
        const ageMs = now - last;
        if (ageMs <= 60000) polledLast60s++;
        if (ageMs <= 300000) polledLast5m++;
        if (ageMs <= 900000) polledLast15m++;
        if (now > item.dueAt + 30000) slowerThanTier++;
      }
      if (this.isRouteActive(item.routeId, now)) activeRoutes++;
      else idleRoutes++;
    }
    return {
      routesTotal: this.heap.length,
      routesNeverPolled: neverPolled,
      polledLast60s,
      polledLast5m,
      polledLast15m,
      activeRoutes,
      idleRoutes,
      routesPolledSlowerThanTier: slowerThanTier,
      dynamicMaxRps: this.bmtcAdapter.dynamicCap,
      targetMaxRps: this.bmtcAdapter.targetMaxCap,
      configuredMaxRps: CONFIG.POLLER_MAX_REQ_PER_SEC,
      killed: this.bmtcAdapter.killed,
      non200Count: this.bmtcAdapter.non200Count,
      count429: this.bmtcAdapter.count429,
      count403: this.bmtcAdapter.count403,
      count5xx: this.bmtcAdapter.count5xx,
      backoffEvents: this.bmtcAdapter.backoffEvents,
      admissionControl: this.admitted,
      tierAgeStats: {
        viewer: this.tierAgeStats(agesByTier.viewer, this.admitted.admittedIntervalsSec.viewer),
        active: this.tierAgeStats(agesByTier.active, this.admitted.admittedIntervalsSec.active),
        idle: this.tierAgeStats(agesByTier.idle, this.admitted.admittedIntervalsSec.idle)
      },
      requestsPerMinute: this.getRequestsPerMinuteHistory()
    };
  }

  getReqPerSec(): number {
    const cut = Date.now() - 10000;
    while (this.pollTimestamps.length > 0 && this.pollTimestamps[0] < cut) this.pollTimestamps.shift();
    return Number((this.pollTimestamps.length / 10).toFixed(2));
  }

  getEmptyShare1m(): number {
    const cut = Date.now() - 60000;
    const recent = this.outcomeWindow.filter(o => o.ts >= cut);
    if (!recent.length) return 0;
    return Number((recent.filter(o => o.isEmpty).length / recent.length).toFixed(3));
  }

  async pollRouteNow(routeId: number): Promise<void> {
    if (this.inFlight.has(routeId)) return;
    this.inFlight.add(routeId);
    this.totalPolls++;
    const t0 = performance.now();
    try {
      const res = await this.bmtcAdapter.fetchRoute(routeId, 1);
      const dtMs = performance.now() - t0;
      const now = Date.now();
      this.latencyWindow.push(dtMs);
      if (this.latencyWindow.length > 120) this.latencyWindow.shift();
      this.pollTimestamps.push(now);
      this.attemptWindow.push({ ts: now, isErr: false });
      this.recordMinuteRequest(now, false);
      this.bmtcAdapter && busState.arbiter.recordSuccess('bmtc');

      if (res.upRouteId || res.downRouteId) {
        geometryStore.registerParentDirection(routeId, res.upRouteId || 0, res.downRouteId || 0);
      }

      const routeNo = this.routeMeta.get(routeId)?.routeNo || '';
      const returnedIds = new Set<number>();
      for (const v of res.vehicles) {
        returnedIds.add(v.vehicleId);
        busState.ingest(v, routeNo);
      }
      busState.markRoutePolled(routeId, returnedIds);

      const hadBuses = res.vehicles.length > 0;
      let hist = this.routeRecentHits.get(routeId);
      if (!hist) { hist = []; this.routeRecentHits.set(routeId, hist); }
      hist.push(hadBuses);
      if (hist.length > 10) hist.shift();

      this.outcomeWindow.push({ ts: now, isEmpty: !hadBuses });
      if (!hadBuses) this.emptyResponses++;

      const prev = this.routeLastPolled.get(routeId);
      this.routeLastPolled.set(routeId, now);
      if (prev && hadBuses) {
        const iv = Math.round((now - prev) / 1000);
        if (iv >= 1 && iv <= 600) {
          this.liveRoutePollIntervals.push(iv);
          if (this.liveRoutePollIntervals.length > 1000) this.liveRoutePollIntervals.shift();
        }
      }
      if (hadBuses) this.routeLastHit.set(routeId, now);

      const next = this.computeNextIntervalMs(routeId, hadBuses);
      this.upsert(routeId, now + next.ms, next.tier);
    } catch {
      const now = Date.now();
      this.errorCount++;
      this.attemptWindow.push({ ts: now, isErr: true });
      this.recordMinuteRequest(now, true);
      busState.arbiter.recordError('bmtc');
      this.upsert(routeId, now + 60000, 'scheduled');
    } finally {
      this.inFlight.delete(routeId);
    }
  }

  private async workerLoop(workerId: number): Promise<void> {
    while (this.running) {
      if (this.bmtcAdapter.killed || workerId >= this.activeConcurrency || this.circuitState === 'OPEN') {
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      const now = Date.now();
      const item = this.popReady(now);
      if (!item) {
        await new Promise(r => setTimeout(r, 200));
        continue;
      }
      await this.pollRouteNow(item.routeId);
      await new Promise(r => setTimeout(r, 20));
    }
  }

  start(): void {
    this.running = true;
    this.bootTs = Date.now();
    this.loadCatalog();
    this.recomputeAdmissionControl();
    for (let i = 0; i < this.maxConcurrency; i++) {
      setTimeout(() => this.workerLoop(i), i * 150);
    }
    setInterval(() => this.adjustConcurrency(), 10000);
    setInterval(() => this.recomputeAdmissionControl(), 60000);
    setInterval(() => this.saveLastActive(), 60000);
    // Chalo bulk loop if configured
    if (this.chaloAdapter.isConfigured()) {
      const runChalo = async () => {
        if (!this.running) return;
        try {
          const recs = await this.chaloAdapter.fetchBulk();
          busState.arbiter.recordSuccess('chalo');
          for (const r of recs) busState.ingest(r);
        } catch {
          busState.arbiter.recordError('chalo');
        } finally {
          if (this.running) setTimeout(runChalo, 4000);
        }
      };
      setTimeout(runChalo, 1000);
    }
  }

  stop(): void {
    this.running = false;
    this.saveLastActive();
  }
}
