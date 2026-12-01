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

  classifyError(errOrStatus) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
    if (typeof errOrStatus === 'number') {
      if (errOrStatus === 400) return 'http_400';
      if (errOrStatus === 401) return 'http_401';
      if (errOrStatus === 403) return 'http_403';
      if (errOrStatus === 404) return 'http_404';
      if (errOrStatus === 429) return 'http_429';
      if (errOrStatus === 500) return 'http_500';
      if (errOrStatus === 502 || errOrStatus === 503) return 'http_503';
      return 'network_error';
    }
    if (errOrStatus?.name === 'AbortError' || errOrStatus?.name === 'TimeoutError') return 'timeout';
    if (typeof errOrStatus?.status === 'number') return this.classifyError(errOrStatus.status);
    return 'network_error';
  }

  async searchRoutes(q) {
    this.lastSearchError = null;
    try {
      const res = await fetch(`${this.baseUrl}/api/routes?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        this.lastSearchError = this.classifyError(res.status);
        return [];
      }
      const data = await res.json();
      return data.routes || [];
    } catch (err) {
      this.lastSearchError = this.classifyError(err);
      return [];
    }
  }

  async getRouteDetails(routeId) {
    const res = await fetch(`${this.baseUrl}/api/route/${routeId}`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.code = this.classifyError(res.status);
      throw err;
    }
    return res.json();
  }

  async searchStops(q) {
    this.lastSearchError = null;
    try {
      const res = await fetch(`${this.baseUrl}/api/stops?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        this.lastSearchError = this.classifyError(res.status);
        return [];
      }
      const data = await res.json();
      return data.stops || [];
    } catch (err) {
      this.lastSearchError = this.classifyError(err);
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
    try {
      const origin = (typeof window !== 'undefined' && window.location) ? window.location.origin : 'http://localhost:5173';
      const url = this.baseUrl ? new URL(`${this.baseUrl}/api/directions`) : new URL('/api/directions', origin);
      url.searchParams.set('from', fromStopId);
      url.searchParams.set('to', toStopId);
      if (depTime) url.searchParams.set('time', depTime);
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(10000) });
      if (!res.ok) {
        return { errorCode: this.classifyError(res.status), directRoutes: [], options: [] };
      }
      return res.json();
    } catch (err) {
      return { errorCode: this.classifyError(err), directRoutes: [], options: [] };
    }
  }

  async getFare(fromStopId, toStopId, routeNo = '') {
    try {
      const origin = (typeof window !== 'undefined' && window.location) ? window.location.origin : 'http://localhost:5173';
      const url = this.baseUrl ? new URL(`${this.baseUrl}/api/fare`) : new URL('/api/fare', origin);
      url.searchParams.set('from', fromStopId);
      url.searchParams.set('to', toStopId);
      if (routeNo) url.searchParams.set('routeNo', routeNo);
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return { errorCode: this.classifyError(res.status) };
      return res.json();
    } catch (err) {
      return { errorCode: this.classifyError(err) };
    }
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

  async fetchRouteGeoms(ids = []) {
    if (!Array.isArray(ids) || ids.length === 0) return { geoms: {} };
    try {
      const res = await fetch(`${this.baseUrl}/api/route-geoms?ids=${ids.join(',')}`);
      if (!res.ok) return { geoms: {} };
      return res.json();
    } catch {
      return { geoms: {} };
    }
  }

  reportViewport(bbox, followedBusId = null) {
    const followed = followedBusId ? `&followedBusId=${encodeURIComponent(followedBusId)}` : '';
    return fetch(`${this.baseUrl}/api/viewport?bbox=${encodeURIComponent(bbox)}${followed}`, { method: 'POST' }).catch(() => {});
  }

  async getRoadDistance(fromLat, fromLng, toLat, toLng) {
    try {
      const res = await fetch(`${this.baseUrl}/api/road-distance?fromLat=${fromLat}&fromLng=${fromLng}&toLat=${toLat}&toLng=${toLng}`);
      if (!res.ok) return null;
      return res.json();
    } catch {
      return null;
    }
  }

  async getDebugInfo() {
    try {
      const res = await fetch(`${this.baseUrl}/debug`);
      if (!res.ok) return null;
      return res.json();
    } catch {
      return null;
    }
  }
}

export const api = new ApiService();
