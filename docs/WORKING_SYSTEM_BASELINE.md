# Working System Baseline (`bussin`)

**Captured:** 2026-12-01  
**Baseline Git HEAD:** `3ca2f6d` (`checkpoint before chalo`)  
**Purpose:** Permanent technical snapshot of the working live bus tracking system prior to frontend-only UI fixes.

---

## 1. System Architecture

### 1.1 Backend (`backend/`)
- **Runtime & Framework:** Node.js (`>=20.0.0`) with TypeScript (`dist/src/server.js`, `--max-old-space-size=300`) and Fastify (`@fastify/cors`, `@fastify/compress`).
- **Core Services & Responsibilities:**
  - `backend/src/server.ts`: HTTP + SSE server (`:3001`), static catalog/geometry endpoints, map tile proxy, and `/debug/*` operational endpoints.
  - `backend/src/busState.ts` (`BusStateStore`): Struct-of-Arrays (SoA) typed-array store (`MAX_BUS_SLOTS = 15000`) holding live/delayed/parked vehicle telemetry, cross-provider slot consolidation, dirty-flag tracking for SSE deltas, 3-miss/3-minute ghost-bus retirement, snapshot persistence (`data/fleet_snapshot.json`), and forensic ping-ledger instrumentation.
  - `backend/src/geometryStore.ts`: Loads `data/geom_bundle.json` (5,436 route corridors), performs heading-aware polyline snapping (`perpDist`, `s` chainage, detour detection).
  - `backend/routeStore.js`: Manages BMTC routes (`routes_cache.json`), stops (`stops_cache.json`), stop sequences (`route_stops_cache.json`), and route/stop search.
  - `backend/src/sources/bmtcManager.ts` / `bmtcFeed.ts` / `bmtcClient.ts`: BMTC Mobile WebAPI polling (`SearchByRouteDetails_v4`, `VehicleTripDetails_v2`, `GetAllRouteList`, `SearchRoute_v2`, `ListVehicles`, `RoutePoints`, `GetPathDetails`) with circuit breaker and token-bucket rate limiting.
  - `backend/src/sources/chaloManager.ts` / `chaloSocket.ts` / `chaloCatalogue.ts` / `chaloDiscovery.ts` / `chaloClient.ts`: Chalo CRTS Socket.IO (`crtslb.chalo.com`) full-catalogue route subscriptions + Vasudha REST GPS lookup (`/vasudha/location/...`).
  - `backend/src/sources/viewportRefresher.ts`: Bounded per-viewport-vehicle refresh queue (`<= 5 req/s` combined) polling stale (`>20s`) in-view buses (Chalo Vasudha first, BMTC `VehicleTripDetails_v2` second).
  - `backend/src/sources/arbiter.ts` (`SourceArbiter`): Multi-source timestamp/confidence acceptance arbitration (`decideAcceptance`) and source health tracking.
  - `backend/src/etaEngine.ts`: Upcoming stop ETA computation.
  - `backend/mapProxy.js`: Cached basemap style, sprite, font, and vector/Google tile proxying.

### 1.2 Frontend (`frontend/`)
- **Build & Runtime:** Vite (`:5173` dev proxy `/api` & `/health` -> `http://localhost:3001`; `:4173` preview), MapLibre GL JS (with CARTO / OpenFreeMap basemap proxy and optional Google Maps fallback).
- **Modules:**
  - `frontend/src/app.js` (`BussinApp`): Drawer UI (Routes, Directions/Journey Planner, Bus Card, Stop Card, Cluster Card), fleet counters, search & filters, theme/language toggles, SSE/polling orchestration.
  - `frontend/src/api.js` (`ApiService`): REST & `EventSource` SSE client.
  - `frontend/src/busInterpolator.js` (`BusInterpolator`): Buffered chase interpolation, road-corridor snapping, dead-reckoning bounds, and marker GeoJSON generation.
  - `frontend/src/radarMap.js` (`RadarMap`): Map rendering, bus/stop layers, selection/follow camera behavior.
  - `frontend/src/cardHonesty.js`: Freshness-honest speed (`< 60s` live vs muted `Last known ...`) and single `"Position updated ..."` formatter.
  - `frontend/src/fleetCounts.js`, `frontend/src/stopEta.js`, `frontend/src/busIcons.js`, `frontend/src/icons.js`.

### 1.3 Frontend ↔ Backend Communication & Live Position Flow
1. **Cold load:** `index.html` pre-fetches `GET /api/buses`; `app.js` connects `EventSource` to `GET /api/stream?bbox=...&selectedRoute=...` (falling back to `GET /api/buses` polling if SSE errors).
2. **Initial & delta frames:** Backend emits `event: snapshot` on connect and `event: delta` every `1000ms` for dirty slots (`busState.getCompactPayload(..., onlyDirty=true)`), encoding each bus as a compact 31-element tuple (`[id, plate, routeNo, lat, lng, heading, speedKmH, typeCode, nextStop, eta, ageSec, isDetour, [], isExpress, routeParentId, dirStr, s, speedMs, fixTs, isSnapped, typeClass, subFamily, ..., stateStr, hasGeom]`).
3. **Viewport feedback:** Frontend posts `POST /api/viewport?bbox=...&followedBusId=...` on moveend and every `8s`, triggering immediate priority updates in `bmtcManager`, `chaloManager`, and `viewportRefresher`.
4. **Map rendering:** `BusInterpolator.updateTelemetry()` ingests snapshot/delta tuples, fetches missing route corridors via `GET /api/route-geoms?ids=...`, and `step()` updates GeoJSON sources rendered by `RadarMap`.

### 1.4 Backend API Endpoints Consumed by Frontend
- `GET /api/stream` (SSE `snapshot` / `delta`)
- `GET /api/buses` (full/bbox compact JSON snapshot, gzip/brotli pre-serialized when unfiltered)
- `POST /api/viewport`, `GET /api/viewport`
- `GET /api/routes?q=...`, `GET /api/route/:id`, `GET /api/route-geom/:id`, `GET /api/route-geoms?ids=...`
- `GET /api/stops?q=...` (and `lat/lng` nearby), `GET /api/stop/:id/arrivals`
- `GET /api/bus/:id`, `GET /api/fare`, `GET /api/directions?from=...&to=...`
- `GET /api/map/:provider/style.json`, `sprite*`, `fonts/:fontstack/:range.pbf`, `tiles/:z/:x/:y.mvt`, `GET /api/map/google/*`
- `GET /health`

---

## 2. Live Tracking Configuration

- **Source Mode & Priority:** `SOURCE_MODE = simultaneous`, `SOURCE_PRIORITY = ['bmtc', 'chalo']`, both `BMTC_ENABLED = true` and `CHALO_ENABLED = true`.
- **BMTC Integration:**
  - Base URL: `https://bmtcmobileapi.karnataka.gov.in/WebAPI`
  - Concurrency: `10` workers (`BMTC_CONCURRENCY`), max rate `12 req/s` (`BMTC_MAX_REQ_PER_SEC`; `6 req/s` overnight).
  - Tiers: Viewport routes `15s` (`BMTC_VIEWPORT_INTERVAL_SEC`), Hot routes `35s` (`BMTC_HOT_INTERVAL_SEC`), Cold discovery `1200s` (`BMTC_DISCOVERY_INTERVAL_SEC`), Vehicle enrichment `20s` (`BMTC_VEHICLE_POLL_INTERVAL_SEC`), Request timeout `10000ms`, Retries `1`.
- **Chalo Integration:**
  - Socket.IO CRTS (`crtslb.chalo.com`) targeting the full loaded catalogue (`CHALO_MAX_CONTINUOUS_SUBSCRIPTIONS = 0` -> dynamic full catalogue), paced in batches of `10` every `250ms` (`CHALO_SOCKET_BATCH_SIZE` / `CHALO_SOCKET_INTERVAL_MS`).
  - Vasudha REST GPS lookup (`CHALO_VASUDHA_ENABLED = true`, HTTP max `4 req/s`, Vasudha bucket `2 req/s`, timeout `10000ms`); nearby grid sweep disabled by default (`CHALO_NEARBY_ENABLED = false`).
- **Viewport Vehicle Refresher (`ViewportVehicleRefresher`):**
  - Enabled (`VIEWPORT_REFRESH_ENABLED = true`), combined cap `5 req/s` (`VIEWPORT_REFRESH_MAX_RPS = 5`), triggers on in-view buses with age `> 20s` (`VIEWPORT_REFRESH_STALE_SEC`), normal cooldown `12000ms` (with exponential backoff up to `90000ms`), followed bus cooldown `4000ms`, Chalo Vasudha first then BMTC `VehicleTripDetails_v2` (resolving missing `bmtcVehicleId` via `ListVehicles` with 30m negative cache). Stops refreshing buses that leave active viewports.
- **Identity Resolution & Duplicate Prevention:**
  - Canonical authority order: `BMTC:VEHICLE:<id>` > `CHALO:VEHICLE:<id>` > `CHALO:DEVICE:<id>` > `CHALO:STREAM:<id>` > `CHALO:PLATE:<plate>`.
  - `findCompatibleSlot()` + `canSlotsConsolidate()` + `mergeDuplicateSlots()` consolidate compatible opposite-provider and cached snapshot slots while preserving strict separation for conflicting same-provider strong IDs or simultaneous (`<= 60s`) `> 1500m` splits.
- **GPS Freshness & Arbitration:**
  - `LIVE_MAX_AGE_SEC = 120`, `DELAYED_MAX_AGE_SEC = 1800`, `PARKED_AFTER_SEC = 1800`, `STORE_RETENTION_SEC = 43200`.
  - Future timestamps `> +10s` clamped to server clock.
  - `SourceArbiter.decideAcceptance()`: recency (`incoming.fixTs > existingFixTs`) wins unconditionally across `verified_gps` and `source_reported`; only `inferred_receive` is blocked by fresher valid fixes (`< 120s` or `< 15m` move).

---

## 3. Current Environment Configuration

*(All secrets redacted; `.env` files remain unmodified.)*

### 3.1 Configured in `backend/.env`
| Variable | Configured Value | Controls |
|---|---|---|
| `CARTO_API_KEY` | `[REDACTED]` | Optional CARTO basemap vector tile/style key |
| `PORT` | `3001` | Fastify HTTP/SSE listen port |
| `FRONTEND_ORIGIN` | `http://localhost:5173,http://127.0.0.1:5173,http://192.168.1.7:5173` | CORS / origin configuration |

### 3.2 Configured in `frontend/.env`
| Variable | Configured Value | Controls |
|---|---|---|
| `VITE_GOOGLE_MAPS_API_KEY` | `[REDACTED]` | Optional Google Maps JS/tile fallback key |
| `VITE_GOOGLE_MAP_ID` | `(empty)` | Optional Google Map style ID |

### 3.3 Code Defaults in `backend/src/config.ts` (when env vars are unset)
- `SOURCE_MODE`: `'simultaneous'` (`SOURCE_PRIORITY`: `'bmtc,chalo'`)
- `BMTC_ENABLED`: `true` (`BMTC_KILL_SWITCH`: `false`)
- `CHALO_ENABLED`: `true` (`CHALO_KILL_SWITCH`: `false`)
- `MAX_RSS_MB`: `380`, `SSE_MAX_CLIENTS`: `200`, `SSE_DEGRADED_CLIENTS`: `50`
- `BASEMAP_PROVIDER`: `'carto'`
- `BMTC_BASE_URL`: `'https://bmtcmobileapi.karnataka.gov.in/WebAPI'`
- `BMTC_MAX_REQ_PER_SEC`: `12`, `BMTC_OVERNIGHT_MAX_REQ_PER_SEC`: `6`, `BMTC_CONCURRENCY`: `10`, `BMTC_REQUEST_TIMEOUT_MS`: `10000`, `BMTC_RETRY_COUNT`: `1`
- `BMTC_VIEWPORT_INTERVAL_SEC`: `15`, `BMTC_HOT_INTERVAL_SEC`: `35`, `BMTC_DISCOVERY_INTERVAL_SEC`: `1200`, `BMTC_VEHICLE_POLL_ENABLED`: `true`, `BMTC_VEHICLE_POLL_INTERVAL_SEC`: `20`
- `VIEWPORT_REFRESH_ENABLED`: `true`, `VIEWPORT_REFRESH_MAX_RPS`: `5`, `VIEWPORT_REFRESH_STALE_SEC`: `20`, `VIEWPORT_REFRESH_COOLDOWN_MS`: `12000`, `VIEWPORT_REFRESH_FOLLOWED_MS`: `4000`
- `CHALO_BASE_URL`: `'https://production.zophop.com'`, `CHALO_GEOQUERY_URL`: `'https://geoquery.zophop.com'`, `CHALO_ETA_URL`: `'https://chalo.com'`, `CHALO_CITY`: `'bengaluru'`, `CHALO_AGENCY`: `'bmtc'`, `CHALO_RADIUS_M`: `5000`, `CHALO_MAX_REQ_PER_SEC`: `4`, `CHALO_SWEEP_INTERVAL_SEC`: `30`, `CHALO_SOCKET_BATCH_SIZE`: `10`, `CHALO_SOCKET_INTERVAL_MS`: `250`, `CHALO_MAX_CONTINUOUS_SUBSCRIPTIONS`: `0`, `CHALO_NEARBY_ENABLED`: `false`, `CHALO_VASUDHA_ENABLED`: `true`, `CHALO_REQUEST_TIMEOUT_MS`: `10000`

### 3.4 Frontend Config (`frontend/config.js`)
- `API_BASE_URL`: uses `window.BMTC_API_URL`, else `VITE_API_URL`, else `''` on Vite `:5173` (proxied), else `http://<hostname>:3001`.

---

## 4. Current Working Functionality & Known UI Issues

### Confirmed Working
- Live bus map & markers (MapLibre GL + `RadarMap` + `BusInterpolator` buffered chase motion).
- Live SSE (`1s` deltas) + `/api/buses` fallback + `/api/viewport` prioritization.
- Bus details cards with `< 60s` live speed vs muted `"Last known ..."` (`cardHonesty.js`) and single `"Position updated ..."` age line.
- Fleet count pills, category/sub-family filters, theme toggle (light/dark), responsive desktop/mobile drawer shell.
- Diagnostics endpoints (`/health`, `/debug/sources`, `/debug/identity`, `/debug/coverage`, `/debug/vehicle/:query`, `/debug/ledger/*`) and kill switches (`/debug/*/kill|resume`).

### Known Frontend UI Issues (To Fix in Part B)
1. **Journey planner dropdown:** Overflows/clips, triggers horizontal scrollbars, overlaps surrounding controls, poor keyboard/outside-click handling.
2. **Plan Journey button & results:** `ApiService.getDirections()` calls `new URL('/api/directions')` when `baseUrl === ''`, throwing `Invalid URL`; also response handling (`directRoutes` vs `options`), loading/empty/error states, and stop-ID selection need fixing.
3. **Search bar & options:** Input/clear/suggestions/filter interactions and keyboard navigation need auditing and repair.
4. **Header brand icon:** Currently renders a small bus SVG icon instead of a blue-and-white `bussin` logo in the existing brand font.
5. **Browser tab title:** `frontend/index.html` uses `<title>bussin — live bengaluru bus radar</title>` (contains an em dash instead of `bussin live bengaluru`).
6. **Kannada translation:** Only partially translates UI labels; misses dynamic strings, placeholders, cards, map controls, tooltips, empty/error states, and full dictionary coverage.

---

## 5. Baseline Protection Snapshot

- **Git HEAD Commit:** `3ca2f6d` (`checkpoint before chalo`)
- **Working-Tree Status at Baseline:**
  - Modified tracked files: `backend/README.md`, `backend/data/fleet_snapshot.json`, `backend/data/route_last_active.json`, `backend/data/route_stops_cache.json`, `backend/data/stops_cache.json`, `backend/data/tile_usage.json`, `backend/mapProxy.js`, `backend/package-lock.json`, `backend/package.json`, `backend/routeClassifier.js`, `backend/routeStore.js`, `backend/src/busState.ts`, `backend/src/config.ts`, `backend/src/geometryStore.ts`, `backend/src/server.ts`, `backend/src/sources/arbiter.ts`, `backend/src/sources/types.ts`, `frontend/src/app.js`, `frontend/src/busInterpolator.js`, `frontend/src/fleetCounts.js`, `frontend/src/radarMap.js`.
  - Deleted tracked files: `backend/scripts/probe_route.mjs`, `backend/src/scheduler.ts`, `backend/src/sources/bmtcAdapter.ts`, `backend/src/sources/chaloAdapter.ts`.
  - Untracked files: `backend/data/chalo_routes_cache.json`, `backend/data/chalo_stops_cache.json`, `backend/scripts/probe_chalo.mjs`, `backend/scripts/probe_chalo_socket.mjs`, `backend/src/sources/bmtcClient.ts`, `backend/src/sources/bmtcFeed.ts`, `backend/src/sources/bmtcManager.ts`, `backend/src/sources/chaloCatalogue.ts`, `backend/src/sources/chaloClient.ts`, `backend/src/sources/chaloDiscovery.ts`, `backend/src/sources/chaloManager.ts`, `backend/src/sources/chaloSocket.ts`, `backend/src/sources/viewportRefresher.ts`, `backend/tests/chalo.test.mjs`, `backend/tests/pipeline.test.mjs`, `frontend/src/cardHonesty.js`.
- **Verified Build & Test Results at Baseline:**
  - `cd backend && npm run build`: `tsc` exit code `0`.
  - `cd backend && npm test`: `32/32` passing (`node --test tests/*.test.mjs`).
  - `cd frontend && npm run build`: Vite production build succeeded (`20` modules transformed, `2.97s`).
