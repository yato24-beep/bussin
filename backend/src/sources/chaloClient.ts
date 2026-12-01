import { CONFIG } from '../config.js';
import { TokenBucket } from './tokenBucket.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function getDayOfWeek(date = new Date()): string {
  return DAYS[date.getDay()] || 'Monday';
}

export function buildChaloMeta(city = CONFIG.CHALO_CITY): Record<string, any> {
  return {
    city,
    androidModel: 'generic-client',
    androidVersionCode: 1340,
    osVersion: 35,
    language: 'en',
  };
}

export interface ChaloSocketConfig {
  connection: {
    baseUrl: string;
    path: string;
    timeout?: number;
    enableCookie?: boolean;
    forceReconnection?: boolean;
    reconnectionDelay?: number;
    randomizationFactor?: number;
    reconnectionDelayMax?: number;
    transports?: string[];
  };
  subscriptions?: Record<string, any>;
}

export interface ChaloAutocompleteRoute {
  route_id: string;
  route_name: string;
  agency_name?: string;
  spf?: string[];
  special_features?: string[];
  first_stop_name?: string;
  last_stop_name?: string;
  direction_stop_name?: string;
  transport_type?: string;
  station_type?: string;
  poly?: string;
  polyLine?: string;
  stop_seq?: string[];
}

export interface ChaloStop {
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  short_id?: number | string;
  station_type?: string;
  transport_type?: string;
  city?: string;
  stateCode?: string;
}

export interface ChaloHttpDiagnostics {
  totalRequests: number;
  responsesOk: number;
  errors: number;
  retries: number;
  timeouts: number;
  avgLatencyMs: number;
  http403: number;
  http429: number;
  http5xx: number;
  lastError: string | null;
  lastSuccessAt: number;
}

export class ChaloClient {
  private readonly apiBucket: TokenBucket;
  private readonly geoBucket: TokenBucket;
  private readonly vasudhaBucket: TokenBucket;

  private socketConfigCache: { city: string; fetchedAt: number; data: ChaloSocketConfig } | null = null;

  public diagnostics: ChaloHttpDiagnostics = {
    totalRequests: 0,
    responsesOk: 0,
    errors: 0,
    retries: 0,
    timeouts: 0,
    avgLatencyMs: 0,
    http403: 0,
    http429: 0,
    http5xx: 0,
    lastError: null,
    lastSuccessAt: 0,
  };

  constructor(
    maxReqPerSec = CONFIG.CHALO_MAX_REQ_PER_SEC
  ) {
    this.apiBucket = new TokenBucket(() => Math.max(1, maxReqPerSec), 2);
    this.geoBucket = new TokenBucket(() => Math.max(1, maxReqPerSec), 2);
    this.vasudhaBucket = new TokenBucket(() => 2, 1);
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit = {},
    bucket: TokenBucket = this.apiBucket,
    retries = 2
  ): Promise<{ status: number; data: T | null; error?: string }> {
    if (CONFIG.CHALO_KILL_SWITCH) {
      return { status: 0, data: null, error: 'CHALO_KILL_SWITCH active' };
    }

    let attempt = 0;
    let backoffMs = 500;
    while (attempt <= retries) {
      attempt++;
      if (attempt > 1) this.diagnostics.retries++;
      await bucket.acquire();
      this.diagnostics.totalRequests++;
      const t0 = performance.now();

      try {
        const res = await fetch(url, {
          ...init,
          headers: {
            'User-Agent': CONFIG.USER_AGENT,
            Accept: 'application/json',
            ...(init.headers || {}),
          },
          signal: AbortSignal.timeout(CONFIG.CHALO_REQUEST_TIMEOUT_MS),
        });
        const latMs = performance.now() - t0;

        if (res.status === 403) {
          this.diagnostics.http403++;
          this.diagnostics.errors++;
          this.diagnostics.lastError = `HTTP 403 on ${new URL(url).pathname}`;
          return { status: 403, data: null, error: this.diagnostics.lastError };
        }
        if (res.status === 429) {
          this.diagnostics.http429++;
          this.diagnostics.errors++;
          this.diagnostics.lastError = `HTTP 429 on ${new URL(url).pathname}`;
          if (attempt <= retries) {
            await new Promise((r) => setTimeout(r, backoffMs));
            backoffMs *= 2;
            continue;
          }
          return { status: 429, data: null, error: this.diagnostics.lastError };
        }
        if (res.status >= 500) {
          this.diagnostics.http5xx++;
          this.diagnostics.errors++;
          this.diagnostics.lastError = `HTTP ${res.status} on ${new URL(url).pathname}`;
          if (attempt <= retries) {
            await new Promise((r) => setTimeout(r, backoffMs));
            backoffMs *= 2;
            continue;
          }
          return { status: res.status, data: null, error: this.diagnostics.lastError };
        }
        if (!res.ok) {
          this.diagnostics.errors++;
          this.diagnostics.lastError = `HTTP ${res.status} on ${new URL(url).pathname}`;
          return { status: res.status, data: null, error: this.diagnostics.lastError };
        }

        const data = (await res.json()) as T;
        this.diagnostics.responsesOk++;
        this.diagnostics.lastSuccessAt = Date.now();
        this.diagnostics.avgLatencyMs = this.diagnostics.avgLatencyMs > 0
          ? Math.round(this.diagnostics.avgLatencyMs * 0.85 + latMs * 0.15)
          : Math.round(latMs);
        return { status: res.status, data };
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'TimeoutError') this.diagnostics.timeouts++;
        this.diagnostics.errors++;
        this.diagnostics.lastError = `${err?.name || 'Error'}: ${err?.message || err}`;
        if (attempt <= retries) {
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs *= 2;
          continue;
        }
        return { status: 0, data: null, error: this.diagnostics.lastError };
      }
    }
    return { status: 0, data: null, error: 'exhausted retries' };
  }

  /** GET /configuration/crts/live/v2/cities/{city} */
  async getSocketConfig(city = CONFIG.CHALO_CITY, forceRefresh = false): Promise<ChaloSocketConfig | null> {
    const now = Date.now();
    if (!forceRefresh && this.socketConfigCache && this.socketConfigCache.city === city && (now - this.socketConfigCache.fetchedAt) < 15 * 60_000) {
      return this.socketConfigCache.data;
    }

    const meta = encodeURIComponent(JSON.stringify({
      city,
      androidModel: 'generic-client',
      androidVersionCode: 1,
      osVersion: 35,
      language: 'en',
    }));
    const url = `${CONFIG.CHALO_BASE_URL}/configuration/crts/live/v2/cities/${encodeURIComponent(city)}?meta=${meta}`;
    const res = await this.requestJson<ChaloSocketConfig>(url);
    if (res.data?.connection?.baseUrl && res.data?.connection?.path) {
      this.socketConfigCache = { city, fetchedAt: now, data: res.data };
      return res.data;
    }
    return null;
  }

  /** GET /scheduler_v4/v4/{city}/autocomplete/route?day={day} */
  async getRouteCatalogue(city = CONFIG.CHALO_CITY, day = getDayOfWeek()): Promise<ChaloAutocompleteRoute[]> {
    const url = `${CONFIG.CHALO_BASE_URL}/scheduler_v4/v4/${encodeURIComponent(city)}/autocomplete/route?day=${encodeURIComponent(day)}`;
    const res = await this.requestJson<ChaloAutocompleteRoute[]>(url);
    return Array.isArray(res.data) ? res.data : [];
  }

  /** GET /scheduler_v4/v4/{city}/routedetails */
  async getRouteDetails(routeId: string, city = CONFIG.CHALO_CITY, day = getDayOfWeek()): Promise<any | null> {
    const meta = encodeURIComponent(JSON.stringify(buildChaloMeta(city)));
    const url = `${CONFIG.CHALO_BASE_URL}/scheduler_v4/v4/${encodeURIComponent(city)}/routedetails?route_id=${encodeURIComponent(routeId)}&day=${encodeURIComponent(day)}&meta=${meta}`;
    const res = await this.requestJson<any>(url);
    return res.data;
  }

  /** POST /scheduler_v4/v5/{city}/routedetails */
  async getRouteDetailsBulk(
    routeIdsToVersionMap: Record<string, number>,
    city = CONFIG.CHALO_CITY,
    lat = 12.9716,
    lng = 77.5946
  ): Promise<any | null> {
    const url = `${CONFIG.CHALO_BASE_URL}/scheduler_v4/v5/${encodeURIComponent(city)}/routedetails?isBackgroundSync=false`;
    const body = {
      location: { lat, lng },
      meta: { ...buildChaloMeta(city), userId: '' },
      routeIdsToVersionMap,
    };
    const res = await this.requestJson<any>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.data;
  }

  /** GET /scheduler_v4/v5/{city}/routesbetweenstops */
  async getRoutesBetweenStops(fromStopId: string, toStopId: string, city = CONFIG.CHALO_CITY): Promise<any[]> {
    const url = `${CONFIG.CHALO_BASE_URL}/scheduler_v4/v5/${encodeURIComponent(city)}/routesbetweenstops?fromStopId=${encodeURIComponent(fromStopId)}&toStopId=${encodeURIComponent(toStopId)}&mTicketEnabled=true`;
    const res = await this.requestJson<any[]>(url);
    return Array.isArray(res.data) ? res.data : [];
  }

  /** GET /scheduler_v4/v4/{city}/stops/id?mode=bus */
  async getStops(city = CONFIG.CHALO_CITY, mode = 'bus'): Promise<ChaloStop[]> {
    const url = `${CONFIG.CHALO_BASE_URL}/scheduler_v4/v4/${encodeURIComponent(city)}/stops/id?mode=${encodeURIComponent(mode)}`;
    const res = await this.requestJson<ChaloStop[]>(url);
    return Array.isArray(res.data) ? res.data : [];
  }

  /** GET /scheduler_v4/v4/{city}/nearby/stops */
  async getNearbyStops(lat: number, lon: number, city = CONFIG.CHALO_CITY, transitMode = 'bus'): Promise<any[]> {
    const url = `${CONFIG.CHALO_BASE_URL}/scheduler_v4/v4/${encodeURIComponent(city)}/nearby/stops?lat=${lat}&lon=${lon}&transitMode=${encodeURIComponent(transitMode)}`;
    const res = await this.requestJson<any[]>(url);
    return Array.isArray(res.data) ? res.data : [];
  }

  /** POST /scheduler_v4/v4/{city}/stopDetails */
  async getStopDetails(routeId: string, stopIds: string[], city = CONFIG.CHALO_CITY): Promise<any[]> {
    const url = `${CONFIG.CHALO_BASE_URL}/scheduler_v4/v4/${encodeURIComponent(city)}/stopDetails`;
    const res = await this.requestJson<any[]>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeId, stopIds }),
    });
    return Array.isArray(res.data) ? res.data : [];
  }

  /** POST https://geoquery.zophop.com/nearbybus/v2/city/{city} */
  async getNearbyBuses(
    lat: number,
    lng: number,
    radiusM: number,
    city = CONFIG.CHALO_CITY
  ): Promise<{ status: number; buses: any[]; error?: string }> {
    const url = `${CONFIG.CHALO_GEOQUERY_URL}/nearbybus/v2/city/${encodeURIComponent(city)}`;
    const body = {
      metaData: {
        appVer: 1340,
        deviceId: 'bussin-server',
        locale: 'en',
        userId: '',
      },
      requiredFields: {
        cityInfo: {
          cityId: city,
          cityName: city.charAt(0).toUpperCase() + city.slice(1),
          versionCode: 0,
        },
        nearbyBuses: {
          lat: String(lat),
          lng: String(lng),
          radius: String(radiusM),
        },
      },
    };
    const res = await this.requestJson<{ buses?: any[] }>(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      this.geoBucket,
      1
    );
    return {
      status: res.status,
      buses: Array.isArray(res.data?.buses) ? res.data!.buses : [],
      error: res.error,
    };
  }

  /** GET /vasudha/location/{city}/{agency}/bus/{busNo} */
  async getVehicleLocation(
    busNo: string,
    city = CONFIG.CHALO_CITY,
    agency = CONFIG.CHALO_AGENCY
  ): Promise<{ status: number; data: any | null; error?: string }> {
    const url = `${CONFIG.CHALO_BASE_URL}/vasudha/location/${encodeURIComponent(city)}/${encodeURIComponent(agency)}/bus/${encodeURIComponent(busNo)}`;
    return this.requestJson<any>(url, {}, this.vasudhaBucket, 1);
  }

  /** POST https://chalo.com/app/api/vasudha/cities/{city}/stop-route-eta */
  async getStopRouteEta(
    stopIdRouteIdList: string[],
    city = CONFIG.CHALO_CITY
  ): Promise<{ status: number; stopRouteEtas: Record<string, any> | null; error?: string }> {
    const url = `${CONFIG.CHALO_ETA_URL}/app/api/vasudha/cities/${encodeURIComponent(city)}/stop-route-eta`;
    const res = await this.requestJson<{ stopRouteEtas?: Record<string, any> }>(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stopIdRouteIdList }),
      },
      this.apiBucket,
      0
    );
    return {
      status: res.status,
      stopRouteEtas: res.data?.stopRouteEtas || null,
      error: res.error,
    };
  }

  /** GET /configuration/chalo-props/v1 */
  async getServerTime(): Promise<number | null> {
    const url = `${CONFIG.CHALO_BASE_URL}/configuration/chalo-props/v1`;
    const res = await this.requestJson<{ chaloTime?: { timeStamp?: number } }>(url);
    const ts = res.data?.chaloTime?.timeStamp;
    return typeof ts === 'number' && Number.isFinite(ts) ? ts : null;
  }
}
