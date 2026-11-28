# BMTC Live Bus Radar & Route Finder - Backend

High-performance, memory-safe Node.js / Express backend with zero database requirement. Designed specifically for Render's free tier (512 MB RAM limit, running within `< 300 MB` RAM using `--max-old-space-size=384`).

## Features
- **Route Catalog Autodiscovery**: Automatically queries `SearchRoute_v2` with `0-9` and `a-z`, de-duplicates route parent IDs, caches to disk, and refreshes daily.
- **Controlled Background Poller**: Concurrency-limited (6-8 workers) rotating queue across Bengaluru bus routes with jitter and backoff. Never triggers upstream requests per visitor.
- **Priority Lane**: User-selected active routes poll every 3 seconds with in-memory de-duplication shared across all concurrent viewers.
- **Memory-Safe Compact Map**: In-memory map dropping buses inactive for 2+ minutes. Serializes into an ultra-lean array-of-arrays payload with gzip and ETag caching.
- **Direct-Bus Finder**: Finds all direct bus connections between two stops with distance, fare calculation, and approaching live vehicles.
- **In-Memory Rate Limiter**: IP-based sliding window protection with zero external dependencies.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3001` (Render sets `10000`) | Listening port |
| `FRONTEND_ORIGIN` | `*` | Origin allowed for CORS (e.g. `https://your-app.netlify.app`) |
| `POLLER_CONCURRENCY` | `6` | Max concurrent background poller requests |
| `BMTC_BASE_URL` | `https://bmtcmobileapi.karnataka.gov.in/WebAPI` | BMTC API Base URL |

## Local Development

```bash
cd backend
npm install
npm run dev
```

Server starts on `http://localhost:3001`.

## Endpoints

- `GET /health` - System metrics, memory usage, poller statistics.
- `GET /api/buses?bbox=minLng,minLat,maxLng,maxLat` - Compact live buses array.
- `GET /api/routes?q=500` - Route autocomplete search.
- `GET /api/route/:id` - Full polyline coordinates, ordered stops, and live buses for a route.
- `GET /api/stops?q=Majestic` - Bus stop search.
- `GET /api/bus/:id` - Individual bus telemetry and trip status.
- `GET /api/directions?from=:fromId&to=:toId` - Direct bus transit finder.
- `GET /api/fare?from=:fromId&to=:toId&routeId=:routeId` - Fare calculation.
- `GET /api/timetable?routeId=:routeId` - Scheduled trips for route.
