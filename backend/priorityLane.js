import { bmtc } from './bmtcClient.js';
import { routeStore } from './routeStore.js';
import { routePathService } from './routePathService.js';

class PriorityLane {
  constructor() {
    this.activeRoutes = new Map(); // routeId -> { lastRequested: timestamp, cachedData: data, cacheTime: timestamp, inFlight: promise }
    this.TTL_MS = 2900; // ~3 second cache
    this.ACTIVE_TIMEOUT_MS = 30000; // keep route active for 30s after last client request
    this.MAX_ACTIVE_ROUTES = 6; // cap simultaneously active priority routes across all viewers
    this.bridge = null;
  }

  setPollerBridge(bridge) {
    this.bridge = bridge;
  }

  notifyMainPolled(routeId, details) {
    const id = Number(routeId);
    const entry = this.activeRoutes.get(id);
    if (!entry || !details) return;
    const now = Date.now();
    const upRouteId = details?.up?.data?.[0]?.routeid ? Number(details.up.data[0].routeid) : 0;
    const downRouteId = details?.down?.data?.[0]?.routeid ? Number(details.down.data[0].routeid) : 0;
    const targetPtsId = upRouteId || downRouteId;
    const cachedPts = targetPtsId ? routePathService.dirPathCache.get(targetPtsId) : null;
    entry.cachedData = {
      routeId: id,
      details,
      points: Array.isArray(cachedPts) ? cachedPts : (entry.cachedData?.points || []),
      updatedAt: now
    };
    entry.cacheTime = now;
  }

  touchRoute(routeId) {
    const id = Number(routeId);
    if (!id) return;
    const now = Date.now();
    const existing = this.activeRoutes.get(id);
    if (existing) {
      existing.lastRequested = now;
    } else {
      // Evict oldest if at MAX_ACTIVE_ROUTES cap
      if (this.activeRoutes.size >= this.MAX_ACTIVE_ROUTES) {
        let oldestId = null;
        let oldestTs = Infinity;
        for (const [k, v] of this.activeRoutes.entries()) {
          if (v.lastRequested < oldestTs) {
            oldestTs = v.lastRequested;
            oldestId = k;
          }
        }
        if (oldestId !== null) this.activeRoutes.delete(oldestId);
      }
      this.activeRoutes.set(id, {
        lastRequested: now,
        cachedData: null,
        cacheTime: 0,
        inFlight: null
      });
    }
  }

  getActiveRouteIds() {
    const now = Date.now();
    const ids = [];
    for (const [id, entry] of this.activeRoutes.entries()) {
      if (now - entry.lastRequested < this.ACTIVE_TIMEOUT_MS) {
        ids.push(id);
      } else {
        // Clean up stale priority route
        this.activeRoutes.delete(id);
      }
    }
    return ids;
  }

  async getRouteDetails(routeId, onBusesExtracted) {
    const id = Number(routeId);
    this.touchRoute(id);
    const entry = this.activeRoutes.get(id);
    const now = Date.now();

    // If we have fresh cached data (under 3s), return immediately
    if (entry && entry.cachedData && (now - entry.cacheTime < this.TTL_MS)) {
      return entry.cachedData;
    }

    // If a request is already in-flight for this route, wait for it
    if (entry && entry.inFlight) {
      return entry.inFlight;
    }

    // Otherwise launch upstream call through shared rate limiter and inFlightRoutes
    const fetchPromise = (async () => {
      const inFlightSet = this.bridge?.inFlightRoutes;
      if (inFlightSet) {
        let waits = 0;
        while (inFlightSet.has(id) && waits < 10) {
          await new Promise(r => setTimeout(r, 150));
          waits++;
        }
        if (entry?.cachedData && (Date.now() - entry.cacheTime < this.TTL_MS)) {
          return entry.cachedData;
        }
        inFlightSet.add(id);
      }
      try {
        if (this.bridge?.waitForSlot) {
          await this.bridge.waitForSlot();
        }
        const details = await bmtc.getRouteDetails(id, 0);
        const upRouteId = details?.up?.data?.[0]?.routeid ? Number(details.up.data[0].routeid) : 0;
        const downRouteId = details?.down?.data?.[0]?.routeid ? Number(details.down.data[0].routeid) : 0;
        if (upRouteId || downRouteId) {
          routePathService.registerRouteDirections(id, upRouteId, downRouteId);
        }

        // Fetch RoutePoints ONLY when polyline is missing from routePathService caches
        let points = [];
        try {
          const targetPtsId = upRouteId || downRouteId;
          if (targetPtsId) {
            const cachedPts = routePathService.dirPathCache.get(targetPtsId);
            if (Array.isArray(cachedPts) && cachedPts.length > 0) {
              points = cachedPts;
            } else {
              if (this.bridge?.waitForSlot) {
                await this.bridge.waitForSlot();
              }
              points = await bmtc.getRoutePoints(targetPtsId);
            }
          }
        } catch {}

        const nowDone = Date.now();
        const result = {
          routeId: id,
          details,
          points,
          updatedAt: nowDone
        };

        if (entry) {
          entry.cachedData = result;
          entry.cacheTime = nowDone;
        }

        if (this.bridge?.onPolled) {
          this.bridge.onPolled(id, nowDone, details);
        }

        // Index stops in route store
        const upStops = details && details.up && details.up.data ? details.up.data : [];
        const downStops = details && details.down && details.down.data ? details.down.data : [];
        routeStore.indexRouteStops(id, upStops, downStops);

        // Notify radar of live buses
        if (typeof onBusesExtracted === 'function') {
          onBusesExtracted(id, details);
        }

        return result;
      } catch (err) {
        // If upstream fails, return last good cached snapshot if available
        if (entry && entry.cachedData) {
          return { ...entry.cachedData, isStale: true };
        }
        throw err;
      } finally {
        if (inFlightSet) inFlightSet.delete(id);
        if (entry) entry.inFlight = null;
      }
    })();

    if (entry) entry.inFlight = fetchPromise;
    return fetchPromise;
  }
}

export const priorityLane = new PriorityLane();
