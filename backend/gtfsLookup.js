import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GTFS_FILE = path.join(__dirname, 'data', 'gtfs_lookup.json');

class GtfsLookup {
  constructor() {
    this.routes = {};
    this.stops = [];
    this.departures = {};
    this.loaded = false;
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(GTFS_FILE)) {
        const data = JSON.parse(fs.readFileSync(GTFS_FILE, 'utf8'));
        this.routes = data.routes || {};
        this.stops = data.stops || [];
        this.departures = data.departures || {};
        this.loaded = true;
        console.log(`[GTFS] Loaded lookup: ${Object.keys(this.routes).length} routes, ${this.stops.length} stops, ${Object.keys(this.departures).length} departure schedules.`);
      }
    } catch (err) {
      console.warn('[GTFS] Failed to load gtfs_lookup.json:', err.message);
    }
  }

  getRouteOriginDest(routeNo) {
    if (!routeNo) return null;
    const key = String(routeNo).trim();
    if (this.routes[key]) return this.routes[key];
    // Try base route number (e.g. "500-D KBS-CSB" -> "500-D")
    const base = key.split(/\s+/)[0];
    return this.routes[base] || null;
  }

  getScheduledDepartures(routeNo) {
    if (!routeNo) return [];
    const key = String(routeNo).trim();
    if (this.departures[key]) return this.departures[key];
    const base = key.split(/\s+/)[0];
    return this.departures[base] || [];
  }

  searchStops(query, limit = 15) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (const s of this.stops) {
      if (s.name.toLowerCase().includes(q)) {
        out.push({ id: s.id, name: s.name, lat: s.lat, lng: s.lng, source: 'gtfs' });
        if (out.length >= limit) break;
      }
    }
    return out;
  }
}

export const gtfsLookup = new GtfsLookup();
