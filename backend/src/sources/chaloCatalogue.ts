import fs from 'fs';
import path from 'path';
import { CONFIG } from '../config.js';
import { geometryStore } from '../geometryStore.js';
import { routeStore } from '../../routeStore.js';
import { ChaloAutocompleteRoute, ChaloClient, ChaloStop } from './chaloClient.js';

export interface ChaloRouteMeta {
  routeId: string;
  routeName: string;
  agencyName: string;
  spf: string[];
  firstStop: string;
  lastStop: string;
  directionStop: string;
  stopSeq: string[];
  transportType: string;
}

export class ChaloCatalogue {
  public byRouteId = new Map<string, ChaloRouteMeta>();
  public byNormName = new Map<string, ChaloRouteMeta[]>();
  public stopsById = new Map<string, ChaloStop>();
  public routeDetailsCache = new Map<string, { fetchedAt: number; data: any }>();
  private directionCache = new Map<string, 'UP' | 'DOWN' | null>();
  public lastLoadedAt = 0;
  public lastStopsLoadedAt = 0;

  private readonly routeCacheFile = path.join(CONFIG.DATA_DIR, 'chalo_routes_cache.json');
  private readonly stopsCacheFile = path.join(CONFIG.DATA_DIR, 'chalo_stops_cache.json');

  constructor(private readonly client: ChaloClient) {}

  public normalizeRouteName(name: string): string {
    return String(name || '').trim().toUpperCase().replace(/\s+/g, ' ');
  }

  public stripDirectionSuffix(routeNo: string): string {
    return String(routeNo || '').replace(/\s+(UP|DOWN)$/i, '').trim().toUpperCase();
  }

  loadDiskCache(): void {
    try {
      if (fs.existsSync(this.routeCacheFile)) {
        const raw = JSON.parse(fs.readFileSync(this.routeCacheFile, 'utf8'));
        if (Array.isArray(raw?.routes) && raw.routes.length > 0) {
          this.indexRoutes(raw.routes);
          this.lastLoadedAt = Number(raw.ts || 0);
        }
      }
    } catch {}
    try {
      if (fs.existsSync(this.stopsCacheFile)) {
        const raw = JSON.parse(fs.readFileSync(this.stopsCacheFile, 'utf8'));
        if (Array.isArray(raw?.stops) && raw.stops.length > 0) {
          this.indexStops(raw.stops);
          this.lastStopsLoadedAt = Number(raw.ts || 0);
        }
      }
    } catch {}
  }

  async refreshRoutes(force = false): Promise<number> {
    if (!force && this.byRouteId.size > 0 && (Date.now() - this.lastLoadedAt) < 6 * 3600_000) {
      return this.byRouteId.size;
    }
    const list = await this.client.getRouteCatalogue(CONFIG.CHALO_CITY);
    if (list.length === 0) return this.byRouteId.size;

    this.indexRoutes(list);
    this.lastLoadedAt = Date.now();
    try {
      fs.writeFileSync(this.routeCacheFile, JSON.stringify({ ts: this.lastLoadedAt, routes: list }));
    } catch {}
    return this.byRouteId.size;
  }

  async refreshStops(force = false): Promise<number> {
    if (!force && this.stopsById.size > 0 && (Date.now() - this.lastStopsLoadedAt) < 24 * 3600_000) {
      return this.stopsById.size;
    }
    const list = await this.client.getStops(CONFIG.CHALO_CITY, 'bus');
    if (list.length === 0) return this.stopsById.size;

    this.indexStops(list);
    this.lastStopsLoadedAt = Date.now();
    try {
      fs.writeFileSync(this.stopsCacheFile, JSON.stringify({ ts: this.lastStopsLoadedAt, stops: list }));
    } catch {}
    return this.stopsById.size;
  }

  private indexRoutes(list: ChaloAutocompleteRoute[]): void {
    this.byRouteId.clear();
    this.byNormName.clear();

    for (const item of list) {
      const routeId = String(item?.route_id || '').trim();
      const routeName = String(item?.route_name || '').trim();
      if (!routeId || !routeName) continue;

      const meta: ChaloRouteMeta = {
        routeId,
        routeName,
        agencyName: String(item.agency_name || 'BMTC'),
        spf: Array.isArray(item.spf) ? item.spf.map(String) : [],
        firstStop: String(item.first_stop_name || ''),
        lastStop: String(item.last_stop_name || ''),
        directionStop: String(item.direction_stop_name || ''),
        stopSeq: Array.isArray(item.stop_seq) ? item.stop_seq.map(String) : [],
        transportType: String(item.transport_type || 'bus'),
      };
      this.byRouteId.set(routeId, meta);

      const norm = this.normalizeRouteName(routeName);
      let arr = this.byNormName.get(norm);
      if (!arr) {
        arr = [];
        this.byNormName.set(norm, arr);
      }
      arr.push(meta);

      const compact = norm.replace(/[\s-]+/g, '');
      if (compact !== norm) {
        let cArr = this.byNormName.get(compact);
        if (!cArr) {
          cArr = [];
          this.byNormName.set(compact, cArr);
        }
        cArr.push(meta);
      }
    }
  }

  private indexStops(list: ChaloStop[]): void {
    this.stopsById.clear();
    for (const st of list) {
      if (st?.stop_id) this.stopsById.set(String(st.stop_id), st);
    }
  }

  getAllRouteIds(): string[] {
    return Array.from(this.byRouteId.keys());
  }

  findRoutesByName(name: string): ChaloRouteMeta[] {
    const norm = this.normalizeRouteName(name);
    if (!norm) return [];
    return this.byNormName.get(norm) || this.byNormName.get(norm.replace(/[\s-]+/g, '')) || [];
  }

  /**
   * Resolves a Chalo route name + coordinate to the local geometry/routeStore parent ID
   * so existing corridor snapping, stop sequence, and route filtering work seamlessly.
   */
  resolveRouteParentId(routeName: string, lat: number, lng: number): { routeId: number; lowConfidence: boolean } {
    const clean = this.stripDirectionSuffix(routeName);
    if (!clean) return { routeId: 0, lowConfidence: false };
    const matches = routeStore.routesByNo?.get(clean);
    if (!matches || matches.size === 0) return { routeId: 0, lowConfidence: false };
    if (matches.size === 1) return { routeId: Number(Array.from(matches)[0]) || 0, lowConfidence: false };

    let bestId = 0;
    let bestDist = Infinity;
    for (const ridStr of matches) {
      const rid = Number(ridStr);
      if (!rid) continue;
      const pUp = geometryStore.project(rid, 'UP', lat, lng, null);
      if (pUp.isSnapped && pUp.perpDist < bestDist) {
        bestDist = pUp.perpDist;
        bestId = rid;
      }
      const pDown = geometryStore.project(rid, 'DOWN', lat, lng, null);
      if (pDown.isSnapped && pDown.perpDist < bestDist) {
        bestDist = pDown.perpDist;
        bestId = rid;
      }
    }
    if (bestId > 0) return { routeId: bestId, lowConfidence: bestDist > 120 };
    return { routeId: Number(Array.from(matches)[0]) || 0, lowConfidence: true };
  }

  /**
   * Resolves a Chalo directional route ID to BMTC 'UP' or 'DOWN' by comparing
   * its terminal stops (firstStop / lastStop) against routeStore.routeStops.
   */
  resolveRouteDirection(chaloRouteId: string, routeParentId: number): 'UP' | 'DOWN' | undefined {
    if (!chaloRouteId || !routeParentId) return undefined;
    const cacheKey = `${chaloRouteId}:${routeParentId}`;
    if (this.directionCache.has(cacheKey)) {
      return this.directionCache.get(cacheKey) || undefined;
    }

    const meta = this.byRouteId.get(chaloRouteId);
    const rs = routeStore.routeStops?.get(routeParentId);
    if (!meta || !rs) {
      this.directionCache.set(cacheKey, null);
      return undefined;
    }

    const norm = (s: string) => String(s || '')
      .toLowerCase()
      .replace(/\([^)]*\)/g, '')
      .replace(/\bbus\s*(station|stand)\b/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const match = (a: string, b: string) => Boolean(a && b && (a === b || a.includes(b) || b.includes(a)));

    const cFirst = norm(meta.firstStop || '');
    const cLast = norm(meta.lastStop || '');
    const upStops = Array.isArray(rs.up) ? rs.up : [];
    const downStops = Array.isArray(rs.down) ? rs.down : [];
    const upOrigin = upStops.length ? norm(upStops[0]?.name || '') : '';
    const upDest = upStops.length ? norm(upStops[upStops.length - 1]?.name || '') : '';
    const downOrigin = downStops.length ? norm(downStops[0]?.name || '') : upDest;
    const downDest = downStops.length ? norm(downStops[downStops.length - 1]?.name || '') : upOrigin;

    const hitsUp = match(cLast, upDest) || (match(cFirst, upOrigin) && !match(cLast, downDest));
    const hitsDown = match(cLast, downDest) || (match(cFirst, downOrigin) && !match(cLast, upDest));

    let res: 'UP' | 'DOWN' | null = null;
    if (hitsUp && !hitsDown) res = 'UP';
    else if (hitsDown && !hitsUp) res = 'DOWN';

    this.directionCache.set(cacheKey, res);
    return res || undefined;
  }

  /**
   * Infers serviceType string from Chalo route metadata (`spf` / `special_features`),
   * e.g. `["Vayu Vajra"]`, `["Vajra"]`, `["Ordinary"]`.
   */
  inferServiceType(chaloRouteId?: string): string {
    if (!chaloRouteId) return '';
    const meta = this.byRouteId.get(chaloRouteId);
    if (!meta || meta.spf.length === 0) return '';
    const joined = meta.spf.join(' ').toUpperCase();
    if (joined.includes('VAYU VAJRA') || joined.includes('VAJRA') || joined.includes('AC')) {
      return 'AC';
    }
    if (joined.includes('FEEDER') || joined.includes('MINI')) {
      return 'Feeder';
    }
    return '';
  }

  async getOrFetchRouteDetails(chaloRouteId: string): Promise<any | null> {
    const cached = this.routeDetailsCache.get(chaloRouteId);
    if (cached && (Date.now() - cached.fetchedAt) < 3600_000) {
      return cached.data;
    }
    const data = await this.client.getRouteDetails(chaloRouteId, CONFIG.CHALO_CITY);
    if (data) {
      this.routeDetailsCache.set(chaloRouteId, { fetchedAt: Date.now(), data });
      if (this.routeDetailsCache.size > 1000) {
        this.routeDetailsCache.delete(this.routeDetailsCache.keys().next().value!);
      }
    }
    return data;
  }
}
