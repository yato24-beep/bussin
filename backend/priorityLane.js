import { bmtc } from './bmtcClient.js';
import { routeStore } from './routeStore.js';
import { routePathService } from './routePathService.js';

class PriorityLane {
  constructor() {
    this.activeRoutes = new Map(); // routeId -> { lastRequested: timestamp, cachedData: data, cacheTime: timestamp, inFlight: promise }
    this.TTL_MS = 2900; // ~3 second cache
    this.ACTIVE_TIMEOUT_MS = 30000; // keep route active for 30s after last client request
  }

  touchRoute(routeId) {
    const id = Number(routeId);
    if (!id) return;
    const now = Date.now();
    const existing = this.activeRoutes.get(id);
    if (existing) {
      existing.lastRequested = now;
    } else {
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

    // Otherwise launch upstream call
    const fetchPromise = (async () => {
      try {
        const details = await bmtc.getRouteDetails(id, 0);
        const upRouteId = details?.up?.data?.[0]?.routeid ? Number(details.up.data[0].routeid) : 0;
        const downRouteId = details?.down?.data?.[0]?.routeid ? Number(details.down.data[0].routeid) : 0;
        if (upRouteId || downRouteId) {
          routePathService.registerRouteDirections(id, upRouteId, downRouteId);
        }

        // Fetch polyline points using directional routeid (NOT routeparentid!)
        let points = [];
        try {
          const targetPtsId = upRouteId || downRouteId;
          if (targetPtsId) {
            points = await bmtc.getRoutePoints(targetPtsId);
          }
        } catch {}

        const result = {
          routeId: id,
          details,
          points,
          updatedAt: Date.now()
        };

        if (entry) {
          entry.cachedData = result;
          entry.cacheTime = Date.now();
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
        if (entry) entry.inFlight = null;
      }
    })();

    if (entry) entry.inFlight = fetchPromise;
    return fetchPromise;
  }
}

export const priorityLane = new PriorityLane();
