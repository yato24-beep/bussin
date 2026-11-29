import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env securely
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    if (typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(envPath);
    } else {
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
  }
} catch (e) {}

export const CONFIG = {
  PORT: process.env.PORT || 3001,
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN || '*',
  BMTC_BASE_URL: process.env.BMTC_BASE_URL || 'https://bmtcmobileapi.karnataka.gov.in/WebAPI',
  POLLER_CONCURRENCY: parseInt(process.env.POLLER_CONCURRENCY || '8', 10),
  POLLER_MAX_REQ_PER_SEC: parseInt(process.env.POLLER_MAX_REQ_PER_SEC || '8', 10),
  LIVE_MAX_AGE_SEC: 300,
  DELAYED_MAX_AGE_SEC: 1800,
  PARKED_AFTER_SEC: 1800,
  STORE_RETENTION_SEC: 3600,
  BUS_TTL_MS: 300 * 1000, // 5 minutes TTL
  ROUTES_CACHE_FILE: path.join(__dirname, 'data', 'routes_cache.json'),
  STOPS_CACHE_FILE: path.join(__dirname, 'data', 'stops_cache.json'),
  ROUTE_STOPS_CACHE_FILE: path.join(__dirname, 'data', 'route_stops_cache.json'),
  ACTIVE_ROUTES_FILE: path.join(__dirname, 'data', 'active_routes.json'),
  SEED_ROUTES_FILE: path.join(__dirname, 'data', 'seed_routes.json'),
  ROUTE_HOURLY_FILE: path.join(__dirname, 'data', 'route_hourly_stats.json'),
  FLEET_SNAPSHOT_FILE: path.join(__dirname, 'data', 'fleet_snapshot.json'),
  RATE_STATE_FILE: path.join(__dirname, 'data', 'rate_state.json'),
  TILE_USAGE_FILE: path.join(__dirname, 'data', 'tile_usage.json'),
  USER_AGENT: 'bussin/1.0 (community project)',
  MAP_USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  BASEMAP_PROVIDER: process.env.BASEMAP_PROVIDER || 'carto', // 'carto' | 'openfreemap'
  CARTO_API_KEY: process.env.CARTO_API_KEY || '',
  CARTO_REFERER: process.env.CARTO_REFERER || ''
};
