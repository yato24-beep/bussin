import { bmtc } from './bmtcClient.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __rpsDir = path.dirname(fileURLToPath(import.meta.url));
const SHAPES_CACHE_FILE = path.join(__rpsDir, 'data', 'route_shapes_cache.json');
const PARENT_DIR_MAP_FILE = path.join(__rpsDir, 'data', 'parent_dir_map.json');

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * DEG_TO_RAD);

export function distanceMeters(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  return Math.hypot(dx, dy);
}

export function computeHeading(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  let deg = Math.atan2(dx, dy) * RAD_TO_DEG;
  if (deg < 0) deg += 360;
  return Math.round(deg);
}

export function shortestAngleDiff(a, b) {
  return ((a - b + 540) % 360) - 180;
}

/**
 * Ramer-Douglas-Peucker simplification with 2.5m tolerance (never coarser than 3m).
 */
function simplifyPolyline(points, toleranceMeters = 2.5) {
  if (!points || points.length <= 2) return points;

  function perpendicularDistance(p, a, b) {
    const ax = (a[1] - p[1]) * METERS_PER_LNG;
    const ay = (a[0] - p[0]) * METERS_PER_LAT;
    const bx = (b[1] - a[1]) * METERS_PER_LNG;
    const by = (b[0] - a[0]) * METERS_PER_LAT;
    const lenSq = bx * bx + by * by;
    if (lenSq === 0) return Math.hypot(ax, ay);
    const t = Math.max(0, Math.min(1, -(ax * bx + ay * by) / lenSq));
    return Math.hypot(ax + t * bx, ay + t * by);
  }

  function rdp(pts) {
    if (pts.length <= 2) return pts;
    let maxDist = 0;
    let index = 0;
    const start = pts[0];
    const end = pts[pts.length - 1];
    for (let i = 1; i < pts.length - 1; i++) {
      const d = perpendicularDistance(pts[i], start, end);
      if (d > maxDist) {
        maxDist = d;
        index = i;
      }
    }
    if (maxDist > toleranceMeters) {
      const left = rdp(pts.slice(0, index + 1));
      const right = rdp(pts.slice(index));
      return left.slice(0, left.length - 1).concat(right);
    }
    return [start, end];
  }

  return rdp(points);
}

function cleanAndDedupePoints(rawPoints) {
  if (!Array.isArray(rawPoints)) return { coords: [], gapCount: 0 };
  const coords = [];
  let gapCount = 0;
  for (const p of rawPoints) {
    const lat = Number(p.latitude ?? p.lat ?? p[0]);
    const lng = Number(p.longitude ?? p.lon ?? p.lng ?? p[1]);
    if (isNaN(lat) || isNaN(lng) || lat < 12.0 || lat > 14.0 || lng < 76.5 || lng > 78.5) continue;
    const prev = coords[coords.length - 1];
    if (prev) {
      if (prev[0] === lat && prev[1] === lng) continue; // Dedupe consecutive points
      if (distanceMeters(prev[0], prev[1], lat, lng) > 300) gapCount++;
    }
    coords.push([lat, lng]);
  }
  return { coords, gapCount };
}

class RoutePathService {
  constructor(maxCachedRoutes = 3000) {
    this.schemaVersion = 'v2';
    this.maxCachedRoutes = maxCachedRoutes;
    this.dirPathCache = new Map(); // "v2:dir:<routeId>" -> processedPath
    this.parentGeomCache = new Map(); // "v2:parent:<routeParentId>" -> { upPath, downPath, upRouteId, downRouteId }
    this.parentToDirIds = new Map(); // routeParentId -> { upRouteId, downRouteId }
    this.inFlightDir = new Map();
    this.inFlightParent = new Map();
    this.diskShapes = {};
    this._saveTimer = null;
    this.loadDiskShapes();
  }

  loadDiskShapes() {
    try {
      if (fs.existsSync(SHAPES_CACHE_FILE)) {
        this.diskShapes = JSON.parse(fs.readFileSync(SHAPES_CACHE_FILE, 'utf8')) || {};
        let preloaded = 0;
        for (const [idStr, pts] of Object.entries(this.diskShapes)) {
          if (preloaded >= this.maxCachedRoutes) break;
          if (Array.isArray(pts) && pts.length >= 2) {
            this.dirPathCache.set(`${this.schemaVersion}:dir:${Number(idStr)}`, this.buildProcessedPath(pts, 0));
            preloaded++;
          }
        }
        console.log(`[RoutePathService] Preloaded ${preloaded} polylines from route_shapes_cache.json.`);
      }
    } catch { this.diskShapes = {}; }
  }

  scheduleSaveDiskShapes() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        fs.writeFileSync(SHAPES_CACHE_FILE, JSON.stringify(this.diskShapes));
      } catch {}
    }, 5000);
  }

  purgeLegacyCaches() {
    for (const k of this.dirPathCache.keys()) {
      if (!String(k).startsWith(`${this.schemaVersion}:dir:`)) this.dirPathCache.delete(k);
    }
    for (const k of this.parentGeomCache.keys()) {
      if (!String(k).startsWith(`${this.schemaVersion}:parent:`)) this.parentGeomCache.delete(k);
    }
  }

  registerRouteDirections(routeParentId, upRouteId, downRouteId) {
    const pid = Number(routeParentId);
    if (!pid) return;
    const prev = this.parentToDirIds.get(pid);
    const up = Number(upRouteId) || 0;
    const down = Number(downRouteId) || 0;
    if (prev && prev.upRouteId === up && prev.downRouteId === down) return;
    this.parentToDirIds.set(pid, { upRouteId: up, downRouteId: down });
    this._scheduleSaveParentDirMap();
  }

  _scheduleSaveParentDirMap() {
    if (this._saveParentMapTimer) return;
    this._saveParentMapTimer = setTimeout(() => {
      this._saveParentMapTimer = null;
      try {
        const obj = {};
        for (const [k, v] of this.parentToDirIds.entries()) obj[k] = v;
        fs.promises.writeFile(PARENT_DIR_MAP_FILE, JSON.stringify(obj)).catch(() => {});
      } catch {}
    }, 10000);
  }

  preloadParentGeoms(routeStore, gtfsLookup) {
    try {
      if (fs.existsSync(PARENT_DIR_MAP_FILE)) {
        const raw = JSON.parse(fs.readFileSync(PARENT_DIR_MAP_FILE, 'utf8')) || {};
        for (const [k, v] of Object.entries(raw)) {
          const pid = Number(k);
          if (pid && v) this.parentToDirIds.set(pid, { upRouteId: Number(v.upRouteId) || 0, downRouteId: Number(v.downRouteId) || 0 });
        }
      }
    } catch {}

    let built = 0;
    // 1. Build from preloaded dirPathCache via parentToDirIds
    for (const [pid, dirs] of this.parentToDirIds.entries()) {
      const cacheKey = `${this.schemaVersion}:parent:${pid}`;
      if (this.parentGeomCache.has(cacheKey)) continue;
      let upPath = dirs.upRouteId ? this.dirPathCache.get(`${this.schemaVersion}:dir:${dirs.upRouteId}`) || null : null;
      let downPath = dirs.downRouteId ? this.dirPathCache.get(`${this.schemaVersion}:dir:${dirs.downRouteId}`) || null : null;
      if (!upPath && downPath) upPath = this.buildProcessedPath([...downPath.coords].reverse(), downPath.gapCount);
      if (!downPath && upPath) downPath = this.buildProcessedPath([...upPath.coords].reverse(), upPath.gapCount);
      if (upPath || downPath) {
        this.parentGeomCache.set(cacheKey, { upPath, downPath, upRouteId: dirs.upRouteId, downRouteId: dirs.downRouteId });
        built++;
      }
    }

    // 2. Fallback from routeStore.routeStops or GTFS stop sequences (zero upstream requests)
    if (routeStore?.routes) {
      for (const [pid, r] of routeStore.routes.entries()) {
        const cacheKey = `${this.schemaVersion}:parent:${pid}`;
        if (this.parentGeomCache.has(cacheKey)) continue;
        const rs = routeStore.routeStops?.get(pid);
        let upCoords = rs?.up?.length >= 2 ? rs.up.map(s => [Number(s.lat), Number(s.lng)]).filter(([a, b]) => a && b) : null;
        let downCoords = rs?.down?.length >= 2 ? rs.down.map(s => [Number(s.lat), Number(s.lng)]).filter(([a, b]) => a && b) : null;
        if ((!upCoords || upCoords.length < 2) && gtfsLookup?.getRouteStopsByNo && r.routeNo) {
          const gStops = gtfsLookup.getRouteStopsByNo(r.routeNo);
          if (Array.isArray(gStops) && gStops.length >= 2) {
            upCoords = gStops.map(s => [Number(s.lat), Number(s.lng)]).filter(([a, b]) => a && b);
          }
        }
        if (upCoords && upCoords.length >= 2) {
          const upPath = this.buildProcessedPath(upCoords, 0);
          const downPath = (downCoords && downCoords.length >= 2)
            ? this.buildProcessedPath(downCoords, 0)
            : this.buildProcessedPath([...upCoords].reverse(), 0);
          this.parentGeomCache.set(cacheKey, { upPath, downPath, upRouteId: 0, downRouteId: 0 });
          built++;
        }
      }
    }
    console.log(`[RoutePathService] Prebuilt ${built} parent geometries in parentGeomCache (total=${this.parentGeomCache.size}).`);
  }

  async getDirectionalPath(dirRouteId, fallbackCoords = null) {
    const id = Number(dirRouteId);
    if (!id) return null;
    const cacheKey = `${this.schemaVersion}:dir:${id}`;

    if (this.dirPathCache.has(cacheKey)) {
      const entry = this.dirPathCache.get(cacheKey);
      this.dirPathCache.delete(cacheKey);
      this.dirPathCache.set(cacheKey, entry);
      return entry;
    }

    if (this.inFlightDir.has(cacheKey)) return this.inFlightDir.get(cacheKey);

    const promise = (async () => {
      try {
        if (this.diskShapes[id] && Array.isArray(this.diskShapes[id]) && this.diskShapes[id].length >= 2) {
          const processed = this.buildProcessedPath(this.diskShapes[id], 0);
          this.dirPathCache.set(cacheKey, processed);
          return processed;
        }

        let rawPoints = null;
        try {
          rawPoints = await bmtc.getRoutePoints(id);
        } catch {}

        let { coords, gapCount } = cleanAndDedupePoints(rawPoints);
        if ((coords.length < 2 || gapCount > 0) && Array.isArray(fallbackCoords) && fallbackCoords.length >= 2) {
          // Try free OSRM driving route snap over sampled stops when BMTC RoutePoints is missing/gapped
          try {
            const step = Math.max(1, Math.floor(fallbackCoords.length / 18));
            const sampled = fallbackCoords.filter((_, i) => i % step === 0 || i === fallbackCoords.length - 1);
            const coordStr = sampled.map(p => `${p[1].toFixed(5)},${p[0].toFixed(5)}`).join(';');
            const osrmRes = await fetch(`https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`, {
              headers: { 'User-Agent': 'bussin-bmtc-radar/2.0 (https://github.com/bmtcsite)' },
              signal: AbortSignal.timeout(4000)
            });
            if (osrmRes.ok) {
              const osrmJson = await osrmRes.json();
              const geomCoords = osrmJson?.routes?.[0]?.geometry?.coordinates;
              if (Array.isArray(geomCoords) && geomCoords.length >= 2) {
                coords = geomCoords.map(([lng, lat]) => [lat, lng]);
                gapCount = 0;
              }
            }
          } catch {}
          if (coords.length < 2) {
            ({ coords, gapCount } = cleanAndDedupePoints(fallbackCoords));
          }
        }
        if (coords.length < 2) return null;

        const simplified = simplifyPolyline(coords, 2.5);
        this.diskShapes[id] = simplified;
        this.scheduleSaveDiskShapes();
        const processed = this.buildProcessedPath(simplified, gapCount);

        if (this.dirPathCache.size >= this.maxCachedRoutes) {
          const oldest = this.dirPathCache.keys().next().value;
          this.dirPathCache.delete(oldest);
        }
        this.dirPathCache.set(cacheKey, processed);
        return processed;
      } catch {
        return null;
      } finally {
        this.inFlightDir.delete(cacheKey);
      }
    })();

    this.inFlightDir.set(cacheKey, promise);
    return promise;
  }

  /**
   * Resolves both UP and DOWN directional polylines for a routeParentId (never passes routeparentid to RoutePoints!)
   */
  async getPath(routeParentId, fallbackUpCoords = null, fallbackDownCoords = null) {
    const pid = Number(routeParentId);
    if (!pid) return null;
    const cacheKey = `${this.schemaVersion}:parent:${pid}`;

    if (this.parentGeomCache.has(cacheKey)) {
      const entry = this.parentGeomCache.get(cacheKey);
      this.parentGeomCache.delete(cacheKey);
      this.parentGeomCache.set(cacheKey, entry);
      return entry;
    }

    if (this.inFlightParent.has(cacheKey)) return this.inFlightParent.get(cacheKey);

    const promise = (async () => {
      try {
        let dirs = this.parentToDirIds.get(pid);
        if (!dirs || (!dirs.upRouteId && !dirs.downRouteId)) {
          try {
            const details = await bmtc.getRouteDetails(pid, 0);
            const upId = details?.up?.data?.[0]?.routeid ? Number(details.up.data[0].routeid) : 0;
            const downId = details?.down?.data?.[0]?.routeid ? Number(details.down.data[0].routeid) : 0;
            if (upId || downId) {
              this.registerRouteDirections(pid, upId, downId);
              dirs = { upRouteId: upId, downRouteId: downId };
            }
          } catch {}
        }

        const upId = dirs?.upRouteId || 0;
        const downId = dirs?.downRouteId || 0;

        let upPath = upId ? await this.getDirectionalPath(upId, fallbackUpCoords) : null;
        let downPath = downId ? await this.getDirectionalPath(downId, fallbackDownCoords) : null;

        if (!upPath && downPath) {
          upPath = this.buildProcessedPath([...downPath.coords].reverse(), downPath.gapCount);
        }
        if (!downPath && upPath) {
          downPath = this.buildProcessedPath([...upPath.coords].reverse(), upPath.gapCount);
        }
        if (!upPath && !downPath) return null;

        const result = { upPath, downPath, upRouteId: upId, downRouteId: downId };
        if (this.parentGeomCache.size >= 4000) {
          const oldest = this.parentGeomCache.keys().next().value;
          this.parentGeomCache.delete(oldest);
        }
        this.parentGeomCache.set(cacheKey, result);
        return result;
      } finally {
        this.inFlightParent.delete(cacheKey);
      }
    })();

    this.inFlightParent.set(cacheKey, promise);
    return promise;
  }

  buildProcessedPath(coords, gapCount = 0) {
    const n = coords.length;
    const cumDist = new Float64Array(n);
    const gapSegs = new Set();
    let total = 0;
    cumDist[0] = 0;

    for (let i = 0; i < n - 1; i++) {
      const d = distanceMeters(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
      if (d > 100) gapSegs.add(i);
      total += d;
      cumDist[i + 1] = total;
    }

    return {
      coords,
      cumDist: Array.from(cumDist),
      totalDist: total,
      gapCount,
      gapSegs
    };
  }

  projectToCorridor(path, lat, lng, prevS = null) {
    if (!path || !path.coords || path.coords.length < 2) return null;
    const { coords, cumDist, totalDist } = path;
    const n = coords.length;

    let windowMin = 0;
    let windowMax = totalDist;
    if (prevS !== null && prevS >= 0 && prevS <= totalDist) {
      windowMin = Math.max(0, prevS - 60);
      windowMax = Math.min(totalDist, prevS + 2500);
    }

    let bestDistSq = Infinity;
    let bestSnapLat = lat;
    let bestSnapLng = lng;
    let bestSegIdx = 0;
    let bestS = 0;

    for (let i = 0; i < n - 1; i++) {
      const segStartDist = cumDist[i];
      const segEndDist = cumDist[i + 1];
      if (segEndDist < windowMin || segStartDist > windowMax) continue;

      const pA = coords[i];
      const pB = coords[i + 1];
      const dy = (pB[0] - pA[0]) * METERS_PER_LAT;
      const dx = (pB[1] - pA[1]) * METERS_PER_LNG;
      const segLenSq = dx * dx + dy * dy;
      if (segLenSq === 0) continue;

      const py = (lat - pA[0]) * METERS_PER_LAT;
      const px = (lng - pA[1]) * METERS_PER_LNG;
      const t = Math.max(0, Math.min(1, (px * dx + py * dy) / segLenSq));
      const projLat = pA[0] + t * (pB[0] - pA[0]);
      const projLng = pA[1] + t * (pB[1] - pA[1]);

      const distErrY = (lat - projLat) * METERS_PER_LAT;
      const distErrX = (lng - projLng) * METERS_PER_LNG;
      const distErrSq = distErrX * distErrX + distErrY * distErrY;

      if (distErrSq < bestDistSq) {
        bestDistSq = distErrSq;
        bestSnapLat = projLat;
        bestSnapLng = projLng;
        bestSegIdx = i;
        bestS = segStartDist + t * (segEndDist - segStartDist);
      }
    }

    if (!isFinite(bestDistSq)) return null;
    const perpDist = Math.sqrt(bestDistSq);
    const pA = coords[bestSegIdx];
    const pB = coords[bestSegIdx + 1] || pA;
    const heading = computeHeading(pA[0], pA[1], pB[0], pB[1]);

    return { snapLat: bestSnapLat, snapLng: bestSnapLng, s: bestS, perpDist, heading, segIdx: bestSegIdx };
  }

  /**
   * Projects bus GPS position onto its route polyline with heading (>90 deg) & 50m plausibility gate.
   */
  async projectBus({ routeParentId, routeId, direction = 'UP', lat, lng, prevDist = null, rawHeading = 0, fallbackCoords = null }) {
    const pid = Number(routeParentId) || Number(routeId);
    const paths = await this.getPath(pid, fallbackCoords, null);
    if (!paths) {
      return {
        isVerified: false,
        isOffRoute: true,
        isSnapped: false,
        lat,
        lng,
        heading: rawHeading,
        s: 0,
        perpDist: 999,
        direction,
        lookahead: []
      };
    }

    const primaryDir = direction === 'DOWN' ? 'DOWN' : 'UP';
    const primaryPath = primaryDir === 'DOWN' ? paths.downPath : paths.upPath;
    const altDir = primaryDir === 'UP' ? 'DOWN' : 'UP';
    const altPath = altDir === 'DOWN' ? paths.downPath : paths.upPath;

    let proj = this.projectToCorridor(primaryPath, lat, lng, prevDist);
    let resolvedDir = primaryDir;

    const headingDisagrees = (p) => rawHeading > 0 && p && Math.abs(shortestAngleDiff(p.heading, rawHeading)) > 90;

    // Retry opposite direction if > 50m or heading disagrees by > 90 deg
    if (!proj || proj.perpDist > 50 || headingDisagrees(proj)) {
      const altProj = this.projectToCorridor(altPath, lat, lng, null);
      if (altProj && altProj.perpDist <= 50 && !headingDisagrees(altProj)) {
        proj = altProj;
        resolvedDir = altDir;
      }
    }

    // Plausibility gate: verified ONLY if within 50m of assigned route's polyline
    if (!proj || proj.perpDist > 50) {
      return {
        isVerified: false,
        isOffRoute: true,
        isSnapped: false,
        lat,
        lng,
        heading: rawHeading,
        s: 0,
        perpDist: proj ? Math.round(proj.perpDist) : 999,
        direction: resolvedDir,
        lookahead: []
      };
    }

    const activePath = resolvedDir === 'DOWN' ? paths.downPath : paths.upPath;
    // Mark bus unverified if its snapped segment is inside a >100m geometry gap
    if (activePath.gapSegs && activePath.gapSegs.has(proj.segIdx)) {
      return {
        isVerified: false,
        unverifiedReason: 'gap_gt_100m',
        isOffRoute: true,
        isSnapped: false,
        lat,
        lng,
        heading: rawHeading,
        s: 0,
        perpDist: Math.round(proj.perpDist),
        direction: resolvedDir,
        lookahead: []
      };
    }

    const lookahead = [];
    const { coords, cumDist, totalDist } = activePath;
    let lookDist = proj.s;
    const maxLook = Math.min(totalDist, proj.s + 600);
    for (let i = proj.segIdx + 1; i < coords.length && lookDist < maxLook; i++) {
      lookahead.push([Number(coords[i][0].toFixed(5)), Number(coords[i][1].toFixed(5))]);
      lookDist = cumDist[i];
      if (lookahead.length >= 6) break;
    }

    return {
      isVerified: true,
      isOffRoute: false,
      isSnapped: true,
      lat: proj.snapLat,
      lng: proj.snapLng,
      heading: proj.heading,
      s: proj.s,
      perpDist: proj.perpDist,
      direction: resolvedDir,
      lookahead
    };
  }
}

export const routePathService = new RoutePathService();
