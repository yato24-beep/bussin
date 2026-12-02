import fs from 'fs';
import path from 'path';
import { CONFIG } from './src/config.js';
import { gtfsLookup } from './gtfsLookup.js';

// Pre-seeded high-frequency trunk corridors to ensure instant readiness
export const SEED_ROUTES = [
  'KIA-8', 'KIA-9', 'KIA-14', 'KIA-4', 'KIA-7', 'KIA-5',
  '500-D', '500-A', '500-F', '500-L', '500-CA', '500-B',
  '335-E', '335', '365', '365-J', '201', '201-G', '201-R',
  'G-2', 'G-3', 'G-4', 'G-6', 'G-11',
  'MF-1', 'MF-2', 'MF-5', 'MF-12', 'MF-22',
  '258', '300-E', '401-K', '402-B', '215-H', '226-N'
];

function isExpressRouteNo(routeNo = '') {
  const s = String(routeNo || '').trim().toUpperCase();
  return /(?:^|\b|\s)EXP(?:\b|\s|\-|$)|\bEXPRESS\b|(?:^|\s)EX\d/.test(s);
}

function getRouteServiceCategory(routeNo = '') {
  const s = String(routeNo || '').trim().toUpperCase();
  if (isExpressRouteNo(s)) return 'express';
  if (/^(?:V-|VV-|KIA-)/.test(s)) return 'ac';
  return 'standard';
}

function isExpressSearchQuery(query = '') {
  const s = String(query || '').trim().toUpperCase();
  if (!s) return false;
  if (/\bEXPRESS\b/.test(s)) return true;
  if (/^(?:O[\s\-_]*)?EXP(?:[\s\-_]|$|\d|[A-Z])/.test(s)) return true;
  if (/^(?:O[\s\-_]*)?EX[\s\-_]*\d/.test(s)) return true;
  return false;
}

function extractExpressTail(query = '') {
  let s = String(query || '').trim().toUpperCase();
  s = s.replace(/\bEXPRESS\b/g, ' ').trim();
  s = s.replace(/^(?:O[\s\-_]*)?(?:EXP|EX)[\s\-_]*/, '');
  return s.replace(/[\s_-]+/g, '');
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

class RouteStore {
  constructor() {
    this.routes = new Map(); // routeParentId -> { routeParentId, routeNo, routeName }
    this.routesByNo = new Map(); // uppercase routeNo -> Set of routeParentIds
    this.stops = new Map(); // stopId -> { id, name, lat, lng, routes: Set<routeParentId> }
    this.routeStops = new Map(); // routeParentId -> { up: [stops], down: [stops] }
    this.isLoaded = false;
    this.lastRefreshed = 0;
  }

  ensureDataDir() {
    const dir = path.dirname(CONFIG.ROUTES_CACHE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  loadFromDisk() {
    try {
      this.ensureDataDir();
      if (fs.existsSync(CONFIG.ROUTES_CACHE_FILE)) {
        const stats = fs.statSync(CONFIG.ROUTES_CACHE_FILE);
        const ageHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
        const raw = fs.readFileSync(CONFIG.ROUTES_CACHE_FILE, 'utf-8');
        const list = JSON.parse(raw);
        if (Array.isArray(list) && list.length > 0) {
          for (const item of list) {
            this.addRoute(
              item.routeParentId || item.routeparentid,
              item.routeNo || item.routeno,
              item.routeName || item.routename
            );
          }
          this.lastRefreshed = stats.mtimeMs;
          this.isLoaded = true;
          console.log(`[RouteStore] Loaded ${this.routes.size} routes immediately from routes_cache.json (${ageHours.toFixed(1)}h old).`);
          
          if (ageHours >= 24) {
            console.log('[RouteStore] Cache is older than 24h, scheduling background refresh.');
            this.buildRouteCatalog().catch(e => console.warn('[RouteStore] Background refresh error:', e.message));
          }
        }
      }

      // Load cached stops if available
      if (fs.existsSync(CONFIG.STOPS_CACHE_FILE)) {
        const rawStops = fs.readFileSync(CONFIG.STOPS_CACHE_FILE, 'utf-8');
        const stopsList = JSON.parse(rawStops);
        if (Array.isArray(stopsList)) {
          for (const s of stopsList) {
            this.stops.set(s.id, {
              id: s.id,
              name: s.name,
              lat: s.lat,
              lng: s.lng,
              routes: new Set(s.routes || [])
            });
          }
          console.log(`[RouteStore] Loaded ${this.stops.size} stops from stops_cache.json.`);
        }
      }

      if (CONFIG.ROUTE_STOPS_CACHE_FILE && fs.existsSync(CONFIG.ROUTE_STOPS_CACHE_FILE)) {
        const rawRouteStops = JSON.parse(fs.readFileSync(CONFIG.ROUTE_STOPS_CACHE_FILE, 'utf-8'));
        if (rawRouteStops && typeof rawRouteStops === 'object') {
          for (const [pidStr, dirs] of Object.entries(rawRouteStops)) {
            const pid = Number(pidStr);
            if (pid && dirs) {
              this.routeStops.set(pid, {
                up: Array.isArray(dirs.up) ? dirs.up : [],
                down: Array.isArray(dirs.down) ? dirs.down : []
              });
            }
          }
          console.log(`[RouteStore] Loaded route stop sequences for ${this.routeStops.size} routes from route_stops_cache.json.`);
        }
      }

      // Merge GTFS stops into unified stop table (single ID per physical stop)
      if (gtfsLookup.loaded && Array.isArray(gtfsLookup.stops)) {
        let mergedNew = 0;
        const grid = new Map();
        for (const s of this.stops.values()) {
          const gk = `${Math.floor(s.lng / 0.003)},${Math.floor(s.lat / 0.003)}`;
          if (!grid.has(gk)) grid.set(gk, []);
          grid.get(gk).push(s);
        }
        for (const gs of gtfsLookup.stops) {
          const gid = Number(gs.id);
          if (!gid || this.stops.has(gid) || isNaN(gs.lat) || isNaN(gs.lng)) continue;
          const gx = Math.floor(gs.lng / 0.003);
          const gy = Math.floor(gs.lat / 0.003);
          let hasNearby = false;
          for (let dx = -1; dx <= 1 && !hasNearby; dx++) {
            for (let dy = -1; dy <= 1 && !hasNearby; dy++) {
              for (const ex of (grid.get(`${gx + dx},${gy + dy}`) || [])) {
                const d = Math.hypot((ex.lat - gs.lat) * 110574, (ex.lng - gs.lng) * 111320 * 0.974);
                if (d <= 200) hasNearby = true;
              }
            }
          }
          if (!hasNearby) {
            const entry = { id: gid, name: gs.name, lat: gs.lat, lng: gs.lng, routes: new Set() };
            this.stops.set(gid, entry);
            const gk = `${gx},${gy}`;
            if (!grid.has(gk)) grid.set(gk, []);
            grid.get(gk).push(entry);
            mergedNew++;
          }
        }
        if (mergedNew > 0) console.log(`[RouteStore] Merged ${mergedNew} additional GTFS stops (total=${this.stops.size}).`);
      }

      return this.isLoaded;
    } catch (err) {
      console.warn('[RouteStore] Error reading cache file:', err.message);
    }
    return false;
  }

  saveStopsToDisk() {
    if (this._savingStops) return;
    this._savingStops = true;
    try {
      this.ensureDataDir();
      const list = [];
      for (const s of this.stops.values()) {
        list.push({
          id: s.id,
          name: s.name,
          lat: s.lat,
          lng: s.lng,
          routes: Array.from(s.routes)
        });
      }
      fs.promises.writeFile(CONFIG.STOPS_CACHE_FILE, JSON.stringify(list), 'utf-8')
        .catch(() => {})
        .finally(() => { this._savingStops = false; });

      if (CONFIG.ROUTE_STOPS_CACHE_FILE && this.routeStops.size > 0) {
        const rsObj = {};
        for (const [pid, dirs] of this.routeStops.entries()) {
          rsObj[pid] = dirs;
        }
        fs.promises.writeFile(CONFIG.ROUTE_STOPS_CACHE_FILE, JSON.stringify(rsObj), 'utf-8').catch(() => {});
      }
    } catch {
      this._savingStops = false;
    }
  }

  saveToDisk() {
    try {
      this.ensureDataDir();
      const list = Array.from(this.routes.values());
      fs.writeFileSync(CONFIG.ROUTES_CACHE_FILE, JSON.stringify(list), 'utf-8');
      this.lastRefreshed = Date.now();
      console.log(`[RouteStore] Saved ${list.length} routes to disk cache.`);
    } catch (err) {
      console.warn('[RouteStore] Error saving cache to disk:', err.message);
    }
  }

  addRoute(routeParentId, routeNo, routeName = '') {
    if (!routeParentId || !routeNo) return;
    const id = Number(routeParentId);
    const no = String(routeNo).trim();
    const name = String(routeName || '').trim();

    this.routes.set(id, {
      routeParentId: id,
      routeNo: no,
      routeName: name,
      serviceCategory: getRouteServiceCategory(no),
    });
    const upperNo = no.toUpperCase();
    if (!this.routesByNo.has(upperNo)) {
      this.routesByNo.set(upperNo, new Set());
    }
    this.routesByNo.get(upperNo).add(id);
  }

  async buildRouteCatalog() {
    this.isLoaded = true;
  }

  async init() {
    this.loadFromDisk();
    this.isLoaded = true;
  }

  async quickSeed() {
    this.isLoaded = true;
  }

  searchRoutes(query = '', limit = 30) {
    const qRaw = String(query).trim().toUpperCase();
    const qNorm = qRaw.replace(/[\s\-_]+/g, '');
    if (!qNorm) {
      return Array.from(this.routes.values()).slice(0, limit);
    }

    const wantExpress = isExpressSearchQuery(qRaw);
    const expTail = wantExpress ? extractExpressTail(qRaw) : '';

    if (wantExpress) {
      const expMatches = [];
      for (const r of this.routes.values()) {
        if (r.serviceCategory !== 'express') continue;
        const no = r.routeNo.toUpperCase();
        const noNorm = no.replace(/[\s\-_]+/g, '');
        const noStripO = noNorm.replace(/^OEXP/, 'EXP');
        const nameNorm = r.routeName.toUpperCase().replace(/[\s\-_]+/g, '');

        let rank = -1;
        if (no === qRaw || noNorm === qNorm || (expTail && (noStripO === `EXP${expTail}` || noStripO === `EXPV${expTail}`))) {
          rank = 0;
        } else if (expTail && (noStripO.startsWith(`EXP${expTail}`) || noStripO.startsWith(`EXPV${expTail}`))) {
          rank = 1;
        } else if (noNorm.includes(qNorm) || (expTail.length >= 2 && noNorm.includes(expTail)) || nameNorm.includes(qNorm)) {
          rank = 2;
        }
        if (rank >= 0) expMatches.push({ r, rank });
      }
      expMatches.sort((a, b) => a.rank - b.rank || a.r.routeNo.length - b.r.routeNo.length);
      return expMatches.slice(0, limit).map(x => x.r);
    }

    const exact = [];
    const starts = [];
    const contains = [];

    for (const r of this.routes.values()) {
      const no = r.routeNo.toUpperCase();
      const noNorm = no.replace(/[\s\-_]+/g, '');
      const nameNorm = r.routeName.toUpperCase().replace(/[\s\-_]+/g, '');

      if (no === qRaw || noNorm === qNorm) {
        exact.push(r);
      } else if (no.startsWith(qRaw) || noNorm.startsWith(qNorm)) {
        starts.push(r);
      } else if (no.includes(qRaw) || noNorm.includes(qNorm) || nameNorm.includes(qNorm)) {
        contains.push(r);
      }
    }

    const sortStandardFirst = (arr) => arr.sort((a, b) => {
      const na = a.routeNo.toUpperCase().replace(/[\s\-_]+/g, '');
      const nb = b.routeNo.toUpperCase().replace(/[\s\-_]+/g, '');
      const baseA = na.replace(/^(?:O)?EXP(?:V)?/, '');
      const baseB = nb.replace(/^(?:O)?EXP(?:V)?/, '');
      const exactBaseA = (na === qNorm || baseA === qNorm) ? 0 : 1;
      const exactBaseB = (nb === qNorm || baseB === qNorm) ? 0 : 1;
      if (exactBaseA !== exactBaseB) return exactBaseA - exactBaseB;
      const expA = a.serviceCategory === 'express' ? 1 : 0;
      const expB = b.serviceCategory === 'express' ? 1 : 0;
      if (expA !== expB) return expA - expB;
      return a.routeNo.length - b.routeNo.length;
    });

    const combined = [...exact, ...starts, ...contains];
    sortStandardFirst(combined);
    return combined.slice(0, limit);
  }

  _buildJourneyGraph() {
    if (this._journeyGraph && this._journeyGraphSize === this.routeStops.size) {
      return this._journeyGraph;
    }
    const stopsByName = new Map();
    for (const s of this.stops.values()) {
      const key = String(s.name || '').trim().toLowerCase();
      if (!key) continue;
      if (!stopsByName.has(key)) stopsByName.set(key, []);
      stopsByName.get(key).push(s);
    }

    const resolveStopId = (pid, st) => {
      const directId = Number(st.stopid || st.stopId || st.id || 0);
      if (directId && this.stops.has(directId)) return directId;
      const nm = String(st.name || st.stationname || '').trim().toLowerCase();
      const cands = stopsByName.get(nm) || [];
      if (cands.length === 0) return 0;
      const withRoute = cands.filter(c => c.routes && c.routes.has(pid));
      const pool = withRoute.length ? withRoute : cands;
      let bestId = 0;
      let bestDist = Infinity;
      for (const c of pool) {
        const d = Math.hypot((c.lat - st.lat) * 110574, (c.lng - st.lng) * 111320 * 0.974);
        if (d <= 250 && d < bestDist) {
          bestDist = d;
          bestId = c.id;
        }
      }
      return bestId;
    };

    const stopToPassages = new Map();
    for (const [pid, rs] of this.routeStops.entries()) {
      const route = this.routes.get(pid);
      if (!route) continue;
      for (const dir of ['up', 'down']) {
        const rawSeq = rs?.[dir];
        if (!Array.isArray(rawSeq) || rawSeq.length < 2) continue;
        const seq = [];
        for (const st of rawSeq) {
          const sid = resolveStopId(pid, st);
          if (sid) seq.push(sid);
        }
        if (seq.length < 2) continue;
        const dirLabel = dir.toUpperCase();
        for (let i = 0; i < seq.length; i++) {
          const sid = seq[i];
          if (!stopToPassages.has(sid)) stopToPassages.set(sid, []);
          stopToPassages.get(sid).push({
            routeId: pid,
            routeNo: route.routeNo,
            serviceCategory: route.serviceCategory || getRouteServiceCategory(route.routeNo),
            dir: dirLabel,
            idx: i,
            seq,
          });
        }
      }
    }

    this._journeyGraph = { stopToPassages };
    this._journeyGraphSize = this.routeStops.size;
    return this._journeyGraph;
  }

  planJourneys(fromStopId, toStopId, { maxOptions = 8 } = {}) {
    const fId = Number(fromStopId);
    const tId = Number(toStopId);
    const fromStop = this.stops.get(fId);
    const toStop = this.stops.get(tId);
    if (!fromStop || !toStop || fId === tId) {
      return { directRoutes: [], options: [] };
    }

    const { stopToPassages } = this._buildJourneyGraph();
    const directDistKm = haversineKm(fromStop.lat, fromStop.lng, toStop.lat, toStop.lng);
    const stopDist = (aId, bId) => {
      const a = this.stops.get(aId);
      const b = this.stops.get(bId);
      return a && b ? haversineKm(a.lat, a.lng, b.lat, b.lng) : 0;
    };

    // Include opposite-side stops sharing the exact same stop name within 250m for origin/destination
    const sameStopPlatformIds = (baseStop) => {
      const baseName = String(baseStop.name || '').trim().toLowerCase();
      const ids = new Set([baseStop.id]);
      for (const s of this.stops.values()) {
        if (String(s.name || '').trim().toLowerCase() === baseName) {
          if (haversineKm(baseStop.lat, baseStop.lng, s.lat, s.lng) <= 0.25) ids.add(s.id);
        }
      }
      return ids;
    };
    const originIds = sameStopPlatformIds(fromStop);
    const destIds = sameStopPlatformIds(toStop);

    const makeLeg = (p, boardId, alightId, stopsCount) => ({
      routeId: p.routeId,
      routeNo: p.routeNo,
      serviceCategory: p.serviceCategory,
      direction: p.dir,
      boardStopId: boardId,
      boardStopName: this.stops.get(boardId)?.name || String(boardId),
      alightStopId: alightId,
      alightStopName: this.stops.get(alightId)?.name || String(alightId),
      stopsCount,
      distKm: Number(stopDist(boardId, alightId).toFixed(2)),
      scheduleType: 'catalogue',
      depTime: null,
      arrTime: null,
      waitMin: null,
      rideMin: null,
    });

    const directRoutes = [];
    const options = [];
    const seenDirect = new Set();

    // 0-transfer (direct)
    for (const startId of originIds) {
      for (const p of (stopToPassages.get(startId) || [])) {
        for (let j = p.idx + 1; j < p.seq.length; j++) {
          const endId = p.seq[j];
          if (destIds.has(endId)) {
            const sig = `${p.routeId}|${p.dir}`;
            if (seenDirect.has(sig)) break;
            seenDirect.add(sig);
            const leg = makeLeg(p, startId, endId, j - p.idx);
            directRoutes.push({
              routeId: p.routeId,
              routeNo: p.routeNo,
              direction: p.dir,
              serviceCategory: p.serviceCategory,
              stopsAway: leg.stopsCount,
              distanceKm: leg.distKm,
            });
            options.push({
              transfers: 0,
              totalStops: leg.stopsCount,
              totalDistKm: leg.distKm,
              totalMin: null,
              walkM: 0,
              legs: [leg],
            });
            break;
          }
        }
      }
    }

    // 1-transfer using exact shared stopIds
    const seen1 = new Set();
    const max1Dist = Math.max(8, directDistKm * 2.5 + 5);
    const oneHopFromOrigin = new Map(); // midId -> best 1-leg option for 2-transfer fallback
    for (const startId of originIds) {
      for (const p1 of (stopToPassages.get(startId) || [])) {
        for (let j = p1.idx + 1; j < p1.seq.length; j++) {
          const midId = p1.seq[j];
          if (originIds.has(midId) || destIds.has(midId)) continue;
          const d1 = stopDist(startId, midId);
          if (d1 > max1Dist) continue;
          const stops1 = j - p1.idx;

          const prevBest = oneHopFromOrigin.get(midId);
          if (!prevBest || stops1 < prevBest.stopsCount) {
            oneHopFromOrigin.set(midId, { p: p1, startId, stopsCount: stops1, distKm: d1 });
          }

          for (const p2 of (stopToPassages.get(midId) || [])) {
            if (p2.routeId === p1.routeId) continue;
            for (let k = p2.idx + 1; k < p2.seq.length; k++) {
              const endId = p2.seq[k];
              if (destIds.has(endId)) {
                const d2 = stopDist(midId, endId);
                if (d1 + d2 > max1Dist) break;
                const sig = `${p1.routeNo}|${midId}|${p2.routeNo}`;
                if (seen1.has(sig)) break;
                seen1.add(sig);
                const leg1 = makeLeg(p1, startId, midId, stops1);
                const leg2 = makeLeg(p2, midId, endId, k - p2.idx);
                options.push({
                  transfers: 1,
                  totalStops: leg1.stopsCount + leg2.stopsCount,
                  totalDistKm: Number((leg1.distKm + leg2.distKm).toFixed(2)),
                  totalMin: null,
                  walkM: 0,
                  _hubScore: (stopToPassages.get(midId) || []).length,
                  legs: [leg1, leg2],
                });
                break;
              }
            }
          }
        }
      }
    }

    // 2-transfer (only when direct + 1-transfer yield fewer than maxOptions)
    if (options.length < maxOptions) {
      const seen2 = new Set();
      const max2Dist = Math.max(10, directDistKm * 2.8 + 6);
      // Reverse 1-hop to destination
      const oneHopToDest = new Map();
      for (const [mid2Id, passages] of stopToPassages.entries()) {
        if (originIds.has(mid2Id) || destIds.has(mid2Id)) continue;
        for (const p3 of passages) {
          for (let m = p3.idx + 1; m < p3.seq.length; m++) {
            const endId = p3.seq[m];
            if (destIds.has(endId)) {
              const stops3 = m - p3.idx;
              const prev = oneHopToDest.get(mid2Id);
              if (!prev || stops3 < prev.stopsCount) {
                oneHopToDest.set(mid2Id, { p: p3, endId, stopsCount: stops3, distKm: stopDist(mid2Id, endId) });
              }
              break;
            }
          }
        }
      }

      // Connect mid1 -> mid2 via a single middle leg
      const mid1Entries = Array.from(oneHopFromOrigin.entries())
        .sort((a, b) => a[1].stopsCount - b[1].stopsCount)
        .slice(0, 120);

      for (const [mid1Id, h1] of mid1Entries) {
        for (const p2 of (stopToPassages.get(mid1Id) || [])) {
          if (p2.routeId === h1.p.routeId) continue;
          for (let k = p2.idx + 1; k < p2.seq.length; k++) {
            const mid2Id = p2.seq[k];
            const h3 = oneHopToDest.get(mid2Id);
            if (!h3 || h3.p.routeId === p2.routeId || h3.p.routeId === h1.p.routeId) continue;
            const d2 = stopDist(mid1Id, mid2Id);
            const totalDist = h1.distKm + d2 + h3.distKm;
            if (totalDist > max2Dist) continue;
            const sig = `${h1.p.routeNo}|${mid1Id}|${p2.routeNo}|${mid2Id}|${h3.p.routeNo}`;
            if (seen2.has(sig)) continue;
            seen2.add(sig);
            const leg1 = makeLeg(h1.p, h1.startId, mid1Id, h1.stopsCount);
            const leg2 = makeLeg(p2, mid1Id, mid2Id, k - p2.idx);
            const leg3 = makeLeg(h3.p, mid2Id, h3.endId, h3.stopsCount);
            options.push({
              transfers: 2,
              totalStops: leg1.stopsCount + leg2.stopsCount + leg3.stopsCount,
              totalDistKm: Number((leg1.distKm + leg2.distKm + leg3.distKm).toFixed(2)),
              totalMin: null,
              walkM: 0,
              _hubScore: (stopToPassages.get(mid1Id)?.length || 0) + (stopToPassages.get(mid2Id)?.length || 0),
              legs: [leg1, leg2, leg3],
            });
          }
        }
      }
    }

    directRoutes.sort((a, b) => a.stopsAway - b.stopsAway);
    options.sort((a, b) =>
      a.transfers - b.transfers ||
      a.totalStops - b.totalStops ||
      a.totalDistKm - b.totalDistKm ||
      (b._hubScore || 0) - (a._hubScore || 0)
    );

    return {
      directRoutes: directRoutes.slice(0, 20),
      options: options.slice(0, maxOptions).map(({ _hubScore, ...opt }) => opt),
    };
  }

  indexRouteStops(routeParentId, upStops = [], downStops = []) {
    const pid = Number(routeParentId);
    const compactDir = (arr) => {
      if (!Array.isArray(arr)) return [];
      const out = [];
      for (const s of arr) {
        const lat = parseFloat(s.centerlat || s.centerLat || s.latitude || s.lat);
        const lng = parseFloat(s.centerlong || s.centerLong || s.longitude || s.lng);
        const name = String(s.stationname || s.stationName || s.name || '').trim();
        if (!isNaN(lat) && !isNaN(lng)) out.push({ lat, lng, name });
      }
      return out;
    };
    const upCompact = compactDir(upStops);
    const downCompact = compactDir(downStops);
    if (upCompact.length || downCompact.length) {
      this.routeStops.set(pid, { up: upCompact, down: downCompact });
    }

    const processStop = (s) => {
      const id = s.stationid || s.stationId;
      const name = s.stationname || s.stationName;
      const lat = parseFloat(s.centerlat || s.centerLat || s.latitude);
      const lng = parseFloat(s.centerlong || s.centerLong || s.longitude);

      if (!id || !name || isNaN(lat) || isNaN(lng)) return;

      if (!this.stops.has(id)) {
        this.stops.set(id, {
          id,
          name,
          lat,
          lng,
          routes: new Set()
        });
      }
      this.stops.get(id).routes.add(pid);
    };

    if (Array.isArray(upStops)) upStops.forEach(processStop);
    if (Array.isArray(downStops)) downStops.forEach(processStop);

    // Debounced persist stops to disk
    if (!this.saveStopsTimer) {
      this.saveStopsTimer = setTimeout(() => {
        this.saveStopsToDisk();
        this.saveStopsTimer = null;
      }, 10000);
    }
  }

  searchStops(query = '', limit = 20) {
    const norm = (str) => String(str || '')
      .toLowerCase()
      .replace(/\./g, ' ')
      .replace(/[-_/]+/g, ' ')
      .replace(/\bjn\b/g, 'junction')
      .replace(/\brd\b/g, 'road')
      .replace(/\bbs\b/g, 'bus station')
      .replace(/\bcr\b/g, 'cross')
      .replace(/\bcir\b/g, 'circle')
      .replace(/\bttmc\b/g, '')
      .replace(/\bwhitefiled\b/g, 'whitefield')
      .replace(/\beco space\b/g, 'ecospace')
      .replace(/\bnagara\b/g, 'nagar')
      .replace(/\bhebbala\b/g, 'hebbal')
      .replace(/\bjayanagara\b/g, 'jayanagar')
      .replace(/\bindiranagara\b/g, 'indiranagar')
      .replace(/\bbellanduru\b/g, 'bellandur')
      .replace(/\bmarathalli\b/g, 'marathahalli')
      .replace(/\byeshwantpur\b/g, 'yeshwanthpur')
      .replace(/\byeshawanthapura\b/g, 'yeshwanthpur')
      .replace(/\bkormangala\b/g, 'koramangala')
      .replace(/\bbanashnkari\b/g, 'banashankari')
      .replace(/\s+/g, ' ')
      .trim();

    const lev1or2 = (a, b) => {
      if (Math.abs(a.length - b.length) > 2) return 99;
      const m = a.length, n = b.length;
      const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
      for (let i = 0; i <= m; i++) dp[i][0] = i;
      for (let j = 0; j <= n; j++) dp[0][j] = j;
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
          dp[i][j] = a[i - 1] === b[j - 1]
            ? dp[i - 1][j - 1]
            : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
        }
      }
      return dp[m][n];
    };

    const q = norm(query);
    if (!q) return [];
    const qTokens = q.split(' ').filter(Boolean);
    const seen = new Map();

    for (const s of this.stops.values()) {
      const nameNorm = norm(s.name);
      const words = nameNorm.split(' ').filter(Boolean);
      let score = 0;
      if (nameNorm === q) score = 1000;
      else if (nameNorm.startsWith(q)) score = 700;
      else if (words.some(w => w.startsWith(q))) score = 500;
      else if (nameNorm.includes(q)) score = 350;
      else if (qTokens.length > 1 && qTokens.every(t => nameNorm.includes(t))) score = 250;
      else if (q.length >= 5 && words.some(w => Math.abs(w.length - q.length) <= 2 && lev1or2(w, q) <= 2)) score = 180;
      else continue;

      score += Math.min(90, s.routes.size * 2);

      const prev = seen.get(nameNorm);
      if (prev && prev.routeCount >= s.routes.size) continue;

      const sampleRoutes = [];
      for (const pid of s.routes) {
        const r = this.routes.get(pid);
        if (r?.routeNo) sampleRoutes.push(r.routeNo);
        if (sampleRoutes.length >= 3) break;
      }
      const hint = s.routes.size > 0
        ? `${s.routes.size} routes${sampleRoutes.length ? ` · ${sampleRoutes.join(', ')}` : ''}`
        : 'BMTC Stop';

      seen.set(nameNorm, {
        id: s.id,
        name: s.name,
        lat: s.lat,
        lng: s.lng,
        routeCount: s.routes.size,
        hint,
        _score: score
      });
    }

    return Array.from(seen.values())
      .sort((a, b) => b._score - a._score || b.routeCount - a.routeCount)
      .slice(0, limit)
      .map(({ _score, ...rest }) => rest);
  }

  getRoute(routeParentId) {
    return this.routes.get(Number(routeParentId));
  }

  getAllRouteIds() {
    return Array.from(this.routes.keys());
  }
}

export const routeStore = new RouteStore();
