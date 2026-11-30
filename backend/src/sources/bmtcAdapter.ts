import { Pool } from 'undici';
import { CONFIG } from '../config.js';
import { parseBmtcTimestamp } from '../../timeUtils.js';
import { TokenBucket, getIstHour } from './tokenBucket.js';
import type { NormalizedVehicleRecord, RouteFetchResult, SourceAdapter } from './types.js';

const BMTC_ORIGIN = new URL(CONFIG.BMTC_BASE_URL).origin;
const BMTC_PREFIX = new URL(CONFIG.BMTC_BASE_URL).pathname.replace(/\/$/, '');

export class BmtcAdapter implements SourceAdapter {
  readonly id = 'bmtc' as const;
  readonly name = 'BMTC Web API';
  private pool: Pool;
  private readonly bucket: TokenBucket;
  private isPausedFn: () => boolean = () => false;
  public dynamicCap = CONFIG.POLLER_MAX_REQ_PER_SEC;
  public targetMaxCap = CONFIG.POLLER_MAX_REQ_PER_SEC;
  public killed = CONFIG.POLLER_KILL_SWITCH;
  public non200Count = 0;
  public count429 = 0;
  public count403 = 0;
  public count5xx = 0;
  public backoffEvents = 0;
  private cooldownUntil = 0;
  private lastThrottleAt = 0;
  private lastRecoverAt = Date.now();

  constructor(bucket?: TokenBucket) {
    this.pool = new Pool(BMTC_ORIGIN, {
      connections: Math.max(12, CONFIG.POLLER_CONCURRENCY),
      pipelining: 1,
      keepAliveTimeout: 30000,
      keepAliveMaxTimeout: 60000
    });
    this.bucket = bucket || new TokenBucket(() => {
      if (this.killed) return 0.5;
      const now = Date.now();
      if (this.dynamicCap < this.targetMaxCap && now - this.lastThrottleAt > 60000 && now - this.lastRecoverAt > 60000) {
        this.dynamicCap = Math.min(this.targetMaxCap, this.dynamicCap + 1);
        this.lastRecoverAt = now;
      }
      const h = getIstHour(now);
      const overnight = h >= 23 || h < 5;
      const base = overnight ? Math.min(CONFIG.OVERNIGHT_MAX_REQ_PER_SEC, this.dynamicCap) : this.dynamicCap;
      return Math.min(25, Math.max(1, base));
    }, 1);
  }

  setTargetRate(rps: number): void {
    const clamped = Math.max(1, Math.min(25, Math.round(rps)));
    this.targetMaxCap = clamped;
    this.dynamicCap = clamped;
  }

  setKilled(killed: boolean): void {
    this.killed = killed;
  }

  private onThrottleStatus(statusCode: number): void {
    const now = Date.now();
    this.lastThrottleAt = now;
    this.cooldownUntil = Math.max(this.cooldownUntil, now + 2000);
    this.backoffEvents++;
    if (now - this.lastRecoverAt > 1000 || this.dynamicCap > 2) {
      const prev = this.dynamicCap;
      this.dynamicCap = Math.max(1, Math.floor(this.dynamicCap / 2));
      this.lastRecoverAt = now;
      if (this.dynamicCap < prev) {
        console.warn(`[BMTC] HTTP ${statusCode}: halving rate cap ${prev} -> ${this.dynamicCap} req/s`);
      }
    }
  }

  setPauseCheck(fn: () => boolean): void {
    this.isPausedFn = fn;
  }

  getTokenBucket(): TokenBucket {
    return this.bucket;
  }

  isConfigured(): boolean {
    return true;
  }

  async post<T = any>(endpoint: string, body: Record<string, any> = {}, timeoutMs = 10000, retries = 1): Promise<T> {
    let lastError: any = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (this.killed) throw new Error('BMTC poller kill switch active');
      const now = Date.now();
      if (now < this.cooldownUntil) {
        await new Promise(r => setTimeout(r, Math.min(2000, this.cooldownUntil - now)));
      }
      await this.bucket.acquire(() => this.killed || this.isPausedFn());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const { statusCode, body: resBody } = await this.pool.request({
          path: `${BMTC_PREFIX}/${endpoint}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'lan': 'en',
            'deviceType': 'WEB',
            'User-Agent': CONFIG.USER_AGENT
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        clearTimeout(timer);
        if (statusCode < 200 || statusCode >= 300) {
          await resBody.dump().catch(() => {});
          this.non200Count++;
          if (statusCode === 429) this.count429++;
          if (statusCode === 403) this.count403++;
          if (statusCode >= 500) this.count5xx++;
          if (statusCode === 429 || statusCode === 403 || statusCode >= 500) {
            this.onThrottleStatus(statusCode);
          }
          throw new Error(`HTTP ${statusCode} from ${endpoint}`);
        }
        const text = await resBody.text();
        if (!text || !text.trim()) {
          throw new Error(`Empty response from ${endpoint}`);
        }
        return JSON.parse(text) as T;
      } catch (err) {
        clearTimeout(timer);
        lastError = err;
        if (attempt < retries) {
          const delay = (attempt + 1) * 300 + Math.floor(Math.random() * 150);
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }
    throw lastError;
  }

  normalizeRouteDetails(routeParentId: number, details: any): RouteFetchResult {
    const vehicles: NormalizedVehicleRecord[] = [];
    if (!details) return { vehicles, isEmpty: true, raw: details };

    const upStops = details.up?.data || [];
    const downStops = details.down?.data || [];
    const upRouteId = upStops[0]?.routeid ? Number(upStops[0].routeid) : 0;
    const downRouteId = downStops[0]?.routeid ? Number(downStops[0].routeid) : 0;
    const now = Date.now();

    const collect = (list: any[], dir: 'UP' | 'DOWN') => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const vehicleId = Number(item.vehicleid || item.vehicleId || 0);
        if (!vehicleId) continue;
        const lat = parseFloat(item.centerlat || item.centerLat || item.currlatitude || item.latitude);
        const lng = parseFloat(item.centerlong || item.centerLong || item.currlongitude || item.longitude);
        const rawTs = item.lastrefreshon || item.gpstime || item.packet_time || item.calltime || item.lastupdated || item.time || item.recorded_time || '';
        const parsedTs = rawTs ? parseBmtcTimestamp(rawTs) : NaN;
        const fixTs = !isNaN(parsedTs) && parsedTs > 0 ? parsedTs : now;
        const plate = String(item.vehiclenumber || item.busno || item.vehicle_no || item.vehicleregno || `BMTC-${vehicleId}`).trim().toUpperCase();
        const speedVal = parseInt(item.speed || item.currentspeed || 0, 10);
        const headingVal = parseInt(item.heading || 0, 10);
        vehicles.push({
          vehicleId,
          plate,
          routeId: routeParentId,
          routeNo: item.routeno || undefined,
          lat,
          lng,
          fixTs,
          rawTs: String(rawTs || ''),
          speedKmh: Number.isFinite(speedVal) ? Math.max(0, speedVal) : undefined,
          heading: Number.isFinite(headingVal) ? ((headingVal % 360) + 360) % 360 : undefined,
          serviceType: String(item.servicetype || item.serviceType || item.webservicetype || ''),
          serviceTypeId: Number(item.servicetypeid || item.serviceTypeId || 0),
          tripState: item.tripposition !== undefined ? Number(item.tripposition) : undefined,
          staleFlag: item.lastreceiveddatetimeflag !== undefined ? Number(item.lastreceiveddatetimeflag) : undefined,
          nextStop: item.nextstop || item.nextStop || item.currentstop || '',
          eta: item.eta || item.sch_arrivaltime || '',
          direction: dir,
          sourceId: 'bmtc'
        });
      }
    };

    if (details.up?.mapData) collect(details.up.mapData, 'UP');
    for (const st of upStops) if (st.vehicleDetails) collect(st.vehicleDetails, 'UP');
    if (details.down?.mapData) collect(details.down.mapData, 'DOWN');
    for (const st of downStops) if (st.vehicleDetails) collect(st.vehicleDetails, 'DOWN');

    return {
      vehicles,
      upStops,
      downStops,
      upRouteId,
      downRouteId,
      isEmpty: vehicles.length === 0 || details.issuccess === false || details.msg === 'Data not found',
      raw: details
    };
  }

  async fetchRoute(routeId: number, retries = 1): Promise<RouteFetchResult> {
    const details = await this.post<any>('SearchByRouteDetails_v4', {
      routeid: Number(routeId),
      servicetypeid: 0
    }, 10000, retries);
    return this.normalizeRouteDetails(Number(routeId), details);
  }

  async fetchBulk(): Promise<NormalizedVehicleRecord[]> {
    throw new Error('BMTC Web API has no bulk live-vehicle endpoint (verified in Phase 0)');
  }

  async getRoutePoints(routeid: number): Promise<any[]> {
    const res = await this.post<any>('RoutePoints', { routeid: Number(routeid) }, 10000, 1);
    return res?.data || [];
  }

  async getVehicleTrip(vehicleId: number): Promise<any[]> {
    const res = await this.post<any>('VehicleTripDetails_v2', { vehicleId: Number(vehicleId) }, 10000, 1);
    return res?.RouteDetails || [];
  }

  async searchRoute(routetext: string): Promise<any[]> {
    const res = await this.post<any>('SearchRoute_v2', { routetext: String(routetext) }, 8000, 1);
    return res?.data || [];
  }

  async findNearbyBusStop(stationName: string): Promise<any[]> {
    const res = await this.post<any>('FindNearByBusStop_v2', { stationName: String(stationName) }, 8000, 1);
    return res?.data || [];
  }

  async getFareRoutes(fromstationid: number, tostationid: number): Promise<any[]> {
    try {
      const res = await this.post<any>('GetFareRoutes', {
        fromstationid: Number(fromstationid),
        tostationid: Number(tostationid)
      }, 7000, 1);
      return res?.data || [];
    } catch {
      return [];
    }
  }

  async getMobileFareDataV2(params: { routeid: number; routeno: string; route_direction?: string; source_code: string; destination_code: string }): Promise<any[]> {
    try {
      const res = await this.post<any>('GetMobileFareData_v2', {
        routeid: Number(params.routeid),
        routeno: String(params.routeno),
        route_direction: String(params.route_direction || 'UP'),
        source_code: String(params.source_code),
        destination_code: String(params.destination_code)
      }, 7000, 1);
      return res?.data || [];
    } catch {
      return [];
    }
  }

  async close(): Promise<void> {
    await this.pool.close().catch(() => {});
  }
}
