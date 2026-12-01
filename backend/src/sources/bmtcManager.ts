import { CONFIG } from '../config.js';
import { busState } from '../busState.js';
import { BmtcClient } from './bmtcClient.js';
import { BmtcFeed } from './bmtcFeed.js';
import type { NormalizedVehicleRecord } from './types.js';

export class BmtcManager {
  public readonly client: BmtcClient;
  public readonly feed: BmtcFeed;
  private running = false;
  private killed = !CONFIG.BMTC_ENABLED;

  constructor() {
    this.client = new BmtcClient(CONFIG.BMTC_MAX_REQ_PER_SEC);
    this.feed = new BmtcFeed(this.client, (rec, routeNo) => this.ingestRecord(rec, routeNo));
  }

  private ingestRecord(rec: NormalizedVehicleRecord, routeNo: string): boolean {
    if (this.killed) return false;
    return busState.ingest(rec, routeNo);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.feed.start();
  }

  stop(): void {
    this.running = false;
    this.feed.stop();
    this.client.close().catch(() => {});
  }

  setKilled(killed: boolean): void {
    this.killed = killed;
    this.client.setKilled(killed);
  }

  isKilled(): boolean {
    return this.killed;
  }

  recordViewportRoutes(parentIds: number[]): void {
    if (this.killed) return;
    this.feed.recordViewportRoutes(parentIds);
  }

  async lookupVehicleIdByPlate(rawPlate: string): Promise<number | null> {
    const clean = String(rawPlate || '').trim().toUpperCase().replace(/[\s-]+/g, '');
    if (!clean || clean.length < 4) return null;
    const cached = busState.plateToBmtcVehicleId.get(clean);
    if (cached) return cached;
    try {
      const list = await this.client.listVehicles(clean);
      for (const item of list) {
        const reg = String(item?.vehicleregno || '').trim().toUpperCase().replace(/[\s-]+/g, '');
        const vid = Number(item?.vehicleid || 0);
        if (reg && vid > 0) {
          busState.registerBmtcPlateMapping(reg, vid);
          if (reg === clean) return vid;
        }
      }
      const firstVid = Number(list[0]?.vehicleid || 0);
      return firstVid > 0 ? firstVid : null;
    } catch {
      return null;
    }
  }

  warmup(): { warming: boolean; scanned: number; total: number } {
    const stats = this.feed.getStats();
    const total = Math.max(1, stats.hotRoutesCount || stats.totalParentRoutes || 1);
    const scanned = Math.min(total, stats.successfulPolls);
    const warming = !this.killed && !this.feed.initialWarmupDone && (Date.now() - this.feed.bootTs) < 40_000;
    return { warming, scanned, total };
  }

  getDiagnostics() {
    return {
      provider: 'bmtc',
      enabled: CONFIG.BMTC_ENABLED,
      killed: this.killed,
      ...this.feed.getStats(),
    };
  }
}
