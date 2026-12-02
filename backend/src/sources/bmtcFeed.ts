import fs from 'fs';
import { CONFIG } from '../config.js';
import { busState } from '../busState.js';
import { geometryStore } from '../geometryStore.js';
import { parseBmtcTimestamp } from '../../timeUtils.js';
import { routeStore, SEED_ROUTES } from '../../routeStore.js';
import { BmtcClient } from './bmtcClient.js';
import type { NormalizedVehicleRecord, TimestampConfidence } from './types.js';

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function hashBmtcVehicleInt(bmtcVehicleId: number): number {
  // Stay well below Chalo's hash range (1,000,000..91,000,000) or use deterministic negative-safe positive BMTC space
  return 100_000_000 + Math.abs(bmtcVehicleId);
}

export interface BmtcRouteHealth {
  routeParentId: number;
  routeNo: string;
  tier: 'viewport' | 'hot' | 'cold';
  pollCount: number;
  successCount: number;
  errorCount: number;
  lastPolledAt: number;
  lastSuccessAt: number;
  lastBusSeenAt: number;
  lastBusCount: number;
  genuinelyNewFixCount: number;
  staleVehiclesCount: number;
  nextDueAt: number;
  skippedReason: string | null;
}

export interface BmtcParsedRouteResult {
  vehicles: NormalizedVehicleRecord[];
  upStops: any[];
  downStops: any[];
  upRouteId: number;
  downRouteId: number;
  routeNo: string;
  isEmpty: boolean;
}

export function parseBmtcRouteDetails(
  routeParentId: number,
  details: any,
  routeNoFallback = '',
  now = Date.now()
): BmtcParsedRouteResult {
  const upStops: any[] = Array.isArray(details?.up?.data) ? details.up.data : [];
  const downStops: any[] = Array.isArray(details?.down?.data) ? details.down.data : [];
  const upRouteId = upStops[0]?.routeid ? Number(upStops[0].routeid) : 0;
  const downRouteId = downStops[0]?.routeid ? Number(downStops[0].routeid) : 0;
  const inferredRouteNo = String(upStops[0]?.routeno || downStops[0]?.routeno || routeNoFallback || '').trim();

  // Build stationId -> stationname map so numeric nextlocationid resolves cleanly
  const stopNameById = new Map<number, string>();
  for (const st of [...upStops, ...downStops]) {
    const sid = Number(st?.stationid || st?.stationId || 0);
    const sname = String(st?.stationname || st?.stationName || '').trim();
    if (sid > 0 && sname) stopNameById.set(sid, sname);
  }

  const bestByVid = new Map<number, NormalizedVehicleRecord>();

  const collect = (list: any[], dir: 'UP' | 'DOWN') => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const vid = Number(item.vehicleid || item.vehicleId || 0);
      if (!Number.isFinite(vid) || vid <= 0) continue;

      const lat = Number(item.centerlat ?? item.centerLat ?? item.currlatitude ?? item.latitude);
      const lng = Number(item.centerlong ?? item.centerLong ?? item.currlongitude ?? item.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) continue;

      const rawTs = item.lastrefreshon || item.gpstime || item.packet_time || item.calltime || item.lastupdated || '';
      const parsedTs = rawTs ? parseBmtcTimestamp(rawTs) : NaN;
      const hasValidSourceTs = Number.isFinite(parsedTs) && parsedTs > 0 &&
        parsedTs <= now + 300_000 &&
        parsedTs >= now - CONFIG.STORE_RETENTION_SEC * 1000;

      const fixTs = hasValidSourceTs ? parsedTs : now;
      const tsConfidence: TimestampConfidence = hasValidSourceTs ? 'verified_gps' : 'inferred_receive';

      const plate = String(item.vehiclenumber || item.busno || item.vehicle_no || item.vehicleregno || '')
        .trim().toUpperCase().replace(/[\s-]+/g, '');
      const headingRaw = Number(item.heading);
      const speedRaw = Number(item.speed ?? item.currentspeed);
      const nextLocId = Number(item.nextlocationid || 0);
      const nextStopName = String(
        item.nextstop || item.nextStop || item.currentstop || (nextLocId > 0 ? stopNameById.get(nextLocId) || '' : '')
      ).trim();

      const rec: NormalizedVehicleRecord = {
        vehicleId: hashBmtcVehicleInt(vid),
        stableId: `BMTC:VEHICLE:${vid}`,
        providerVehicleId: String(vid),
        providerRouteId: String(dir === 'DOWN' ? (downRouteId || routeParentId) : (upRouteId || routeParentId)),
        bmtcVehicleId: vid,
        plate: plate || `BMTC-${vid}`,
        routeId: routeParentId,
        routeNo: String(item.routeno || inferredRouteNo || '').trim() || undefined,
        lat,
        lng,
        fixTs,
        sourceFixAt: hasValidSourceTs ? parsedTs : null,
        providerResponseAt: now,
        receivedTs: now,
        timestampConfidence: tsConfidence,
        deliveryKind: 'poll',
        rawTs: String(rawTs || ''),
        speedKmh: Number.isFinite(speedRaw) && speedRaw >= 0 ? speedRaw : undefined,
        heading: Number.isFinite(headingRaw) ? ((headingRaw % 360) + 360) % 360 : undefined,
        serviceType: String(item.servicetype || item.serviceType || item.webservicetype || ''),
        serviceTypeId: Number(item.servicetypeid || item.serviceTypeId || 0) || undefined,
        tripState: item.tripposition !== undefined ? Number(item.tripposition) : undefined,
        staleFlag: item.lastreceiveddatetimeflag !== undefined ? Number(item.lastreceiveddatetimeflag) : undefined,
        isHalted: item.tripposition === 0,
        nextStopId: nextLocId > 0 ? String(nextLocId) : undefined,
        nextStop: nextStopName || undefined,
        eta: item.eta ? String(item.eta).trim() : undefined,
        direction: dir,
        sourceId: 'bmtc',
        sourceEndpoint: 'bmtc_route',
      };

      const prev = bestByVid.get(vid);
      if (!prev || rec.fixTs > prev.fixTs || (rec.nextStop && !prev.nextStop)) {
        bestByVid.set(vid, rec);
      }
    }
  };

  if (details?.up?.mapData) collect(details.up.mapData, 'UP');
  for (const st of upStops) if (st?.vehicleDetails) collect(st.vehicleDetails, 'UP');
  if (details?.down?.mapData) collect(details.down.mapData, 'DOWN');
  for (const st of downStops) if (st?.vehicleDetails) collect(st.vehicleDetails, 'DOWN');

  const vehicles = Array.from(bestByVid.values());
  return {
    vehicles,
    upStops,
    downStops,
    upRouteId,
    downRouteId,
    routeNo: inferredRouteNo,
    isEmpty: vehicles.length === 0 || details?.issuccess === false || details?.msg === 'Data not found',
  };
}

export function parseBmtcVehicleTripDetails(
  vehicleId: number,
  raw: any,
  resolveRouteParentFn: (routeNo: string, dirRouteId: number, lat: number, lng: number) => { routeParentId: number; direction?: 'UP' | 'DOWN' },
  lastVehicleCoords?: Map<number, { lat: number; lng: number; lastrefreshon: string }>,
  now = Date.now()
): NormalizedVehicleRecord | null {
  const live = Array.isArray(raw?.LiveLocation) ? raw.LiveLocation[0] : null;
  if (!live || typeof live !== 'object') return null;

  const vid = Number(live.vehicleid || vehicleId || 0);
  if (!vid) return null;

  const lat = Number(live.latitude ?? live.currlatitude);
  const lng = Number(live.longitude ?? live.currlongitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) return null;

  const rdList: any[] = Array.isArray(raw?.RouteDetails) ? raw.RouteDetails : [];
  const rd0 = rdList[0];
  const rawTs = String(live.lastrefreshon || rd0?.lastupdatedat || '').trim();
  const parsedTs = rawTs ? parseBmtcTimestamp(rawTs) : NaN;
  const hasValidSourceTs = Number.isFinite(parsedTs) && parsedTs > 0 &&
    parsedTs <= now + 300_000 &&
    parsedTs >= now - CONFIG.STORE_RETENTION_SEC * 1000;

  let tsConfidence: TimestampConfidence = hasValidSourceTs ? 'verified_gps' : 'inferred_receive';
  // Detect wall-clock query timestamps returned unchanged for static vehicles:
  // If lastrefreshon is within 2s of query wall clock AND coordinates did not move from previous poll, downgrade confidence
  if (hasValidSourceTs && lastVehicleCoords) {
    const prev = lastVehicleCoords.get(vid);
    const nearWallClock = Math.abs(now - parsedTs) <= 2500;
    if (prev) {
      const movedM = haversineMeters(prev.lat, prev.lng, lat, lng);
      if (nearWallClock && movedM < 3 && prev.lastrefreshon !== rawTs) {
        tsConfidence = 'source_reported';
      }
    }
    lastVehicleCoords.set(vid, { lat, lng, lastrefreshon: rawTs });
    if (lastVehicleCoords.size > 8000) {
      lastVehicleCoords.delete(lastVehicleCoords.keys().next().value!);
    }
  }

  const plate = String(live.vehiclenumber || rd0?.busno || '').trim().toUpperCase().replace(/[\s-]+/g, '');
  const routeNo = String(live.routeno || rd0?.routeno || '').trim();
  const dirRouteId = Number(rd0?.routeid || 0);
  const resolved = resolveRouteParentFn(routeNo, dirRouteId, lat, lng);

  // Pick next upcoming stop ETA from RouteDetails if available
  const nextStopRow = rdList.find(r => r && typeof r.eta === 'string' && r.eta.trim().length > 0);
  const nextStop = String(live.nextstop || nextStopRow?.stationname || rd0?.nextstop || '').trim();
  const eta = String(nextStopRow?.etastatusmapview || nextStopRow?.etastatus || nextStopRow?.eta || '').trim();
  const headingNum = Number(live.heading);
  const fixTs = hasValidSourceTs ? parsedTs : now;

  return {
    vehicleId: hashBmtcVehicleInt(vid),
    stableId: `BMTC:VEHICLE:${vid}`,
    providerVehicleId: String(vid),
    providerTripId: rd0?.tripid ? String(rd0.tripid) : undefined,
    providerRouteId: dirRouteId ? String(dirRouteId) : undefined,
    bmtcVehicleId: vid,
    plate: plate || `BMTC-${vid}`,
    routeId: resolved.routeParentId,
    routeNo: routeNo || undefined,
    lat,
    lng,
    fixTs,
    sourceFixAt: hasValidSourceTs ? parsedTs : null,
    providerResponseAt: now,
    receivedTs: now,
    timestampConfidence: tsConfidence,
    deliveryKind: 'poll',
    rawTs,
    heading: Number.isFinite(headingNum) ? ((headingNum % 360) + 360) % 360 : undefined,
    serviceType: String(live.servicetype || rd0?.servicetype || ''),
    serviceTypeId: Number(live.servicetypeid || rd0?.servicetypeid || 0) || undefined,
    tripState: live.trip_status !== undefined && live.trip_status !== null ? Number(live.trip_status) : undefined,
    staleFlag: live.lastreceiveddatetimeflag !== undefined ? Number(live.lastreceiveddatetimeflag) : undefined,
    isHalted: live.trip_status === 0,
    nextStop: nextStop || undefined,
    eta: eta || undefined,
    direction: resolved.direction,
    sourceId: 'bmtc',
    sourceEndpoint: 'bmtc_vehicle',
  };
}

export class BmtcFeed {
  private running = false;
  private allParentRoutes: number[] = [];
  private hotRoutes = new Set<number>();
  private viewportRoutes = new Map<number, number>(); // parentId -> expiresAt
  private routeHealth = new Map<number, BmtcRouteHealth>();
  private dirRouteToParent = new Map<number, { parentId: number; dir: 'UP' | 'DOWN' }>();
  private routeLastActive = new Map<number, number>();
  private inFlightRoutes = new Set<number>();
  private lastVehicleCoords = new Map<number, { lat: number; lng: number; lastrefreshon: string }>();
  private vehicleLastPolled = new Map<number, number>();
  private missingPlateUntil = new Map<string, number>();
  private inFlightVehicles = new Set<number>();

  private coldCursor = 0;
  private fairCounter = 0;
  private vehiclePollTimer: ReturnType<typeof setTimeout> | null = null;
  private discoverySyncTimer: ReturnType<typeof setInterval> | null = null;
  private saveTimer: ReturnType<typeof setInterval> | null = null;

  public catalogueAllRoutesCount = 0;
  public totalPolls = 0;
  public successfulPolls = 0;
  public emptyResponses = 0;
  public vehiclesIngested = 0;
  public genuinelyNewFixes = 0;
  public vehiclePollsTotal = 0;
  public vehiclePollsNewFix = 0;
  public activeDiscoveryRoutesSeen = 0;
  public bootTs = Date.now();
  public initialWarmupDone = false;

  private routePointsCache = new Map<number, { ts: number; points: [number, number][] }>();
  private pathDetailsCache = new Map<number, { ts: number; stops: any[] }>();

  constructor(
    private readonly client: BmtcClient,
    private readonly onRecord: (rec: NormalizedVehicleRecord, routeNo: string) => boolean
  ) {}

  loadInitialCatalogue(): void {
    // Load directional parent_dir_map.json if present
    try {
      const pdmFile = `${CONFIG.DATA_DIR}/parent_dir_map.json`;
      if (fs.existsSync(pdmFile)) {
        const raw = JSON.parse(fs.readFileSync(pdmFile, 'utf8'));
        for (const [pidStr, val] of Object.entries<any>(raw || {})) {
          const pid = Number(pidStr);
          if (!pid) continue;
          if (val?.upRouteId) this.dirRouteToParent.set(Number(val.upRouteId), { parentId: pid, dir: 'UP' });
          if (val?.downRouteId) this.dirRouteToParent.set(Number(val.downRouteId), { parentId: pid, dir: 'DOWN' });
        }
      }
    } catch {}

    // Load route_last_active.json
    try {
      const lraFile = `${CONFIG.DATA_DIR}/route_last_active.json`;
      if (fs.existsSync(lraFile)) {
        const raw = JSON.parse(fs.readFileSync(lraFile, 'utf8'));
        for (const [k, v] of Object.entries<any>(raw || {})) {
          const id = Number(k);
          const ts = Number(v);
          if (id > 0 && ts > 0) this.routeLastActive.set(id, ts);
        }
      }
    } catch {}

    this.syncRoutesFromStore();
  }

  syncRoutesFromStore(): void {
    const now = Date.now();
    const recentCut = now - 6 * 3600_000;
    const seedSet = new Set(SEED_ROUTES.map(s => s.toUpperCase()));
    const ids: number[] = [];

    for (const [pid, route] of routeStore.routes.entries()) {
      const id = Number(pid);
      if (!id) continue;
      ids.push(id);
      const rNo = String(route.routeNo || '');
      const upper = rNo.toUpperCase();
      const isTrunk = seedSet.has(upper) || /^(500|V-500|KIA-|335|365|201|G-|MF-)/.test(upper);
      const lastAct = this.routeLastActive.get(id) || 0;
      if (isTrunk || lastAct >= recentCut) {
        this.hotRoutes.add(id);
      }
      if (!this.routeHealth.has(id)) {
        this.routeHealth.set(id, {
          routeParentId: id,
          routeNo: rNo,
          tier: this.hotRoutes.has(id) ? 'hot' : 'cold',
          pollCount: 0,
          successCount: 0,
          errorCount: 0,
          lastPolledAt: 0,
          lastSuccessAt: 0,
          lastBusSeenAt: lastAct,
          lastBusCount: 0,
          genuinelyNewFixCount: 0,
          staleVehiclesCount: 0,
          nextDueAt: this.hotRoutes.has(id) ? now + (isTrunk ? 0 : 3000) : now + 15000,
          skippedReason: null,
        });
      }
    }

    // Prioritize hot routes sorted by recent activity, followed by remaining
    ids.sort((a, b) => {
      const aSeed = seedSet.has((routeStore.routes.get(a)?.routeNo || '').toUpperCase()) ? 1 : 0;
      const bSeed = seedSet.has((routeStore.routes.get(b)?.routeNo || '').toUpperCase()) ? 1 : 0;
      if (aSeed !== bSeed) return bSeed - aSeed;
      return (this.routeLastActive.get(b) || 0) - (this.routeLastActive.get(a) || 0);
    });
    this.allParentRoutes = ids;
  }

  async refreshGetAllRouteList(): Promise<number> {
    try {
      const rows = await this.client.getAllRouteList();
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      this.catalogueAllRoutesCount = rows.length;

      const missingBaseNames = new Set<string>();
      for (const r of rows) {
        const dirRouteId = Number(r?.routeid || 0);
        const rawRouteNo = String(r?.routeno || '').trim();
        const isDown = /\sDOWN$/i.test(rawRouteNo);
        const isUp = /\sUP$/i.test(rawRouteNo);
        const baseNo = rawRouteNo.replace(/\s+(UP|DOWN)$/i, '').trim();
        const dir: 'UP' | 'DOWN' = isDown ? 'DOWN' : 'UP';

        if (!baseNo) continue;
        const matches = routeStore.routesByNo.get(baseNo.toUpperCase());
        if (matches && matches.size > 0 && dirRouteId > 0) {
          if (matches.size === 1) {
            const pid = Number(Array.from(matches)[0]);
            if (pid > 0) {
              this.dirRouteToParent.set(dirRouteId, { parentId: pid, dir });
              geometryStore.registerParentDirection(pid, isUp ? dirRouteId : 0, isDown ? dirRouteId : 0);
            }
          }
        } else {
          missingBaseNames.add(baseNo);
        }
      }

      // Discover up to 25 missing trunk/popular routes via SearchRoute_v2 without hammering BMTC
      let discovered = 0;
      for (const name of missingBaseNames) {
        if (discovered >= 25 || !this.running || this.client.killed) break;
        if (!/^(500|V-|KIA-|335|365|201|G-|MF-|213)/.test(name.toUpperCase())) continue;
        try {
          const found = await this.client.searchRoute(name);
          for (const item of found) {
            const pid = Number(item?.routeparentid || 0);
            const rno = String(item?.routeno || '').trim();
            if (pid > 0 && rno) {
              routeStore.addRoute(pid, rno, '');
              this.hotRoutes.add(pid);
              discovered++;
            }
          }
        } catch {}
      }
      if (discovered > 0) {
        this.syncRoutesFromStore();
      }
      return rows.length;
    } catch {
      return 0;
    }
  }

  recordViewportRoutes(parentIds: number[]): void {
    const now = Date.now();
    const exp = now + 90_000;
    for (const pid of parentIds) {
      if (!pid) continue;
      this.viewportRoutes.set(pid, exp);
      const rh = this.routeHealth.get(pid);
      if (rh) {
        rh.tier = 'viewport';
        if (rh.nextDueAt > now + 3000) {
          rh.nextDueAt = now;
        }
      }
    }
    for (const [k, v] of this.viewportRoutes.entries()) {
      if (v < now) {
        this.viewportRoutes.delete(k);
        const rh = this.routeHealth.get(k);
        if (rh && rh.tier === 'viewport') {
          rh.tier = this.hotRoutes.has(k) ? 'hot' : 'cold';
        }
      }
    }
  }

  resolveRouteParentForVehicle(routeNo: string, dirRouteId: number, lat: number, lng: number): { routeParentId: number; direction?: 'UP' | 'DOWN' } {
    if (dirRouteId > 0) {
      const mapped = this.dirRouteToParent.get(dirRouteId);
      if (mapped) return { routeParentId: mapped.parentId, direction: mapped.dir };
    }
    const clean = String(routeNo || '').replace(/\s+(UP|DOWN)$/i, '').trim().toUpperCase();
    const dirHint: 'UP' | 'DOWN' | undefined = /\sDOWN$/i.test(routeNo) ? 'DOWN' : (/\sUP$/i.test(routeNo) ? 'UP' : undefined);
    const matches = clean ? routeStore.routesByNo.get(clean) : undefined;
    if (!matches || matches.size === 0) return { routeParentId: 0, direction: dirHint };
    if (matches.size === 1) return { routeParentId: Number(Array.from(matches)[0]) || 0, direction: dirHint };

    let bestId = 0;
    let bestDist = Infinity;
    let bestDir: 'UP' | 'DOWN' = dirHint || 'UP';
    for (const pidStr of matches) {
      const pid = Number(pidStr);
      if (!pid) continue;
      for (const d of (dirHint ? [dirHint] : (['UP', 'DOWN'] as const))) {
        const p = geometryStore.project(pid, d, lat, lng, null);
        if (p.isSnapped && p.perpDist < bestDist) {
          bestDist = p.perpDist;
          bestId = pid;
          bestDir = d;
        }
      }
    }
    if (bestId > 0) return { routeParentId: bestId, direction: bestDir };
    return { routeParentId: Number(Array.from(matches)[0]) || 0, direction: dirHint };
  }

  private pickNextRoute(now: number): number | null {
    if (this.allParentRoutes.length === 0) return null;

    // Expire old viewport marks
    for (const [k, exp] of this.viewportRoutes) {
      if (exp < now) this.viewportRoutes.delete(k);
    }

    // Fair scheduling: every 4th request, guarantee forward movement on cold/all discovery sweep
    this.fairCounter = (this.fairCounter + 1) % 4;
    if (this.fairCounter === 0) {
      const n = this.allParentRoutes.length;
      for (let step = 0; step < Math.min(n, 200); step++) {
        const idx = (this.coldCursor + step) % n;
        const pid = this.allParentRoutes[idx];
        if (!this.inFlightRoutes.has(pid) && !this.viewportRoutes.has(pid)) {
          const rh = this.routeHealth.get(pid);
          if (!rh || rh.nextDueAt <= now || !this.hotRoutes.has(pid)) {
            this.coldCursor = (idx + 1) % n;
            return pid;
          }
        }
      }
      this.coldCursor = (this.coldCursor + 1) % n;
    }

    // Check due viewport routes first (most overdue first)
    let bestPid: number | null = null;
    let bestScore = Infinity;

    for (const pid of this.viewportRoutes.keys()) {
      if (this.inFlightRoutes.has(pid)) continue;
      const rh = this.routeHealth.get(pid);
      const due = rh ? rh.nextDueAt : 0;
      if (due <= now && due < bestScore) {
        bestScore = due;
        bestPid = pid;
      }
    }
    if (bestPid !== null) return bestPid;

    // Next check due hot routes
    for (const pid of this.hotRoutes) {
      if (this.inFlightRoutes.has(pid)) continue;
      const rh = this.routeHealth.get(pid);
      const due = rh ? rh.nextDueAt : 0;
      if (due <= now && due < bestScore) {
        bestScore = due;
        bestPid = pid;
      }
    }
    if (bestPid !== null) return bestPid;

    // Otherwise advance cold discovery cursor
    const n = this.allParentRoutes.length;
    for (let step = 0; step < Math.min(n, 300); step++) {
      const idx = (this.coldCursor + step) % n;
      const pid = this.allParentRoutes[idx];
      if (!this.inFlightRoutes.has(pid)) {
        const rh = this.routeHealth.get(pid);
        if (!rh || rh.nextDueAt <= now) {
          this.coldCursor = (idx + 1) % n;
          return pid;
        }
      }
    }
    return null;
  }

  async pollRouteNow(routeParentId: number): Promise<BmtcParsedRouteResult | null> {
    if (!routeParentId || this.inFlightRoutes.has(routeParentId) || this.client.killed) return null;
    this.inFlightRoutes.add(routeParentId);
    this.totalPolls++;
    const routeMeta = routeStore.getRoute(routeParentId);
    const routeNo = routeMeta?.routeNo || '';

    let rh = this.routeHealth.get(routeParentId);
    if (!rh) {
      rh = {
        routeParentId,
        routeNo,
        tier: this.viewportRoutes.has(routeParentId) ? 'viewport' : (this.hotRoutes.has(routeParentId) ? 'hot' : 'cold'),
        pollCount: 0,
        successCount: 0,
        errorCount: 0,
        lastPolledAt: 0,
        lastSuccessAt: 0,
        lastBusSeenAt: 0,
        lastBusCount: 0,
        genuinelyNewFixCount: 0,
        staleVehiclesCount: 0,
        nextDueAt: 0,
        skippedReason: null,
      };
      this.routeHealth.set(routeParentId, rh);
    }
    rh.pollCount++;
    rh.lastPolledAt = Date.now();

    try {
      const raw = await this.client.searchByRouteDetails(routeParentId);
      const now = Date.now();
      const parsed = parseBmtcRouteDetails(routeParentId, raw, routeNo, now);
      busState.recordSourceRoutePoll('bmtc', 'bmtc_route', routeParentId, parsed.vehicles.length);

      this.successfulPolls++;
      rh.successCount++;
      rh.lastSuccessAt = now;
      rh.skippedReason = null;

      if (parsed.upRouteId) {
        this.dirRouteToParent.set(parsed.upRouteId, { parentId: routeParentId, dir: 'UP' });
      }
      if (parsed.downRouteId) {
        this.dirRouteToParent.set(parsed.downRouteId, { parentId: routeParentId, dir: 'DOWN' });
      }
      if (parsed.upRouteId || parsed.downRouteId) {
        geometryStore.registerParentDirection(routeParentId, parsed.upRouteId, parsed.downRouteId);
      }

      // Index stop sequences if missing from routeStore
      if ((parsed.upStops.length > 0 || parsed.downStops.length > 0) && !routeStore.routeStops.has(routeParentId)) {
        routeStore.indexRouteStops(routeParentId, parsed.upStops, parsed.downStops);
      }

      const returnedVids = new Set<number>();
      let newFixes = 0;
      let staleVehicles = 0;

      for (const rec of parsed.vehicles) {
        if (rec.bmtcVehicleId) returnedVids.add(rec.bmtcVehicleId);
        if ((now - rec.fixTs) > CONFIG.LIVE_MAX_AGE_SEC * 1000) staleVehicles++;
        const accepted = this.onRecord(rec, parsed.routeNo || routeNo);
        this.vehiclesIngested++;
        if (accepted) newFixes++;
      }

      busState.markRoutePolled(routeParentId, returnedVids);

      const hadBuses = parsed.vehicles.length > 0;
      if (hadBuses) {
        if (rh.lastBusSeenAt === 0) this.activeDiscoveryRoutesSeen++;
        rh.lastBusSeenAt = now;
        this.routeLastActive.set(routeParentId, now);
        this.hotRoutes.add(routeParentId);
      } else {
        this.emptyResponses++;
        // Demote from hot only if empty for > 20 min and not a viewport route
        if (!this.viewportRoutes.has(routeParentId) && (now - rh.lastBusSeenAt) > 20 * 60_000 && rh.successCount >= 3) {
          this.hotRoutes.delete(routeParentId);
        }
      }

      rh.lastBusCount = parsed.vehicles.length;
      rh.genuinelyNewFixCount += newFixes;
      rh.staleVehiclesCount = staleVehicles;
      this.genuinelyNewFixes += newFixes;

      if (!this.initialWarmupDone && this.vehiclesIngested >= 50) {
        this.initialWarmupDone = true;
      }

      const isVp = this.viewportRoutes.has(routeParentId);
      const isHot = this.hotRoutes.has(routeParentId);
      rh.tier = isVp ? 'viewport' : (isHot ? 'hot' : 'cold');

      const intervalMs = isVp
        ? CONFIG.BMTC_VIEWPORT_INTERVAL_SEC * 1000
        : (isHot
            ? CONFIG.BMTC_HOT_INTERVAL_SEC * 1000
            : CONFIG.BMTC_DISCOVERY_INTERVAL_SEC * 1000);
      rh.nextDueAt = now + intervalMs;
      return parsed;
    } catch (err: any) {
      const now = Date.now();
      rh.errorCount++;
      rh.skippedReason = err?.message || 'poll_error';
      rh.nextDueAt = now + (this.viewportRoutes.has(routeParentId) ? 20_000 : 60_000);
      return null;
    } finally {
      this.inFlightRoutes.delete(routeParentId);
    }
  }

  async pollVehicleNow(bmtcVehicleId: number): Promise<NormalizedVehicleRecord | null> {
    if (!bmtcVehicleId || this.inFlightVehicles.has(bmtcVehicleId) || this.client.killed) return null;
    this.inFlightVehicles.add(bmtcVehicleId);
    this.vehiclePollsTotal++;
    const now = Date.now();
    this.vehicleLastPolled.set(bmtcVehicleId, now);
    try {
      const raw = await this.client.getVehicleTripDetails(bmtcVehicleId);
      const rec = parseBmtcVehicleTripDetails(
        bmtcVehicleId,
        raw,
        (rn, drid, lat, lng) => this.resolveRouteParentForVehicle(rn, drid, lat, lng),
        this.lastVehicleCoords,
        Date.now()
      );
      if (rec) {
        const ok = this.onRecord(rec, rec.routeNo || '');
        if (ok) this.vehiclePollsNewFix++;
      }
      return rec;
    } catch {
      return null;
    } finally {
      this.inFlightVehicles.delete(bmtcVehicleId);
    }
  }

  async getCachedRoutePoints(routeId: number): Promise<[number, number][]> {
    if (!routeId) return [];
    const cached = this.routePointsCache.get(routeId);
    if (cached && (Date.now() - cached.ts) < 24 * 3600_000) {
      return cached.points;
    }
    try {
      const raw = await this.client.getRoutePoints(routeId);
      const pts: [number, number][] = [];
      for (const p of raw) {
        const lat = Number(p?.latitude);
        const lng = Number(p?.longitude);
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) {
          pts.push([lat, lng]);
        }
      }
      if (pts.length >= 2) {
        this.routePointsCache.set(routeId, { ts: Date.now(), points: pts });
        if (this.routePointsCache.size > 1500) {
          this.routePointsCache.delete(this.routePointsCache.keys().next().value!);
        }
      }
      return pts;
    } catch {
      return [];
    }
  }

  async getCachedPathDetails(fromStationId: number, toStationId: number, tripId: number): Promise<any[]> {
    if (!fromStationId || !toStationId || !tripId) return [];
    const cached = this.pathDetailsCache.get(tripId);
    if (cached && (Date.now() - cached.ts) < 1800_000) {
      return cached.stops;
    }
    try {
      const stops = await this.client.getPathDetails(fromStationId, toStationId, tripId);
      if (stops.length > 0) {
        this.pathDetailsCache.set(tripId, { ts: Date.now(), stops });
        if (this.pathDetailsCache.size > 500) {
          this.pathDetailsCache.delete(this.pathDetailsCache.keys().next().value!);
        }
      }
      return stops;
    } catch {
      return [];
    }
  }

  private async workerLoop(): Promise<void> {
    while (this.running) {
      if (this.client.killed || this.client.circuitState === 'OPEN') {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      const nextPid = this.pickNextRoute(Date.now());
      if (!nextPid) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      await this.pollRouteNow(nextPid);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private scheduleVehicleEnrichment(): void {
    const run = async () => {
      if (!this.running) return;
      try {
        if (!this.client.killed && CONFIG.BMTC_VEHICLE_POLL_ENABLED && this.client.circuitState === 'CLOSED') {
          const now = Date.now();
          const minRePollMs = CONFIG.BMTC_VEHICLE_POLL_INTERVAL_SEC * 1000;
          const candidates: { bvid: number; ageSec: number; onVp: boolean }[] = [];
          const missingPlateCandidates: { slot: number; plate: string; ageSec: number }[] = [];

          for (const slot of busState.idToSlot.values()) {
            if (busState.isCached[slot] === 1) continue;
            const ageSec = (now - busState.fixTs[slot]) / 1000;
            const onVp = this.viewportRoutes.has(busState.routeParentId[slot]);
            const needsPoll = (onVp && ageSec >= 5) || (ageSec >= 10 && ageSec <= CONFIG.DELAYED_MAX_AGE_SEC);
            if (!needsPoll) continue;

            const plate = String(busState.plates[slot] || '').trim().toUpperCase().replace(/[\s-]+/g, '');
            let bvid = busState.bmtcVehicleIds[slot];
            if (!bvid && plate.length >= 6) {
              bvid = busState.plateToBmtcVehicleId.get(plate) || 0;
              if (bvid > 0) busState.bmtcVehicleIds[slot] = bvid;
            }
            if (!bvid) {
              if (/^[A-Z]{2}\d{1,2}[A-Z0-9]{1,6}$/.test(plate)) {
                const missUntil = this.missingPlateUntil.get(plate) || 0;
                if (now >= missUntil) {
                  missingPlateCandidates.push({ slot, plate, ageSec });
                }
              }
              continue;
            }
            const lastVp = this.vehicleLastPolled.get(bvid) || 0;
            if ((now - lastVp) < minRePollMs) continue;
            candidates.push({ bvid, ageSec, onVp });
          }

          // Resolve up to 4 Chalo-only aging vehicles per cycle to BMTC vehicleIds
          if (missingPlateCandidates.length > 0) {
            missingPlateCandidates.sort((a, b) => a.ageSec - b.ageSec);
            for (const mc of missingPlateCandidates.slice(0, 4)) {
              if (!this.running || this.client.killed) break;
              try {
                const list = await this.client.listVehicles(mc.plate);
                let resolved = 0;
                for (const item of list) {
                  const reg = String(item?.vehicleregno || '').trim().toUpperCase().replace(/[\s-]+/g, '');
                  const vid = Number(item?.vehicleid || 0);
                  if (reg && vid > 0) {
                    busState.registerBmtcPlateMapping(reg, vid);
                    if (reg === mc.plate) resolved = vid;
                  }
                }
                if (!resolved && list[0]?.vehicleid) resolved = Number(list[0].vehicleid) || 0;
                if (resolved > 0) {
                  busState.bmtcVehicleIds[mc.slot] = resolved;
                  candidates.push({ bvid: resolved, ageSec: mc.ageSec, onVp: this.viewportRoutes.has(busState.routeParentId[mc.slot]) });
                } else {
                  this.missingPlateUntil.set(mc.plate, now + 30 * 60_000);
                }
              } catch {}
            }
          }

          // Prioritize viewport buses first, then active moving buses (<=180s), then aging/parked buses
          candidates.sort((a, b) => {
            if (a.onVp !== b.onVp) return a.onVp ? -1 : 1;
            const aRecent = a.ageSec <= 180 ? 0 : 1;
            const bRecent = b.ageSec <= 180 ? 0 : 1;
            if (aRecent !== bRecent) return aRecent - bRecent;
            return b.ageSec - a.ageSec;
          });
          const batch = candidates.slice(0, 30);
          for (let i = 0; i < batch.length; i += 6) {
            if (!this.running || this.client.killed) break;
            await Promise.allSettled(batch.slice(i, i + 6).map(c => this.pollVehicleNow(c.bvid)));
          }
        }
      } catch {} finally {
        if (this.running) {
          this.vehiclePollTimer = setTimeout(run, 2000);
        }
      }
    };
    this.vehiclePollTimer = setTimeout(run, 5000);
  }

  private saveRouteLastActive(): void {
    try {
      const obj: Record<string, number> = {};
      const cut = Date.now() - 24 * 3600_000;
      for (const [k, v] of this.routeLastActive.entries()) {
        if (v >= cut) obj[String(k)] = v;
      }
      fs.promises.writeFile(`${CONFIG.DATA_DIR}/route_last_active.json`, JSON.stringify(obj)).catch(() => {});
    } catch {}
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.bootTs = Date.now();
    this.loadInitialCatalogue();

    // Non-blocking background sync with BMTC /GetAllRouteList
    this.refreshGetAllRouteList().catch(() => {});
    this.discoverySyncTimer = setInterval(() => {
      if (this.running && !this.client.killed) {
        this.refreshGetAllRouteList().catch(() => {});
      }
    }, 6 * 3600_000);

    const workers = Math.max(1, CONFIG.BMTC_CONCURRENCY);
    for (let i = 0; i < workers; i++) {
      setTimeout(() => {
        if (this.running) this.workerLoop().catch(() => {});
      }, i * 120);
    }

    this.scheduleVehicleEnrichment();
    this.saveTimer = setInterval(() => this.saveRouteLastActive(), 60_000);
  }

  stop(): void {
    this.running = false;
    if (this.vehiclePollTimer) { clearTimeout(this.vehiclePollTimer); this.vehiclePollTimer = null; }
    if (this.discoverySyncTimer) { clearInterval(this.discoverySyncTimer); this.discoverySyncTimer = null; }
    if (this.saveTimer) { clearInterval(this.saveTimer); this.saveTimer = null; }
    this.saveRouteLastActive();
  }

  getRouteHealth(routeParentId: number): BmtcRouteHealth | null {
    return this.routeHealth.get(routeParentId) || null;
  }

  getStats() {
    let staleRoutesCount = 0;
    let activeRoutesCount = 0;
    const now = Date.now();
    for (const rh of this.routeHealth.values()) {
      if (rh.lastBusCount > 0 && (now - rh.lastBusSeenAt) <= 900_000) activeRoutesCount++;
      if (rh.tier === 'hot' && rh.lastSuccessAt > 0 && (now - rh.lastSuccessAt) > 180_000) staleRoutesCount++;
    }
    return {
      running: this.running,
      totalParentRoutes: this.allParentRoutes.length,
      catalogueAllRoutesCount: this.catalogueAllRoutesCount,
      viewportRoutesCount: this.viewportRoutes.size,
      hotRoutesCount: this.hotRoutes.size,
      activeRoutesCount,
      staleRoutesCount,
      totalPolls: this.totalPolls,
      successfulPolls: this.successfulPolls,
      emptyResponses: this.emptyResponses,
      vehiclesIngested: this.vehiclesIngested,
      genuinelyNewFixes: this.genuinelyNewFixes,
      vehiclePollsTotal: this.vehiclePollsTotal,
      vehiclePollsNewFix: this.vehiclePollsNewFix,
      http: this.client.getDiagnostics(),
    };
  }
}
