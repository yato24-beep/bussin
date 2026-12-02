import { Pool } from 'undici';
import { CONFIG } from '../config.js';
import { busState } from '../busState.js';
import { TokenBucket, getIstHour } from './tokenBucket.js';

export interface BmtcHttpDiagnostics {
  baseUrl: string;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  currentCapRps: number;
  targetMaxRps: number;
  requestCount: number;
  responseCount: number;
  errorCount: number;
  retryCount: number;
  timeoutCount: number;
  http403: number;
  http429: number;
  http5xx: number;
  avgResponseMs: number;
  lastSuccessAt: number;
  lastErrorAt: number;
  lastError: string | null;
}

export class BmtcClient {
  private readonly origin: string;
  private readonly prefix: string;
  private readonly pool: Pool;
  private readonly bucket: TokenBucket;

  public killed = !CONFIG.BMTC_ENABLED;
  public targetMaxCap = CONFIG.BMTC_MAX_REQ_PER_SEC;
  public dynamicCap = CONFIG.BMTC_MAX_REQ_PER_SEC;
  public circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';

  private consecutiveFailures = 0;
  private circuitOpenedAt = 0;
  private halfOpenProbeInFlight = false;
  private cooldownUntil = 0;
  private lastThrottleAt = 0;
  private lastRecoverAt = Date.now();
  private pausedFn: () => boolean = () => false;

  public requestCount = 0;
  public responseCount = 0;
  public errorCount = 0;
  public retryCount = 0;
  public timeoutCount = 0;
  public http403 = 0;
  public http429 = 0;
  public http5xx = 0;
  public avgResponseMs = 0;
  public lastSuccessAt = 0;
  public lastErrorAt = 0;
  public lastError: string | null = null;

  constructor(maxReqPerSec = CONFIG.BMTC_MAX_REQ_PER_SEC) {
    const parsed = new URL(CONFIG.BMTC_BASE_URL);
    this.origin = parsed.origin;
    this.prefix = parsed.pathname.replace(/\/$/, '');
    this.targetMaxCap = Math.max(1, Math.min(25, maxReqPerSec));
    this.dynamicCap = this.targetMaxCap;

    this.pool = new Pool(this.origin, {
      connections: Math.max(4, CONFIG.BMTC_CONCURRENCY + 2),
      pipelining: 1,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
    });

    this.bucket = new TokenBucket(() => {
      if (this.killed) return 0.5;
      const now = Date.now();
      if (this.dynamicCap < this.targetMaxCap && (now - this.lastThrottleAt) > 60_000 && (now - this.lastRecoverAt) > 60_000) {
        this.dynamicCap = Math.min(this.targetMaxCap, this.dynamicCap + 1);
        this.lastRecoverAt = now;
      }
      const h = getIstHour(now);
      const overnight = h >= 23 || h < 5;
      const base = overnight ? Math.min(CONFIG.BMTC_OVERNIGHT_MAX_REQ_PER_SEC, this.dynamicCap) : this.dynamicCap;
      return Math.max(1, Math.min(25, base));
    }, 2);
  }

  setPausedCheck(fn: () => boolean): void {
    this.pausedFn = fn;
  }

  setKilled(killed: boolean): void {
    this.killed = killed;
  }

  private onThrottleStatus(statusCode: number): void {
    const now = Date.now();
    this.lastThrottleAt = now;
    this.cooldownUntil = Math.max(this.cooldownUntil, now + (statusCode === 429 ? 4000 : 2000));
    if (this.dynamicCap > 1) {
      this.dynamicCap = Math.max(1, Math.floor(this.dynamicCap / 2));
      this.lastRecoverAt = now;
    }
  }

  private checkCircuit(): void {
    if (this.circuitState === 'OPEN') {
      if ((Date.now() - this.circuitOpenedAt) >= 30_000) {
        if (this.halfOpenProbeInFlight) {
          throw new Error('BMTC circuit breaker HALF_OPEN probe in flight');
        }
        this.circuitState = 'HALF_OPEN';
        this.halfOpenProbeInFlight = true;
        this.consecutiveFailures = 0;
      } else {
        throw new Error('BMTC circuit breaker OPEN');
      }
    } else if (this.circuitState === 'HALF_OPEN' && this.halfOpenProbeInFlight) {
      throw new Error('BMTC circuit breaker HALF_OPEN probe in flight');
    }
  }

  async post<T = any>(
    endpoint: string,
    body: Record<string, any> = {},
    timeoutMs = CONFIG.BMTC_REQUEST_TIMEOUT_MS,
    retries = CONFIG.BMTC_RETRY_COUNT
  ): Promise<T> {
    this.checkCircuit();

    let lastError: any = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (this.killed) throw new Error('BMTC adapter disabled');

      const now = Date.now();
      if (now < this.cooldownUntil) {
        await new Promise((r) => setTimeout(r, Math.min(3000, this.cooldownUntil - now)));
      }

      await this.bucket.acquire(() => this.killed || this.pausedFn());

      if (attempt > 0) {
        this.retryCount++;
        busState.arbiter.recordRetry('bmtc');
      }

      this.requestCount++;
      const t0 = performance.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const { statusCode, body: resBody } = await this.pool.request({
          path: `${this.prefix}/${endpoint}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/plain, */*',
            'lan': 'en',
            'deviceType': 'WEB',
            'User-Agent': CONFIG.USER_AGENT,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        clearTimeout(timer);
        const latencyMs = performance.now() - t0;

        if (statusCode < 200 || statusCode >= 300) {
          await resBody.dump().catch(() => {});
          this.errorCount++;
          this.lastErrorAt = Date.now();
          this.lastError = `HTTP ${statusCode} on ${endpoint}`;
          if (statusCode === 403) this.http403++;
          else if (statusCode === 429) this.http429++;
          else if (statusCode >= 500) this.http5xx++;

          if (statusCode === 429 || statusCode === 403 || statusCode >= 500) {
            this.onThrottleStatus(statusCode);
          }
          throw new Error(this.lastError);
        }

        const text = await resBody.text();
        if (!text || !text.trim()) {
          throw new Error(`Empty response from ${endpoint}`);
        }
        const parsed = JSON.parse(text) as T;

        this.responseCount++;
        this.lastSuccessAt = Date.now();
        this.avgResponseMs = this.avgResponseMs > 0
          ? Math.round(this.avgResponseMs * 0.85 + latencyMs * 0.15)
          : Math.round(latencyMs);
        this.consecutiveFailures = 0;
        if (this.circuitState === 'HALF_OPEN') {
          this.circuitState = 'CLOSED';
          this.halfOpenProbeInFlight = false;
        }
        busState.arbiter.recordSuccess('bmtc', latencyMs);
        return parsed;
      } catch (err: any) {
        clearTimeout(timer);
        const isTimeout = err?.name === 'AbortError' || /timeout|aborted/i.test(String(err?.message || ''));
        if (isTimeout) this.timeoutCount++;
        this.errorCount++;
        this.lastErrorAt = Date.now();
        this.lastError = err?.message || String(err);
        lastError = err;

        if (attempt < retries && !this.killed) {
          const jitter = Math.floor(Math.random() * 250);
          const delayMs = Math.min(4000, 350 * Math.pow(2, attempt) + jitter);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }

    this.consecutiveFailures++;
    if (this.circuitState === 'HALF_OPEN') {
      this.halfOpenProbeInFlight = false;
      this.circuitState = 'OPEN';
      this.circuitOpenedAt = Date.now();
    } else if (this.consecutiveFailures >= 12) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAt = Date.now();
    }
    const isTimeout = lastError?.name === 'AbortError' || /timeout|aborted/i.test(String(lastError?.message || ''));
    busState.arbiter.recordError('bmtc', this.lastError || 'BMTC request failed', isTimeout);
    throw lastError;
  }

  async getAllRouteList(): Promise<any[]> {
    const res = await this.post<any>('GetAllRouteList', {}, 15_000, 2);
    return Array.isArray(res?.data) ? res.data : [];
  }

  async searchRoute(routetext: string): Promise<any[]> {
    const res = await this.post<any>('SearchRoute_v2', { routetext: String(routetext) }, 8000, 1);
    return Array.isArray(res?.data) ? res.data : [];
  }

  async searchByRouteDetails(routeParentId: number): Promise<any> {
    return this.post<any>('SearchByRouteDetails_v4', {
      routeid: Number(routeParentId),
      servicetypeid: 0,
    });
  }

  async listVehicles(vehicleRegNo: string): Promise<Array<{ vehicleid: number; vehicleregno: string }>> {
    const res = await this.post<any>('ListVehicles', {
      vehicleRegNo: String(vehicleRegNo),
      deviceType: 'WEB',
    }, 8000, 1);
    return Array.isArray(res?.data) ? res.data : [];
  }

  async getVehicleTripDetails(vehicleId: number): Promise<any> {
    return this.post<any>('VehicleTripDetails_v2', {
      vehicleId: Number(vehicleId),
    });
  }

  async getRoutePoints(routeId: number): Promise<Array<{ latitude: string | number; longitude: string | number }>> {
    const res = await this.post<any>('RoutePoints', { routeid: Number(routeId) }, 10_000, 1);
    return Array.isArray(res?.data) ? res.data : [];
  }

  async getPathDetails(fromStationId: number, toStationId: number, tripId: number): Promise<any[]> {
    const res = await this.post<any>('GetPathDetails', {
      data: [{
        fromStationId: Number(fromStationId),
        toStationId: Number(toStationId),
        tripId: Number(tripId),
      }],
    }, 10_000, 1);
    return Array.isArray(res?.data) ? res.data : [];
  }

  getDiagnostics(): BmtcHttpDiagnostics {
    return {
      baseUrl: CONFIG.BMTC_BASE_URL,
      circuitState: this.circuitState,
      currentCapRps: this.dynamicCap,
      targetMaxRps: this.targetMaxCap,
      requestCount: this.requestCount,
      responseCount: this.responseCount,
      errorCount: this.errorCount,
      retryCount: this.retryCount,
      timeoutCount: this.timeoutCount,
      http403: this.http403,
      http429: this.http429,
      http5xx: this.http5xx,
      avgResponseMs: this.avgResponseMs,
      lastSuccessAt: this.lastSuccessAt,
      lastErrorAt: this.lastErrorAt,
      lastError: this.lastError,
    };
  }

  async close(): Promise<void> {
    await this.pool.close().catch(() => {});
  }
}
