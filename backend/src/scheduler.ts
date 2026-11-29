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
  private routeFixIntervalSec = new Map<number, number>();
  private routeHourlyStats = new Map<number, Record<number, { h: number; p: number }>>();
  private viewerBboxes = new Map<string, { minLng: number; minLat: number; maxLng: number; maxLat: number; expiresAt: number }>();
  private viewerRoutes = new Set<number>();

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
    // Seed min-heap with active_routes first, then remaining routes
    let activeIds: number[] = [];
    try {
      if (fs.existsSync(CONFIG.ACTIVE_ROUTES_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CONFIG.ACTIVE_ROUTES_FILE, 'utf8'));
        if (Array.isArray(raw)) activeIds = raw.map(Number).filter(Boolean);
      }
    } catch {}

    const activeSet = new Set(activeIds);
    for (let i = 0; i < activeIds.length; i++) {
      this.upsert(activeIds[i], now + i * 25, 'live');
    }
    let idx = 0;
    for (const rid of this.routeMeta.keys()) {
      if (!activeSet.has(rid)) {
        this.upsert(rid, now + 5000 + (idx++ * 40), 'scheduled');
      }
    }
    console.log(`[Scheduler] Min-heap seeded with ${this.heap.length} routes (${activeIds.length} active)`);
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
    // Always prioritize ready viewer-tier routes ahead of background overdue routes
    if (!this.shedViewerTier && this.viewerRoutes.size > 0) {
      let bestViewer: HeapItem | null = null;
      for (const rid of this.viewerRoutes) {
        if (this.inFlight.has(rid)) continue;
        const idx = this.indexByRoute.get(rid);
        if (idx === undefined) continue;
        const it = this.heap[idx];
        if (it.dueAt <= now && (!bestViewer || it.dueAt < bestViewer.dueAt)) {
          bestViewer = it;
        }
      }
      if (bestViewer) return bestViewer;
    }
    // Skip in-flight top items by peeking up to 16
    for (let k = 0; k < Math.min(16, this.heap.length); k++) {
      const item = this.heap[k];
      if (!this.inFlight.has(item.routeId) && item.dueAt <= now) {
        return item;
      }
    }
    // Fallback to earliest non-in-flight even if slightly ahead
    for (let k = 0; k < Math.min(32, this.heap.length); k++) {
      if (!this.inFlight.has(this.heap[k].routeId)) return this.heap[k];
    }
    return null;
  }

  recordViewerBbox(minLng: number, minLat: number, maxLng: number, maxLat: number): void {
    const now = Date.now();
    const key = `${minLng.toFixed(2)},${minLat.toFixed(2)},${maxLng.toFixed(2)},${maxLat.toFixed(2)}`;
    this.viewerBboxes.set(key, { minLng, minLat, maxLng, maxLat, expiresAt: now + 45000 });
    this.viewerRoutes.clear();
    const pad = 0.025; // ~2.7km margin so approaching buses are boosted before entering view
    for (const [k, b] of this.viewerBboxes.entries()) {
      if (b.expiresAt < now) { this.viewerBboxes.delete(k); continue; }
      const slots = busState.queryBboxSlots(b.minLng - pad, b.minLat - pad, b.maxLng + pad, b.maxLat + pad);
      for (const s of slots) {
        const rid = busState.routeParentId[s];
        if (rid) this.viewerRoutes.add(rid);
      }
      const corridorRoutes = geometryStore.findRoutesInBbox(b.minLng - pad, b.minLat - pad, b.maxLng + pad, b.maxLat + pad, 60);
      for (const rid of corridorRoutes) {
        this.viewerRoutes.add(rid);
      }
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

  private computeNextIntervalMs(routeId: number, hadBuses: boolean): { ms: number; tier: HeapItem['tier'] } {
    const now = Date.now();
    const hour = getIstHour(now);
    const rNo = (this.routeMeta.get(routeId)?.routeNo || '').toUpperCase();
    const isPriorityOutskirts = /\b(EXP|VV-EXP|NICE|KIA|TMK|CPT|KNP|DBP|HSK|ANK|DLP)\b|^O\s|^500|^G-/i.test(rNo);

    if (!this.shedViewerTier && this.viewerRoutes.has(routeId)) {
      if (hadBuses || busState.hasFreshBusForRoute(routeId, 300)) {
        // Poll viewport routes as fast as 5s (scaled to <= ~4-5 req/s so no route starves)
        const viewerMs = Math.max(5000, Math.min(25000, this.viewerRoutes.size * 200));
        return { ms: viewerMs, tier: 'viewer' };
      }
      // Empty route in viewport: check every 90s instead of wasting viewer slots
      return { ms: 90000, tier: 'live' };
    }
    if (hadBuses) {
      const obsIv = this.routeFixIntervalSec.get(routeId) || 32;
      const maxIv = isPriorityOutskirts ? 36 : 42;
      const clamped = Math.max(20, Math.min(maxIv, Math.round(obsIv * 0.85)));
      return { ms: clamped * 1000, tier: 'live' };
    }
    // Keep polling brisk while any bus on this route has a fix < 15 min old
    if (busState.hasFreshBusForRoute(routeId, 900)) {
      return { ms: isPriorityOutskirts ? 42000 : 50000, tier: 'live' };
    }
    // Routes that had a bus in the last 24h but currently have 0 buses poll at 2-3 min so live routes stay fast
    const hitLast24h = (this.routeLastHit.get(routeId) || 0) >= now - 86400000;
    const inServiceHours = hour >= 5 && hour <= 23;
    if (hitLast24h && inServiceHours) {
      return { ms: isPriorityOutskirts ? 120000 : 180000, tier: 'scheduled' };
    }
    const hs = this.routeHourlyStats.get(routeId)?.[hour];
    const deps = rNo ? (this.gtfsDepartures[rNo] || this.gtfsDepartures[rNo.split(' ')[0]] || []) : [];
    const hasScheduled = deps.length === 0 || deps.some(d => Math.abs(parseInt(d.split(':')[0], 10) - hour) <= 1);
    if (hasScheduled && (!hs || hs.p < 4 || hs.h > 0)) {
      return { ms: isPriorityOutskirts ? 60000 : 300000, tier: isPriorityOutskirts ? 'live' : 'scheduled' };
    }
    return { ms: 1200000, tier: 'dead' }; // 20 min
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
    const h = getIstHour();
    const overnight = h >= 23 || h < 5;
    return overnight ? Math.min(CONFIG.OVERNIGHT_MAX_REQ_PER_SEC, CONFIG.POLLER_MAX_REQ_PER_SEC) : CONFIG.POLLER_MAX_REQ_PER_SEC;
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

  getCoverageStats(): { routesTotal: number; routesNeverPolled: number; routesPolledSlowerThanTier: number } {
    const now = Date.now();
    let neverPolled = 0;
    let slowerThanTier = 0;
    for (const item of this.heap) {
      const last = this.routeLastPolled.get(item.routeId) || 0;
      if (!last) {
        neverPolled++;
      } else if (now > item.dueAt + 30000) {
        slowerThanTier++;
      }
    }
    return {
      routesTotal: this.heap.length,
      routesNeverPolled: neverPolled,
      routesPolledSlowerThanTier: slowerThanTier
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
      this.bmtcAdapter && busState.arbiter.recordSuccess('bmtc');

      if (res.upRouteId || res.downRouteId) {
        geometryStore.registerParentDirection(routeId, res.upRouteId || 0, res.downRouteId || 0);
      }

      const routeNo = this.routeMeta.get(routeId)?.routeNo || '';
      for (const v of res.vehicles) {
        busState.ingest(v, routeNo);
      }

      const hadBuses = res.vehicles.length > 0;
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
      busState.arbiter.recordError('bmtc');
      this.upsert(routeId, now + 60000, 'scheduled');
    } finally {
      this.inFlight.delete(routeId);
    }
  }

  private async workerLoop(workerId: number): Promise<void> {
    while (this.running) {
      if (workerId >= this.activeConcurrency || this.circuitState === 'OPEN') {
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      const now = Date.now();
      const item = this.popReady(now);
      if (!item) {
        await new Promise(r => setTimeout(r, 200));
        continue;
      }
      // Ensure every route in catalog is discovered at least once; thereafter cap empty discovery to 10%
      const neverPolled = !this.routeLastPolled.has(item.routeId);
      if ((item.tier === 'scheduled' || item.tier === 'dead') && (neverPolled ? (this.totalPolls % 3 !== 0) : (this.totalPolls % 10 !== 0)) && (now - item.dueAt < 600000)) {
        this.upsert(item.routeId, now + (neverPolled ? 15000 : (item.tier === 'dead' ? 900000 : 120000)), item.tier);
        continue;
      }
      await this.pollRouteNow(item.routeId);
      await new Promise(r => setTimeout(r, 20));
    }
  }

  start(): void {
    this.running = true;
    this.loadCatalog();
    for (let i = 0; i < this.maxConcurrency; i++) {
      setTimeout(() => this.workerLoop(i), i * 150);
    }
    setInterval(() => this.adjustConcurrency(), 10000);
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
  }
}
