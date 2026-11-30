import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = fs.existsSync(path.resolve(__dirname, '..', 'data', 'geom_bundle.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(BACKEND_ROOT, 'data');

// Load backend/.env safely without logging secrets
try {
  const envPath = path.join(BACKEND_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const idx = trimmed.indexOf('=');
        const k = trimmed.slice(0, idx).trim();
        const v = trimmed.slice(idx + 1).trim();
        if (!process.env[k]) process.env[k] = v;
      }
    }
  }
} catch {}

export const CONFIG = {
  PORT: parseInt(process.env.PORT || '3001', 10),
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN || '*',
  BMTC_BASE_URL: process.env.BMTC_BASE_URL || 'https://bmtcmobileapi.karnataka.gov.in/WebAPI',
  POLLER_CONCURRENCY: parseInt(process.env.POLLER_CONCURRENCY || '16', 10),
  POLLER_MAX_REQ_PER_SEC: Math.min(25, parseInt(process.env.POLLER_MAX_REQ_PER_SEC || '15', 10)),
  OVERNIGHT_MAX_REQ_PER_SEC: parseInt(process.env.OVERNIGHT_MAX_REQ_PER_SEC || '10', 10),
  POLLER_KILL_SWITCH: process.env.POLLER_KILL_SWITCH === '1' || process.env.POLLER_KILL_SWITCH === 'true',

  // Single source of truth for bus freshness states
  // Live <= 2 min (120 s), Delayed 2-30 min, Parked > 30 min (retained up to 12 h while upstream returns them)
  LIVE_MAX_AGE_SEC: 120,
  DELAYED_MAX_AGE_SEC: 1800,
  PARKED_AFTER_SEC: 1800,
  STORE_RETENTION_SEC: 43200,

  // Render memory & SSE limits
  MAX_RSS_MB: parseInt(process.env.MAX_RSS_MB || '380', 10),
  SSE_MAX_CLIENTS: parseInt(process.env.SSE_MAX_CLIENTS || '200', 10),
  SSE_DEGRADED_CLIENTS: 50,

  USER_AGENT: 'bussin/2.0 (community transit tracker)',
  MAP_USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  BASEMAP_PROVIDER: process.env.BASEMAP_PROVIDER || 'carto',
  CARTO_API_KEY: process.env.CARTO_API_KEY || '',
  CARTO_REFERER: process.env.CARTO_REFERER || '',

  // Chalo credentials (env only; never logged or committed)
  CHALO_ACCESS_TOKEN: process.env.CHALO_ACCESS_TOKEN || '',
  CHALO_USER_ID: process.env.CHALO_USER_ID || '',
  CHALO_CITY: process.env.CHALO_CITY || 'bengaluru',
  CHALO_MAX_REQ_PER_SEC: parseInt(process.env.CHALO_MAX_REQ_PER_SEC || '4', 10),

  // Data paths
  DATA_DIR,
  ROUTES_CACHE_FILE: path.join(DATA_DIR, 'routes_cache.json'),
  STOPS_CACHE_FILE: path.join(DATA_DIR, 'stops_cache.json'),
  ROUTE_STOPS_CACHE_FILE: path.join(DATA_DIR, 'route_stops_cache.json'),
  ROUTE_SHAPES_CACHE_FILE: path.join(DATA_DIR, 'route_shapes_cache.json'),
  GEOM_BUNDLE_FILE: path.join(DATA_DIR, 'geom_bundle.json'),
  ACTIVE_ROUTES_FILE: path.join(DATA_DIR, 'active_routes.json'),
  ROUTE_HOURLY_FILE: path.join(DATA_DIR, 'route_hourly_stats.json'),
  FLEET_SNAPSHOT_FILE: path.join(DATA_DIR, 'fleet_snapshot.json'),
  TILE_USAGE_FILE: path.join(DATA_DIR, 'tile_usage.json')
} as const;
