import fs from 'fs';
import path from 'path';
import { CONFIG } from './config.js';
import { bmtc } from './bmtcClient.js';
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

    this.routes.set(id, { routeParentId: id, routeNo: no, routeName: name });
    const upperNo = no.toUpperCase();
    if (!this.routesByNo.has(upperNo)) {
      this.routesByNo.set(upperNo, new Set());
    }
    this.routesByNo.get(upperNo).add(id);
  }

  async buildRouteCatalog() {
    console.log('[RouteStore] Discovering routes via SearchRoute_v2 queries (0-9, a-z, 2-char prefixes)...');
    const queries = [];
    for (let i = 0; i <= 9; i++) queries.push(String(i));
    for (let c = 97; c <= 122; c++) queries.push(String.fromCharCode(c));
    for (let i = 10; i <= 99; i++) queries.push(String(i));
    for (const p of ['K-', 'V-', 'G-', 'MF', 'EX', 'C-', 'D-', 'AS', 'BS', 'CS', 'TR', 'KI']) queries.push(p);
    for (const s of SEED_ROUTES) queries.push(s);

    let addedCount = 0;
    for (let i = 0; i < queries.length; i += 4) {
      const batch = queries.slice(i, i + 4);
      await Promise.all(batch.map(async (q) => {
        try {
          const list = await bmtc.searchRoute(q);
          if (Array.isArray(list)) {
            for (const r of list) {
              const pid = r.routeparentid || r.routeParentId || r.routeid;
              const rno = r.routeno || r.routeNo;
              const rname = r.routename || r.routename_en || '';
              if (pid && rno) {
                if (!this.routes.has(Number(pid))) addedCount++;
                this.addRoute(pid, rno, rname);
              }
            }
          }
        } catch {}
      }));
      await new Promise(r => setTimeout(r, 120));
    }

    this.isLoaded = true;
    this.saveToDisk();
    console.log(`[RouteStore] Discovery complete. Total unique routes: ${this.routes.size} (new: ${addedCount}).`);
  }

  async init() {
    const loaded = this.loadFromDisk();
    if (!loaded) {
      // First quick seed so server responds immediately
      await this.quickSeed();
      // Background discovery
      this.buildRouteCatalog().catch(e => console.error('[RouteStore] build error:', e));
    }

    // Schedule daily refresh check (24h)
    setInterval(() => {
      console.log('[RouteStore] Daily refresh check triggered...');
      this.buildRouteCatalog().catch(e => console.error('[RouteStore] daily refresh error:', e));
    }, 24 * 60 * 60 * 1000);
  }

  async quickSeed() {
    console.log('[RouteStore] Performing quick seed of key corridors...');
    for (const q of SEED_ROUTES) {
      try {
        const list = await bmtc.searchRoute(q);
        if (Array.isArray(list)) {
          for (const r of list) {
            const pid = r.routeparentid || r.routeParentId;
            const rno = r.routeno || r.routeNo;
            if (pid && rno) this.addRoute(pid, rno, r.routename);
          }
        }
      } catch {}
    }
    this.isLoaded = true;
  }

  searchRoutes(query = '', limit = 30) {
    const qRaw = String(query).trim().toUpperCase();
    const qNorm = qRaw.replace(/[\s\-_]+/g, '');
    if (!qNorm) {
      return Array.from(this.routes.values()).slice(0, limit);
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

      if (exact.length + starts.length + contains.length >= limit * 2) break;
    }

    const combined = [...exact, ...starts, ...contains];
    if (combined.length < limit && qNorm.length >= 4) {
      // Token-stripped match (e.g. EX213VJ matches "O EXP V-213VJ")
      const tail = qNorm.startsWith('EX') ? qNorm.slice(2) : qNorm;
      for (const r of this.routes.values()) {
        const noNorm = r.routeNo.toUpperCase().replace(/[\s\-_]+/g, '');
        if (tail.length >= 3 && noNorm.includes(tail) && !combined.includes(r)) {
          combined.push(r);
          if (combined.length >= limit) break;
        }
      }
    }

    return combined.slice(0, limit);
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
