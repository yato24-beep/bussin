# Bussin Architecture & Module Audit

## Module Audit

### Backend (`backend/`)
| Module | Classification | Role / Action |
|---|---|---|
| `server.js` | **Needed** | Express API (`/api/buses`, `/api/routes`, `/api/route/:id`, `/api/route-geom/:id`, `/api/stops`, `/api/bus/:id`, `/api/fare`, `/api/timetable`, `/api/directions`, `/health`). Removed `/api/debug/waterfall` and `/api/debug/set-rate` (redundant). |
| `supervisor.mjs` | **Needed** | Process supervisor (`--max-old-space-size=512`, restarts on crash). |
| `config.js` | **Needed** | Ports, BMTC base URL, User-Agent, cache file paths. |
| `bmtcClient.js` | **Needed** | Upstream BMTC API client (`SearchByRouteDetails_v4`, `RoutePoints`, `VehicleTripDetails_v2`, `SearchRoute_v2`, `FindNearByBusStop_v2`, `GetFareRoutes`, `GetMobileFareData_v2`). |
| `busRadar.js` | **Needed (Simplified)** | Single steady `8-10 req/s` priority-queue poller (`liveCount * secSinceLastPoll`), circuit breaker, polyline snapping, unified live/delayed counts. Removed `isIdle` throttle (harmful) and `hot/cold/demoted` tier queues (redundant). |
| `routePathService.js` | **Needed (Simplified)** | Builds & caches directional polylines from BMTC `RoutePoints` / disk shapes / stop sequences, projects fixes to `s`. Removed OSRM external routing fallback (redundant). |
| `routeStore.js` | **Needed** | Persists & searches routes and stops (`routes_cache.json`, `stops_cache.json`, `route_stops_cache.json`). |
| `priorityLane.js` | **Needed** | Immediate high-priority fetch when a user opens a specific route or bus card. |
| `gtfsLookup.js` | **Needed** | Static GTFS origin/destination, stops, and departure schedules. |
| `journeyPlanner.js` | **Needed** | RAPTOR transit routing across merged BMTC + GTFS stops. |
| `directBusFinder.js` | **Needed** | Direct route search between origin/destination stops. |
| `fareCalculator.js` | **Needed** | BMTC stage/service fare calculation. |
| `unverifiedFares.js` | **Needed** | Fallback fare table when official fare API is unavailable. |
| `routeClassifier.js` & `classification.config.js` | **Needed** | Categorizes buses into `standard`, `ac`, `express`, `feeder`. |
| `timeUtils.js` | **Needed** | IST timestamp parsing (`DD-MM-YYYY HH:MM:SS`). |
| `mapProxy.js` & `rateLimiter.js` | **Needed** | CARTO/OFM basemap proxy & API rate limiting. |

### Frontend (`frontend/src/`)
| Module | Classification | Role / Action |
|---|---|---|
| `app.js` | **Needed** | Main UI, 3 s `/api/buses` polling, incremental bus card patching, outage banner, journey planner. |
| `radarMap.js` | **Needed** | MapLibre GL map, single-pill-per-bus canvas overlay, pan-attached arrows/pills, route line & chevrons. |
| `busInterpolator.js` | **Needed (Simplified)** | Real-fix delayed interpolation along route polylines (`realGapMs`, frame-rate-independent `dt`, zero extrapolation). Removed `GLIDE_MAX_SEC` / `setGlideMaxSec` clamps (redundant). |
| `api.js` | **Needed** | Fetch client with `6 s` `AbortController` timeout & ETag caching. |
| `stopEta.js` | **Needed** | Next stop from `s` (`stop.s > bus.s`) and speed-based ETA formula (floor `8 km/h`). |
| `fleetCounts.js` | **Needed** | Fleet filter counts aligned with backend `counts`. |
| `busIcons.js` & `icons.js` | **Needed** | Pre-rendered badge/pill canvas & SVG icons. |
| `renderBenchmark.js` | **Redundant** | Unused dev benchmark helper (can be removed). |

### Scripts (`scripts/`, `scratch/`)
- Canonical smoke verification: `scripts/smoke.mjs` (prints `liveCount`, `% snapped`, `% with direction`, `% with next stop`, `req/s`, `emptyShare`, and exits non-zero if any is 0).
- Temporary `scratch/` scripts removed to keep the workspace clean.

## Architecture Overview
1. **Steady Poller (`busRadar.js`)**: Runs continuously at `~8-10 req/s` (`2..10` adaptive workers, no idle slowdown) using a single priority queue scored by `(lastLiveCount || 1) * secSinceLastPoll`. Routes returning `"Data not found"` receive a `300 s` cooldown. Circuit breaker opens on `> 50%` empty among recently-live routes or `5` consecutive trunk empties (`1 -> 2 -> 5 -> 10 -> 20 min` backoff).
2. **Road Alignment (`routePathService.js`)**: Preloads `route_shapes_cache.json`, `parent_dir_map.json`, and `route_stops_cache.json` at startup with zero upstream calls. Every fix is projected onto its route's directional polyline in the backend (`s`, `heading`, `perpDist`). Buses `> 60 m` from their line hold their last good `s` and are marked `off-route`.
3. **Real-Fix Motion (`busInterpolator.js`)**: Single `requestAnimationFrame` loop interpolates each bus along its polyline between its two latest real fixes over the real timestamp gap (`glideDurMs >= realGapMs`), never extrapolating and never exceeding `1.15x` real speed.
4. **Incremental Card & Unified Counts (`app.js`)**: `/health`, `/api/buses`, chips, and status line share one backend definition (`LIVE_AGE_SEC = max(150, rp95 + 30)`, dimmed up to `300 s`). Card DOM updates patch only changed text nodes/classes in place.
