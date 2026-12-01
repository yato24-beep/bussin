import { CONFIG } from '../config.js';
import { ChaloClient } from './chaloClient.js';
import { ChaloCatalogue } from './chaloCatalogue.js';
import { normalizePlate, normalizeTimestampMs, resolveChaloIdentity } from './chaloSocket.js';
import type { NormalizedVehicleRecord } from './types.js';

export function parseNearbyBusesResponse(
  buses: any[],
  catalogue: Pick<ChaloCatalogue, 'resolveRouteParentId' | 'inferServiceType'> | null,
  now = Date.now()
): NormalizedVehicleRecord[] {
  if (!Array.isArray(buses) || buses.length === 0) return [];
  const out: NormalizedVehicleRecord[] = [];

  for (const item of buses) {
    const p = item?.parameters;
    const s = item?.session;
    if (!p || !s) continue;

    const rawVid = s._vehicleId ? String(s._vehicleId).trim() : '';
    const rawPlate = s.vNo || s.vehicleNo || (/^[A-Z]{2}\d{2}[A-Z0-9]{1,6}$/i.test(rawVid.replace(/[\s-]+/g, '')) ? rawVid : '');
    const ident = resolveChaloIdentity({
      chaloVehicleId: rawVid,
      plate: rawPlate,
      streamId: s._streamId,
    });
    if (!ident) continue;

    const lat = Number(p.lat);
    const lng = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 11.5 || lat > 18.5 || lng < 74.0 || lng > 78.6) {
      continue;
    }

    const fixTs = normalizeTimestampMs(p.time, now);
    if (fixTs === null) continue;

    const chaloRouteId = s._routeId ? String(s._routeId) : undefined;
    const routeName = String(s._routeName || '').trim();
    const halted = Boolean(p.isHalted);
    const resolved = catalogue
      ? catalogue.resolveRouteParentId(routeName, lat, lng)
      : { routeId: 0, lowConfidence: false };
    const inferredService = catalogue ? catalogue.inferServiceType(chaloRouteId) : '';
    const etaSec = Number.isFinite(Number(p.nextStopEta)) ? Number(p.nextStopEta) : undefined;

    out.push({
      vehicleId: ident.vehicleIdInt,
      stableId: ident.stableId,
      plate: ident.plate,
      routeId: resolved.routeId,
      routeNo: routeName || undefined,
      lat,
      lng,
      fixTs,
      sourceFixAt: fixTs,
      providerResponseAt: now,
      receivedTs: now,
      timestampConfidence: 'verified_gps',
      deliveryKind: 'poll',
      speedKmh: halted ? 0 : undefined,
      serviceType: inferredService,
      tripState: halted ? 0 : 1,
      isHalted: halted,
      chaloRouteId,
      chaloVehicleId: ident.chaloVehicleId,
      streamId: ident.streamId,
      operatorId: s._operatorId ? String(s._operatorId) : undefined,
      agency: s._agency ? String(s._agency) : 'bmtc',
      nextStopId: p.nextStopId ? String(p.nextStopId) : undefined,
      nextStop: p.nextStopName ? String(p.nextStopName) : undefined,
      etaSec,
      eta: etaSec !== undefined ? `${Math.max(1, Math.round(etaSec / 60))} min` : undefined,
      lowConfidence: resolved.lowConfidence,
      sourceId: 'chalo',
      sourceEndpoint: 'chalo_nearby',
    });
  }

  return out;
}

export function parseVehicleLocationResponse(
  raw: any,
  rawPlate: string,
  routeId = 0,
  routeNo = '',
  now = Date.now()
): NormalizedVehicleRecord | null {
  const lp = raw?.lP;
  if (!lp || !Number.isFinite(Number(lp.lt)) || !Number.isFinite(Number(lp.ln))) return null;

  const deviceId = raw?.dId ? String(raw.dId).trim() : '';
  const ident = resolveChaloIdentity({ chaloDeviceId: deviceId, plate: rawPlate });
  if (!ident) return null;

  const fixTs = normalizeTimestampMs(lp.tS, now);
  if (fixTs === null) return null;

  const pSp = Number(lp.pSp);
  const bearing = Number(raw.bearing);
  const halted = Number.isFinite(pSp) && pSp <= 0.3;

  return {
    vehicleId: ident.vehicleIdInt,
    stableId: ident.stableId,
    providerVehicleId: deviceId || ident.plate,
    chaloDeviceId: deviceId || undefined,
    plate: ident.plate,
    routeId,
    routeNo: routeNo || undefined,
    lat: Number(lp.lt),
    lng: Number(lp.ln),
    fixTs,
    sourceFixAt: fixTs,
    providerResponseAt: now,
    receivedTs: now,
    timestampConfidence: 'verified_gps',
    deliveryKind: 'poll',
    speedKmh: Number.isFinite(pSp) ? Math.max(0, Math.round(pSp * 3.6)) : undefined,
    heading: Number.isFinite(bearing) ? ((bearing % 360) + 360) % 360 : undefined,
    serviceType: '',
    tripState: halted ? 0 : 1,
    isHalted: halted,
    agency: raw.ag ? String(raw.ag) : 'bmtc',
    gpsSrc: raw.gpsSrc ? String(raw.gpsSrc) : undefined,
    sourceId: 'chalo',
    sourceEndpoint: 'chalo_vasudha',
  };
}

export function parseStopRouteEtaResponse(
  stopRouteEtas: Record<string, any> | null,
  now = Date.now()
): Array<{
  stopRouteKey: string;
  vehicleNo: string;
  etaSec: number;
  isHalted: boolean;
  dest?: string;
  routeName?: string;
  fixTs: number;
}> {
  if (!stopRouteEtas || typeof stopRouteEtas !== 'object') return [];
  const out: Array<{
    stopRouteKey: string;
    vehicleNo: string;
    etaSec: number;
    isHalted: boolean;
    dest?: string;
    routeName?: string;
    fixTs: number;
  }> = [];

  for (const [stopRouteKey, busMap] of Object.entries(stopRouteEtas)) {
    if (!busMap || typeof busMap !== 'object') continue;
    for (const val of Object.values(busMap)) {
      const v: any = val;
      if (!v || typeof v !== 'object') continue;
      const etaSec = Number(v.eta);
      if (!Number.isFinite(etaSec)) continue;
      const fixTs = normalizeTimestampMs(v.tS, now) ?? now;
      out.push({
        stopRouteKey,
        vehicleNo: normalizePlate(String(v.vNo || '')),
        etaSec: Math.max(0, Math.round(etaSec)),
        isHalted: Boolean(v.isHalted),
        dest: v.dest ? String(v.dest) : undefined,
        routeName: v.rN ? String(v.rN) : undefined,
        fixTs,
      });
    }
  }
  return out;
}

export class ChaloDiscoveryService {
  private plateCache = new Map<string, { ts: number; rec: NormalizedVehicleRecord | null }>();
  private etaRestBlocked = false;

  public lastNearbySweepAt = 0;
  public lastNearbyCount = 0;
  public nearbyCirclesQueried = 0;
  public nearbyRequestsTotal = 0;
  public nearbySuccessCount = 0;
  public nearbyNonEmptySearches = 0;
  public nearbyUniquePlates = new Set<string>();
  public nearbyCorrelatedWithCrts = 0;
  public vasudhaLookups = 0;
  public vasudhaHits = 0;
  public lastError: string | null = null;

  constructor(
    private readonly client: ChaloClient,
    private readonly catalogue: ChaloCatalogue
  ) {}

  async sweepNearbyGrid(bbox?: [number, number, number, number]): Promise<NormalizedVehicleRecord[]> {
    if (!CONFIG.CHALO_NEARBY_ENABLED || CONFIG.CHALO_KILL_SWITCH) return [];

    const minLat = bbox ? bbox[1] : 12.65;
    const maxLat = bbox ? bbox[3] : 13.20;
    const minLng = bbox ? bbox[0] : 77.38;
    const maxLng = bbox ? bbox[2] : 77.82;

    const radiusM = Math.max(1000, CONFIG.CHALO_RADIUS_M || 5000);
    const stepLat = (radiusM * 1.5) / 111000;
    const stepLng = (radiusM * 1.5) / 108000;

    const bestByKey = new Map<string, NormalizedVehicleRecord>();
    const now = Date.now();
    let circles = 0;

    for (let lat = minLat + stepLat * 0.4; lat <= maxLat + stepLat * 0.1; lat += stepLat) {
      for (let lng = minLng + stepLng * 0.4; lng <= maxLng + stepLng * 0.1; lng += stepLng) {
        if (CONFIG.CHALO_KILL_SWITCH) break;
        circles++;
        this.nearbyRequestsTotal++;
        const res = await this.client.getNearbyBuses(
          Number(lat.toFixed(5)),
          Number(lng.toFixed(5)),
          radiusM,
          CONFIG.CHALO_CITY
        );

        if (res.status === 200) {
          this.nearbySuccessCount++;
        }
        if (res.buses.length > 0) {
          this.nearbyNonEmptySearches++;
        }

        if (res.status === 403 || res.status === 429) {
          this.lastError = res.error || `HTTP ${res.status}`;
          this.lastNearbySweepAt = Date.now();
          this.lastNearbyCount = bestByKey.size;
          this.nearbyCirclesQueried = circles;
          return Array.from(bestByKey.values());
        }

        const parsed = parseNearbyBusesResponse(res.buses, this.catalogue, now);
        for (const rec of parsed) {
          const key = rec.stableId || rec.plate;
          this.nearbyUniquePlates.add(key);
          const prev = bestByKey.get(key);
          if (!prev || rec.fixTs > prev.fixTs) {
            bestByKey.set(key, rec);
          }
        }
      }
    }

    this.lastNearbySweepAt = Date.now();
    this.lastNearbyCount = bestByKey.size;
    this.nearbyCirclesQueried = circles;
    return Array.from(bestByKey.values());
  }

  async lookupVehicleGps(rawPlate: string, routeId = 0, routeNo = '', maxCacheMs = 30_000): Promise<NormalizedVehicleRecord | null> {
    if (CONFIG.CHALO_KILL_SWITCH) return null;
    const plate = normalizePlate(rawPlate);
    if (!plate || plate.length < 6) return null;

    const now = Date.now();
    const cached = this.plateCache.get(plate);
    if (cached && (now - cached.ts) < maxCacheMs) {
      return cached.rec;
    }

    this.vasudhaLookups++;
    const res = await this.client.getVehicleLocation(plate, CONFIG.CHALO_CITY, CONFIG.CHALO_AGENCY);
    if (res.status === 403 || res.status === 429) {
      this.lastError = res.error || `HTTP ${res.status}`;
      return null;
    }

    const rec = res.data ? parseVehicleLocationResponse(res.data, plate, routeId, routeNo, now) : null;
    if (rec) this.vasudhaHits++;
    this.plateCache.set(plate, { ts: now, rec });
    if (this.plateCache.size > 3000) {
      this.plateCache.delete(this.plateCache.keys().next().value!);
    }
    return rec;
  }

  async fetchStopRouteEtas(stopIdRouteIdList: string[]) {
    if (this.etaRestBlocked || stopIdRouteIdList.length === 0) return [];
    const res = await this.client.getStopRouteEta(stopIdRouteIdList, CONFIG.CHALO_CITY);
    if (res.status === 403) {
      // CloudFront blocks generic HTTP clients on chalo.com/app/api/vasudha/... per OpenAPI spec
      this.etaRestBlocked = true;
      this.lastError = 'stop-route-eta REST blocked (403); using CRTS Socket.IO etas:<stop>:<route>';
      return [];
    }
    return parseStopRouteEtaResponse(res.stopRouteEtas);
  }

  getDiagnostics() {
    const successRatePct = this.nearbyRequestsTotal > 0
      ? Number(((this.nearbySuccessCount / this.nearbyRequestsTotal) * 100).toFixed(1))
      : 0;
    return {
      nearbyEnabled: CONFIG.CHALO_NEARBY_ENABLED,
      nearbyRadiusM: CONFIG.CHALO_RADIUS_M,
      nearbyCirclesQueried: this.nearbyCirclesQueried,
      nearbyRequestsTotal: this.nearbyRequestsTotal,
      nearbySuccessCount: this.nearbySuccessCount,
      nearbySuccessRatePct: successRatePct,
      nearbyNonEmptySearches: this.nearbyNonEmptySearches,
      lastNearbySweepAt: this.lastNearbySweepAt ? new Date(this.lastNearbySweepAt).toISOString() : null,
      lastNearbyCount: this.lastNearbyCount,
      nearbyUniqueVehicles: this.nearbyUniquePlates.size,
      nearbyCorrelatedWithCrts: this.nearbyCorrelatedWithCrts,
      vasudhaLookups: this.vasudhaLookups,
      vasudhaHits: this.vasudhaHits,
      etaRestBlocked: this.etaRestBlocked,
      lastError: this.lastError,
    };
  }
}
