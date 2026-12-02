import fs from 'fs';
import { CONFIG } from './config.js';

export interface CorridorData {
  lats: Float32Array;
  lngs: Float32Array;
  cumDist: Float32Array;
  totalDist: number;
  grid: Map<number, number[]>; // spatial cell -> segment indices
}

export interface StopS {
  id: number;
  name: string;
  lat: number;
  lng: number;
  s: number;
}

export interface ProjectionResult {
  lat: number;
  lng: number;
  s: number;
  perpDist: number;
  isSnapped: boolean;
  angleDiff?: number;
  lookahead: [number, number][];
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function cellKey(lat: number, lng: number): number {
  const iy = Math.floor(lat * 100);
  const ix = Math.floor(lng * 100);
  return (iy << 16) ^ ix;
}

function buildCorridor(flatInts: number[]): CorridorData {
  const n = Math.floor(flatInts.length / 2);
  const lats = new Float32Array(n);
  const lngs = new Float32Array(n);
  const cumDist = new Float32Array(n);
  const grid = new Map<number, number[]>();

  for (let i = 0; i < n; i++) {
    lats[i] = flatInts[i * 2] / 1e5;
    lngs[i] = flatInts[i * 2 + 1] / 1e5;
    if (i > 0) {
      cumDist[i] = cumDist[i - 1] + haversineMeters(lats[i - 1], lngs[i - 1], lats[i], lngs[i]);
      const midLat = (lats[i - 1] + lats[i]) * 0.5;
      const midLng = (lngs[i - 1] + lngs[i]) * 0.5;
      const k = cellKey(midLat, midLng);
      let list = grid.get(k);
      if (!list) { list = []; grid.set(k, list); }
      list.push(i - 1);
    }
  }
  return { lats, lngs, cumDist, totalDist: n > 0 ? cumDist[n - 1] : 0, grid };
}

export class GeometryStore {
  private corridors = new Map<string, CorridorData>();
  private parentDirs = new Map<number, { upKey?: string; downKey?: string; upStops?: StopS[]; downStops?: StopS[] }>();
  private onDemandKeys: string[] = [];
  public loadedCount = 0;

  setOnDemandCorridor(parentId: number, dir: 'UP' | 'DOWN', points: [number, number][], stops: StopS[] = []): void {
    if (!Array.isArray(points) || points.length < 2) return;
    const key = dir === 'DOWN' ? `od_dn_${parentId}` : `od_up_${parentId}`;
    const flat: number[] = [];
    for (const pt of points) {
      const lat = Number(pt[0]), lng = Number(pt[1]);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        flat.push(Math.round(lat * 1e5), Math.round(lng * 1e5));
      }
    }
    if (flat.length < 4) return;
    if (!this.corridors.has(key)) {
      this.onDemandKeys.push(key);
      if (this.onDemandKeys.length > 500) {
        const oldest = this.onDemandKeys.shift()!;
        this.corridors.delete(oldest);
      }
    }
    this.corridors.set(key, buildCorridor(flat));
    const cur = this.parentDirs.get(parentId) || {};
    if (dir === 'DOWN') {
      cur.downKey = key;
      if (stops.length) cur.downStops = stops;
    } else {
      cur.upKey = key;
      if (stops.length) cur.upStops = stops;
    }
    this.parentDirs.set(parentId, cur);
  }

  load(): void {
    const t0 = Date.now();
    if (!fs.existsSync(CONFIG.GEOM_BUNDLE_FILE)) {
      console.warn(`[GeometryStore] ${CONFIG.GEOM_BUNDLE_FILE} not found; run build:geom`);
      return;
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG.GEOM_BUNDLE_FILE, 'utf8'));
    for (const [k, flat] of Object.entries(raw.dirPolys || {})) {
      if (Array.isArray(flat) && flat.length >= 4) {
        this.corridors.set(k, buildCorridor(flat as number[]));
      }
    }
    for (const [pidStr, meta] of Object.entries<any>(raw.parentMeta || {})) {
      const pid = Number(pidStr);
      const upKey = meta.upRouteId ? String(meta.upRouteId) : (this.corridors.has(`p_up_${pid}`) ? `p_up_${pid}` : undefined);
      const downKey = meta.downRouteId ? String(meta.downRouteId) : (this.corridors.has(`p_dn_${pid}`) ? `p_dn_${pid}` : undefined);
      this.parentDirs.set(pid, {
        upKey: upKey && this.corridors.has(upKey) ? upKey : undefined,
        downKey: downKey && this.corridors.has(downKey) ? downKey : undefined,
        upStops: meta.upStopS,
        downStops: meta.downStopS
      });
    }
    this.loadedCount = this.corridors.size;
    console.log(`[GeometryStore] Loaded ${this.loadedCount} compact corridors in ${Date.now() - t0}ms`);
  }

  registerParentDirection(parentId: number, upRouteId: number, downRouteId: number): void {
    const cur = this.parentDirs.get(parentId) || {};
    if (upRouteId && this.corridors.has(String(upRouteId))) cur.upKey = String(upRouteId);
    if (downRouteId && this.corridors.has(String(downRouteId))) cur.downKey = String(downRouteId);
    this.parentDirs.set(parentId, cur);
  }

  getCorridor(parentId: number, direction: 'UP' | 'DOWN'): CorridorData | null {
    const meta = this.parentDirs.get(parentId);
    if (!meta) return null;
    const key = direction === 'DOWN' ? (meta.downKey || meta.upKey) : (meta.upKey || meta.downKey);
    return key ? (this.corridors.get(key) || null) : null;
  }

  getStopsWithS(parentId: number, direction: 'UP' | 'DOWN'): StopS[] {
    const meta = this.parentDirs.get(parentId);
    if (!meta) return [];
    return (direction === 'DOWN' ? meta.downStops : meta.upStops) || [];
  }

  getClientGeom(parentId: number): { up: [number, number][] | null; down: [number, number][] | null } {
    const meta = this.parentDirs.get(parentId);
    const extract = (key?: string): [number, number][] | null => {
      const c = key ? this.corridors.get(key) : null;
      if (!c) return null;
      const pts: [number, number][] = [];
      for (let i = 0; i < c.lats.length; i++) {
        pts.push([Number(c.lats[i].toFixed(5)), Number(c.lngs[i].toFixed(5))]);
      }
      return pts;
    };
    return {
      up: extract(meta?.upKey),
      down: extract(meta?.downKey)
    };
  }

  project(parentId: number, direction: 'UP' | 'DOWN', lat: number, lng: number, prevS: number | null = null, headingDeg: number | null = null): ProjectionResult {
    const corr = this.getCorridor(parentId, direction);
    if (!corr || corr.lats.length < 2) {
      return { lat, lng, s: 0, perpDist: 999, isSnapped: false, lookahead: [] };
    }

    // Spatial grid candidate lookup (3x3 neighborhood around point)
    const iy = Math.floor(lat * 100);
    const ix = Math.floor(lng * 100);
    const candidates: number[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = corr.grid.get(((iy + dy) << 16) ^ (ix + dx));
        if (list) for (let j = 0; j < list.length; j++) candidates.push(list[j]);
      }
    }

    const nSegs = corr.lats.length - 1;
    const indices = candidates.length > 0 ? candidates : Array.from({ length: nSegs }, (_, i) => i);
    const cosLat = Math.cos(lat * Math.PI / 180);
    const hasHeading = headingDeg !== null && Number.isFinite(headingDeg);

    let bestScore = Infinity;
    let bestD = Infinity;
    let bestS = 0;
    let bestLat = lat;
    let bestLng = lng;
    let bestIdx = 0;
    let bestAngleDiff = 0;

    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      const aLat = corr.lats[i], aLng = corr.lngs[i];
      const bLat = corr.lats[i + 1], bLng = corr.lngs[i + 1];
      const ax = aLng * cosLat, ay = aLat;
      const bx = bLng * cosLat, by = bLat;
      const px = lng * cosLat, py = lat;
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const cLat = aLat + t * (bLat - aLat);
      const cLng = aLng + t * (bLng - aLng);
      const d = haversineMeters(lat, lng, cLat, cLng);
      const s = corr.cumDist[i] + t * (corr.cumDist[i + 1] - corr.cumDist[i]);
      let penalty = 0;
      if (prevS !== null) {
        const ds = s - prevS;
        if (ds < -150) penalty += 40; // backwards penalty on loops
        else if (ds > 2500) penalty += 30;
      }
      let angleDiff = 0;
      if (hasHeading && len2 > 1e-10) {
        const segBearing = ((Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360;
        angleDiff = Math.abs(((segBearing - headingDeg! + 540) % 360) - 180);
        if (angleDiff > 110) penalty += 45;
        else if (angleDiff > 75) penalty += 15;
      }
      if (d + penalty < bestScore) {
        bestScore = d + penalty;
        bestD = d;
        bestS = s;
        bestLat = cLat;
        bestLng = cLng;
        bestIdx = i;
        bestAngleDiff = angleDiff;
      }
    }

    const isSnapped = bestD <= 60 && !(hasHeading && bestD > 35 && bestAngleDiff > 125);
    const lookahead: [number, number][] = [];
    if (isSnapped) {
      for (let i = bestIdx + 1; i < Math.min(corr.lats.length, bestIdx + 8); i++) {
        lookahead.push([Number(corr.lats[i].toFixed(5)), Number(corr.lngs[i].toFixed(5))]);
      }
    }

    return {
      lat: isSnapped ? Number(bestLat.toFixed(5)) : lat,
      lng: isSnapped ? Number(bestLng.toFixed(5)) : lng,
      s: Math.round(bestS),
      perpDist: Math.round(bestD),
      isSnapped,
      angleDiff: hasHeading ? Math.round(bestAngleDiff) : 0,
      lookahead
    };
  }

  findRoutesInBbox(minLng: number, minLat: number, maxLng: number, maxLat: number, limit = 120): number[] {
    if (maxLat - minLat > 0.30 || maxLng - minLng > 0.35) return [];
    const iy0 = Math.floor(minLat * 100);
    const iy1 = Math.floor(maxLat * 100);
    const ix0 = Math.floor(minLng * 100);
    const ix1 = Math.floor(maxLng * 100);
    const cells: number[] = [];
    for (let iy = iy0; iy <= iy1; iy++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        cells.push((iy << 16) ^ ix);
      }
    }
    if (cells.length === 0 || cells.length > 400) return [];
    const matched: number[] = [];
    for (const [parentId, dirs] of this.parentDirs.entries()) {
      const up = dirs.upKey ? this.corridors.get(dirs.upKey) : undefined;
      const dn = dirs.downKey ? this.corridors.get(dirs.downKey) : undefined;
      let hit = false;
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if ((up && up.grid.has(c)) || (dn && dn.grid.has(c))) {
          hit = true;
          break;
        }
      }
      if (!hit && dirs.upStops) {
        for (let i = 0; i < dirs.upStops.length; i++) {
          const s = dirs.upStops[i];
          if (s.lat >= minLat && s.lat <= maxLat && s.lng >= minLng && s.lng <= maxLng) {
            hit = true;
            break;
          }
        }
      }
      if (!hit && dirs.downStops) {
        for (let i = 0; i < dirs.downStops.length; i++) {
          const s = dirs.downStops[i];
          if (s.lat >= minLat && s.lat <= maxLat && s.lng >= minLng && s.lng <= maxLng) {
            hit = true;
            break;
          }
        }
      }
      if (hit) {
        matched.push(parentId);
        if (matched.length >= limit) break;
      }
    }
    return matched;
  }
}

export const geometryStore = new GeometryStore();
