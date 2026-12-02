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

export type SourceMode = 'simultaneous' | 'bmtc_primary' | 'chalo_primary' | 'bmtc_only' | 'chalo_only';

function parseSourceMode(raw?: string): SourceMode {
  const v = String(raw || 'simultaneous').trim().toLowerCase();
  if (v === 'bmtc_primary' || v === 'chalo_primary' || v === 'bmtc_only' || v === 'chalo_only') {
    return v;
  }
  return 'simultaneous';
}

const sourceMode = parseSourceMode(process.env.SOURCE_MODE);
const chaloKillSwitch = process.env.CHALO_KILL_SWITCH === '1' || process.env.CHALO_KILL_SWITCH === 'true';
const bmtcKillSwitch = process.env.BMTC_KILL_SWITCH === '1' || process.env.BMTC_KILL_SWITCH === 'true';

export const CONFIG = {
  PORT: parseInt(process.env.PORT || '3001', 10),
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN || '*',
  SOURCE_MODE: sourceMode,
  SOURCE_PRIORITY: (process.env.SOURCE_PRIORITY || (sourceMode === 'chalo_primary' ? 'chalo,bmtc' : 'bmtc,chalo'))
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean),

  BMTC_ENABLED: !bmtcKillSwitch && sourceMode !== 'chalo_only' && process.env.BMTC_ENABLED !== 'false',
  CHALO_ENABLED: !chaloKillSwitch && sourceMode !== 'bmtc_only' && process.env.CHALO_ENABLED !== 'false',
  CHALO_KILL_SWITCH: chaloKillSwitch || sourceMode === 'bmtc_only' || process.env.CHALO_ENABLED === 'false',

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

  // BMTC public mobile WebAPI config (no credentials required)
  BMTC_BASE_URL: process.env.BMTC_BASE_URL || process.env.BMTC_API_BASE_URL || 'https://bmtcmobileapi.karnataka.gov.in/WebAPI',
  BMTC_MAX_REQ_PER_SEC: Math.min(25, Math.max(1, parseInt(process.env.BMTC_MAX_REQ_PER_SEC || '20', 10))),
  BMTC_OVERNIGHT_MAX_REQ_PER_SEC: Math.min(15, Math.max(1, parseInt(process.env.BMTC_OVERNIGHT_MAX_REQ_PER_SEC || '6', 10))),
  BMTC_CONCURRENCY: Math.min(24, Math.max(1, parseInt(process.env.BMTC_CONCURRENCY || process.env.BMTC_REQUEST_CONCURRENCY || '10', 10))),
  BMTC_REQUEST_TIMEOUT_MS: parseInt(process.env.BMTC_REQUEST_TIMEOUT_MS || '10000', 10),
  BMTC_RETRY_COUNT: Math.max(0, parseInt(process.env.BMTC_RETRY_COUNT || '1', 10)),
  BMTC_VIEWPORT_INTERVAL_SEC: Math.max(8, parseInt(process.env.BMTC_VIEWPORT_INTERVAL_SEC || '15', 10)),
  BMTC_HOT_INTERVAL_SEC: Math.max(15, parseInt(process.env.BMTC_HOT_INTERVAL_SEC || process.env.BMTC_POLL_INTERVAL_SEC || '35', 10)),
  BMTC_DISCOVERY_INTERVAL_SEC: Math.max(300, parseInt(process.env.BMTC_DISCOVERY_INTERVAL_SEC || '1200', 10)),
  BMTC_VEHICLE_POLL_ENABLED: process.env.BMTC_VEHICLE_POLL_ENABLED !== 'false',
  BMTC_VEHICLE_POLL_INTERVAL_SEC: Math.max(10, parseInt(process.env.BMTC_VEHICLE_POLL_INTERVAL_SEC || '20', 10)),

  // Bounded per-viewport-vehicle refresh queue (Chalo Vasudha first, BMTC VehicleTripDetails_v2 second)
  VIEWPORT_REFRESH_ENABLED: process.env.VIEWPORT_REFRESH_KILL_SWITCH !== 'true' && process.env.VIEWPORT_REFRESH_ENABLED !== 'false',
  VIEWPORT_REFRESH_MAX_RPS: Math.min(15, Math.max(1, parseFloat(process.env.VIEWPORT_REFRESH_MAX_RPS || '12'))),
  VIEWPORT_REFRESH_STALE_SEC: Math.max(5, parseInt(process.env.VIEWPORT_REFRESH_STALE_SEC || '12', 10)),
  VIEWPORT_REFRESH_COOLDOWN_MS: Math.max(4000, parseInt(process.env.VIEWPORT_REFRESH_COOLDOWN_MS || '8000', 10)),
  VIEWPORT_REFRESH_FOLLOWED_MS: Math.max(2000, parseInt(process.env.VIEWPORT_REFRESH_FOLLOWED_MS || '3000', 10)),

  // Chalo public live-tracking config (no credentials required)
  CHALO_BASE_URL: process.env.CHALO_BASE_URL || 'https://production.zophop.com',
  CHALO_GEOQUERY_URL: process.env.CHALO_GEOQUERY_URL || 'https://geoquery.zophop.com',
  CHALO_ETA_URL: process.env.CHALO_ETA_URL || 'https://chalo.com',
  CHALO_CITY: process.env.CHALO_CITY || 'bengaluru',
  CHALO_AGENCY: process.env.CHALO_AGENCY || 'bmtc',
  CHALO_RADIUS_M: parseInt(process.env.CHALO_RADIUS_M || '5000', 10),
  CHALO_MAX_REQ_PER_SEC: parseInt(process.env.CHALO_MAX_REQ_PER_SEC || '4', 10),
  CHALO_SWEEP_INTERVAL_SEC: parseInt(process.env.CHALO_SWEEP_INTERVAL_SEC || '30', 10),
  CHALO_SOCKET_BATCH_SIZE: parseInt(process.env.CHALO_SOCKET_BATCH_SIZE || '10', 10),
  CHALO_SOCKET_INTERVAL_MS: parseInt(process.env.CHALO_SOCKET_INTERVAL_MS || '250', 10),
  // 0 = dynamically target the full loaded Chalo route catalogue; >0 sets an explicit diagnostic cap
  CHALO_MAX_CONTINUOUS_SUBSCRIPTIONS: Math.max(0, parseInt(process.env.CHALO_MAX_CONTINUOUS_SUBSCRIPTIONS || '0', 10)),
  CHALO_NEARBY_ENABLED: process.env.CHALO_NEARBY_ENABLED === 'true',
  CHALO_VASUDHA_ENABLED: process.env.CHALO_VASUDHA_ENABLED !== 'false',
  CHALO_REQUEST_TIMEOUT_MS: parseInt(process.env.CHALO_REQUEST_TIMEOUT_MS || '10000', 10),
  GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY || '',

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
