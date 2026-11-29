import { Pool } from 'undici';
import { CONFIG } from '../config.js';
import { TokenBucket } from './tokenBucket.js';
import type { NormalizedVehicleRecord, RouteFetchResult, SourceAdapter } from './types.js';

export class ChaloNotConfiguredError extends Error {
  constructor(missingVars: string[]) {
    super(`Chalo adapter is not configured; missing environment variables: ${missingVars.join(', ')}`);
    this.name = 'ChaloNotConfiguredError';
  }
}

/**
 * Chalo / Zophop adapter built strictly from the supplied Namma BMTC 2.0 OpenAPI 3.1.0 spec:
 * - Bulk nearby vehicles: POST https://geoquery.zophop.com/nearbybus/v2/city/{city}
 * - Single vehicle GPS: GET https://production.zophop.com/vasudha/location/{city}/bmtc/bus/{busNo}
 * - Socket config: GET https://production.zophop.com/configuration/crts/live/v2/cities/{city}
 *
 * Fails clearly until CHALO_ACCESS_TOKEN and CHALO_USER_ID are provided in backend/.env.
 */
export class ChaloAdapter implements SourceAdapter {
  readonly id = 'chalo' as const;
  readonly name = 'Chalo Live Feed';
  private readonly bucket: TokenBucket;
  private geoPool: Pool | null = null;

  constructor(bucket?: TokenBucket) {
    this.bucket = bucket || new TokenBucket(() => CONFIG.CHALO_MAX_REQ_PER_SEC, 1);
  }

  isConfigured(): boolean {
    return Boolean(CONFIG.CHALO_ACCESS_TOKEN && CONFIG.CHALO_USER_ID);
  }

  private assertConfigured(): void {
    const missing: string[] = [];
    if (!CONFIG.CHALO_ACCESS_TOKEN) missing.push('CHALO_ACCESS_TOKEN');
    if (!CONFIG.CHALO_USER_ID) missing.push('CHALO_USER_ID');
    if (missing.length > 0) {
      throw new ChaloNotConfiguredError(missing);
    }
  }

  async fetchRoute(_routeId: number): Promise<RouteFetchResult> {
    this.assertConfigured();
    throw new Error('Chalo per-route Socket.IO subscription requires active socket session; use fetchBulk(bbox) or socket stream');
  }

  async fetchBulk(bbox?: [number, number, number, number]): Promise<NormalizedVehicleRecord[]> {
    this.assertConfigured();
    await this.bucket.acquire();
    if (!this.geoPool) {
      this.geoPool = new Pool('https://geoquery.zophop.com', { connections: 4, keepAliveTimeout: 30000 });
    }
    const centerLat = bbox ? (bbox[1] + bbox[3]) / 2 : 12.9716;
    const centerLng = bbox ? (bbox[0] + bbox[2]) / 2 : 77.5946;
    const { statusCode, body } = await this.geoPool.request({
      path: `/nearbybus/v2/city/${encodeURIComponent(CONFIG.CHALO_CITY)}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'ACCESS_TOKEN': CONFIG.CHALO_ACCESS_TOKEN,
        'userId': CONFIG.CHALO_USER_ID,
        'User-Agent': CONFIG.USER_AGENT
      },
      body: JSON.stringify({
        metaData: { appVer: 1340, deviceId: 'bussin-server', locale: 'en', userId: CONFIG.CHALO_USER_ID },
        requiredFields: {
          nearbyBuses: { lat: String(centerLat), lng: String(centerLng), radius: '15000' }
        }
      })
    });
    if (statusCode < 200 || statusCode >= 300) {
      await body.dump().catch(() => {});
      throw new Error(`Chalo geoquery HTTP ${statusCode}`);
    }
    const json = (await body.json()) as any;
    const buses = Array.isArray(json?.buses) ? json.buses : [];
    const out: NormalizedVehicleRecord[] = [];
    for (const b of buses) {
      const p = b?.parameters;
      const s = b?.session;
      if (!p || !s || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
      const plate = String(s._vehicleId || '').trim().toUpperCase();
      if (!plate) continue;
      out.push({
        vehicleId: hashPlateToInt(plate),
        plate,
        routeId: 0,
        routeNo: s._routeName || undefined,
        lat: Number(p.lat),
        lng: Number(p.lon),
        fixTs: Number(p.time || Date.now()),
        serviceType: 'Ordinary',
        tripState: p.isHalted ? 0 : 1,
        nextStop: p.nextStopName || '',
        eta: p.nextStopEta !== undefined ? String(p.nextStopEta) : '',
        sourceId: 'chalo'
      });
    }
    return out;
  }
}

function hashPlateToInt(plate: string): number {
  let h = 2166136261;
  for (let i = 0; i < plate.length; i++) {
    h ^= plate.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 1000000000;
}
