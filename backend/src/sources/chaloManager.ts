import { CONFIG } from '../config.js';
import { busState } from '../busState.js';
import { ChaloClient } from './chaloClient.js';
import { ChaloCatalogue } from './chaloCatalogue.js';
import { ChaloSocketFeed } from './chaloSocket.js';
import { ChaloDiscoveryService } from './chaloDiscovery.js';
import type { NormalizedVehicleRecord } from './types.js';

export class ChaloManager {
  public readonly client: ChaloClient;
  public readonly catalogue: ChaloCatalogue;
  public readonly socketFeed: ChaloSocketFeed;
  public readonly discovery: ChaloDiscoveryService;

  private viewerBboxes = new Map<string, { minLng: number; minLat: number; maxLng: number; maxLat: number; expiresAt: number }>();
  private running = false;
  private killed = CONFIG.CHALO_KILL_SWITCH;
  private bootTs = Date.now();
  private catalogueTimer: ReturnType<typeof setInterval> | null = null;
  private nearbyTimer: ReturnType<typeof setTimeout> | null = null;
  private plateTimer: ReturnType<typeof setTimeout> | null = null;
  private initialWarmupDone = false;

  constructor() {
    this.client = new ChaloClient(CONFIG.CHALO_MAX_REQ_PER_SEC);
    this.catalogue = new ChaloCatalogue(this.client);
    this.discovery = new ChaloDiscoveryService(this.client, this.catalogue);

    this.socketFeed = new ChaloSocketFeed(
      this.client,
      this.catalogue,
      () => this.getSeedRouteNames(),
      (rec, routeName) => this.ingestRecord(rec, routeName)
    );
  }

  private getSeedRouteNames(): string[] {
    const names = new Set<string>();
    for (const slot of busState.idToSlot.values()) {
      const rNo = busState.routeNos[slot];
      if (rNo) names.add(rNo);
    }
    return Array.from(names);
  }

  private ingestRecord(rec: NormalizedVehicleRecord, routeName: string): void {
    if (this.killed) return;
    busState.ingest(rec, routeName);
    busState.arbiter.recordSuccess('chalo');
  }

  public ingestExternalRecord(rec: NormalizedVehicleRecord, routeName: string): void {
    this.ingestRecord(rec, routeName);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    this.catalogue.loadDiskCache();
    await this.catalogue.refreshRoutes().catch(() => {});
    this.catalogue.refreshStops().catch(() => {});
    this.socketFeed.syncCatalogue();

    this.catalogueTimer = setInterval(async () => {
      if (!this.running) return;
      await this.catalogue.refreshRoutes(true).catch(() => {});
      this.socketFeed.syncCatalogue();
    }, 6 * 3600_000);

    // Start Socket.IO CRTS live feed (primary)
    this.socketFeed.start().catch((err) => {
      console.warn('[chalo-manager] socket start error:', err?.message || err);
    });

    // Start geoquery nearby-bus discovery loop
    const runNearby = async () => {
      if (!this.running) return;
      try {
        if (!this.killed && CONFIG.CHALO_NEARBY_ENABLED) {
          const recs = await this.discovery.sweepNearbyGrid();
          for (const r of recs) {
            this.ingestRecord(r, r.routeNo || '');
          }
        }
      } catch (err: any) {
        this.discovery.lastError = err?.message || 'nearby sweep error';
      } finally {
        if (this.running) {
          this.nearbyTimer = setTimeout(runNearby, Math.max(15, CONFIG.CHALO_SWEEP_INTERVAL_SEC) * 1000);
        }
      }
    };
    this.nearbyTimer = setTimeout(runNearby, 2000);
  }

  stop(): void {
    this.running = false;
    if (this.catalogueTimer) { clearInterval(this.catalogueTimer); this.catalogueTimer = null; }
    if (this.nearbyTimer) { clearTimeout(this.nearbyTimer); this.nearbyTimer = null; }
    if (this.plateTimer) { clearTimeout(this.plateTimer); this.plateTimer = null; }
    this.socketFeed.stop();
  }

  setKilled(killed: boolean): void {
    this.killed = killed;
    (CONFIG as any).CHALO_KILL_SWITCH = killed;
  }

  isKilled(): boolean {
    return this.killed;
  }

  recordViewerBbox(minLng: number, minLat: number, maxLng: number, maxLat: number): void {
    const now = Date.now();
    const key = `${minLng.toFixed(2)},${minLat.toFixed(2)},${maxLng.toFixed(2)},${maxLat.toFixed(2)}`;
    this.viewerBboxes.set(key, { minLng, minLat, maxLng, maxLat, expiresAt: now + 90_000 });
    for (const [k, v] of this.viewerBboxes.entries()) {
      if (v.expiresAt < now) this.viewerBboxes.delete(k);
    }

    // Prioritize Chalo routes visible in this viewport for immediate continuous subscription
    const slots = busState.queryBboxSlots(minLng, minLat, maxLng, maxLat);
    const refs: string[] = [];
    for (const s of slots) {
      const rNo = busState.routeNos[s];
      if (!rNo) continue;
      const matched = this.catalogue.findRoutesByName(rNo);
      for (const m of matched) {
        refs.push(`routes:${m.routeId}`);
      }
    }
    if (refs.length > 0) {
      this.socketFeed.subscribeRefs(refs, true);
    }
  }

  warmup(): { warming: boolean; scanned: number; total: number } {
    const stats = this.socketFeed.getStats();
    const total = Math.max(1, stats.hotRouteCount || stats.catalogueSize || 1);
    const scanned = Math.min(total, stats.messagesReceived);
    if (!this.initialWarmupDone && stats.recentUniqueVehicles >= 50) {
      this.initialWarmupDone = true;
    }
    const warming = !this.initialWarmupDone && (Date.now() - this.bootTs) < 45_000;
    return { warming, scanned, total };
  }

  getDiagnostics() {
    return {
      provider: 'chalo',
      killed: this.killed,
      catalogueRoutes: this.catalogue.byRouteId.size,
      catalogueStops: this.catalogue.stopsById.size,
      socket: this.socketFeed.getStats(),
      discovery: this.discovery.getDiagnostics(),
      http: this.client.diagnostics,
    };
  }
}
