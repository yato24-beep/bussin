import { API_BASE_URL } from '../config.js';

class ApiService {
  constructor() {
    this.baseUrl = API_BASE_URL.replace(/\/$/, '');
    this.lastPollBytes = 0;
    this.activeBusesController = null;
    this.routeGeomCache = new Map(); // routeId -> geom Promise
  }

  abortBusesRequest() {
    if (this.activeBusesController) {
      try { this.activeBusesController.abort(); } catch {}
      this.activeBusesController = null;
    }
  }

  async fetchRouteGeom(routeId) {
    const id = Number(routeId);
    if (!id) return null;

    if (this.routeGeomCache.has(id)) {
      const entry = this.routeGeomCache.get(id);
      this.routeGeomCache.delete(id);
      this.routeGeomCache.set(id, entry);
      return entry;
    }

    const promise = (async () => {
      try {
        const res = await fetch(`${this.baseUrl}/api/route-geom/${id}`);
        if (!res.ok) return null;
        const geom = await res.json();
        return geom;
      } catch {
        return null;
      }
    })();

    // Cap cache at 400 routes
    if (this.routeGeomCache.size >= 400) {
      const oldestKey = this.routeGeomCache.keys().next().value;
      this.routeGeomCache.delete(oldestKey);
    }

    this.routeGeomCache.set(id, promise);
    return promise;
  }

  async fetchBuses(bbox = null, since = null, zoom = null, selectedRoute = null) {
    this.abortBusesRequest();
    const controller = new AbortController();
    this.activeBusesController = controller;
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    try {
      const origin = (typeof window !== 'undefined' && window.location) ? window.location.origin : 'http://localhost:5173';
      const url = this.baseUrl ? new URL(`${this.baseUrl}/api/buses`) : new URL('/api/buses', origin);
      if (bbox) url.searchParams.set('bbox', bbox);
      if (since) url.searchParams.set('since', since);
      if (zoom !== null && zoom !== undefined) url.searchParams.set('zoom', String(Number(zoom).toFixed(2)));
      if (selectedRoute) url.searchParams.set('selectedRoute', String(selectedRoute));

      const res = await fetch(url.toString(), { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.type = 'server_error';
        err.status = res.status;
        throw err;
      }

      const cl = res.headers.get('content-length');
      if (cl) {
        this.lastPollBytes = parseInt(cl, 10);
      }

      const text = await res.text();
      this.lastPollBytes = text.length;

      let data;
      try {
        data = JSON.parse(text);
      } catch (parseErr) {
        const err = new Error('Invalid JSON response from server');
        err.type = 'bad_data';
        throw err;
      }

      if (!data || !Array.isArray(data.buses)) {
        const err = new Error('Malformed bus payload: missing buses array');
        err.type = 'bad_data';
        throw err;
      }

      this.lastCachedBuses = data;
      return data;
    } catch (err) {
      clearTimeout(timeoutId);
      if (!err.type) {
        err.type = 'backend_unreachable';
      }
      console.warn(`[API] fetchBuses error (${err.type}):`, err.message);
      // Serve last good cached payload if available with stale flag
      if (this.lastCachedBuses) {
        return { ...this.lastCachedBuses, stale: true, isOffline: true, errorType: err.type };
      }
      throw err;
    }
  }

  async searchRoutes(q) {
    try {
      const res = await fetch(`${this.baseUrl}/api/routes?q=${encodeURIComponent(q)}`);
      if (!res.ok) return [];
      const data = await res.json();
      return data.routes || [];
    } catch {
      return [];
    }
  }

  async getRouteDetails(routeId) {
    const res = await fetch(`${this.baseUrl}/api/route/${routeId}`);
    if (!res.ok) {
      throw new Error(`Unable to fetch route ${routeId}`);
    }
    return res.json();
  }

  async searchStops(q) {
    try {
      const res = await fetch(`${this.baseUrl}/api/stops?q=${encodeURIComponent(q)}`);
      if (!res.ok) return [];
      const data = await res.json();
      return data.stops || [];
    } catch {
      return [];
    }
  }

  async getBusDetails(busId) {
    const res = await fetch(`${this.baseUrl}/api/bus/${busId}`);
    if (!res.ok) return null;
    return res.json();
  }

  async getStopArrivals(stopId) {
    try {
      const res = await fetch(`${this.baseUrl}/api/stop/${stopId}/arrivals`);
      if (!res.ok) return { arrivals: [] };
      return res.json();
    } catch {
      return { arrivals: [] };
    }
  }

  connectStream(bbox = null, selectedRoute = null, { onSnapshot, onDelta, onError } = {}) {
    this.closeStream();
    if (typeof EventSource === 'undefined') return null;
    const origin = (typeof window !== 'undefined' && window.location) ? window.location.origin : 'http://localhost:5173';
    const url = this.baseUrl ? new URL(`${this.baseUrl}/api/stream`) : new URL('/api/stream', origin);
    if (bbox) url.searchParams.set('bbox', bbox);
    if (selectedRoute) url.searchParams.set('selectedRoute', String(selectedRoute));
    const es = new EventSource(url.toString());
    this.activeEventSource = es;
    es.addEventListener('snapshot', (ev) => {
      try { if (onSnapshot) onSnapshot(JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener('delta', (ev) => {
      try { if (onDelta) onDelta(JSON.parse(ev.data)); } catch {}
    });
    es.onerror = (err) => {
      if (onError) onError(err);
    };
    return es;
  }

  closeStream() {
    if (this.activeEventSource) {
      try { this.activeEventSource.close(); } catch {}
      this.activeEventSource = null;
    }
  }

  async getDirections(fromStopId, toStopId, depTime = null) {
    const url = new URL(`${this.baseUrl}/api/directions`);
    url.searchParams.set('from', fromStopId);
    url.searchParams.set('to', toStopId);
    if (depTime) url.searchParams.set('time', depTime);
    const res = await fetch(url.toString());
    if (!res.ok) return { count: 0, options: [], routes: [] };
    return res.json();
  }

  async getHealth() {
    try {
      const res = await fetch(`${this.baseUrl}/health`);
      if (!res.ok) return null;
      return res.json();
    } catch {
      return null;
    }
  }
}

export const api = new ApiService();
