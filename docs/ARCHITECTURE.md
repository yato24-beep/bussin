# bussin Architecture

## Backend (`backend/src/`, TypeScript + Fastify + undici)
- **Source Adapters (`src/sources/`)**:
  - `BmtcAdapter`: `undici.Pool` keep-alive client against BMTC Web API (`SearchByRouteDetails_v4`, `VehicleTripDetails_v2`, `RoutePoints`, etc.) under a shared `TokenBucket` (`<= 8 req/s` day, `4 req/s` `23:00–05:00 IST`).
  - `ChaloAdapter`: Built from the owner-supplied Namma BMTC 2.0 OpenAPI 3.1.0 spec; fails clearly with `ChaloNotConfiguredError` until `CHALO_ACCESS_TOKEN` and `CHALO_USER_ID` are provided.
  - `SourceArbiter`: Per-bus newest-`fixTs` arbiter with speed+heading tie-breaker and per-source health degradation tracking.
- **Min-Heap Scheduler (`src/scheduler.ts`)**:
  - Priority min-heap by `dueAt` with tiers: viewer-bbox (`~20 s`), live (`~40 s` scaled by observed fix interval), scheduled-but-empty (`~5 min`), dead (`15–30 min`), and `<= 10%` discovery budget.
  - Little's-law concurrency (`ceil(rate * p50 * 1.3)`), sliding-window (`>= 5%`) error backoff, and `+1 / 10 s` ramp when error rate `< 2%`.
- **Struct-of-Arrays State (`src/busState.ts`) & Offline Geometry (`scripts/buildGeometry.ts`, `src/geometryStore.ts`)**:
  - `7,500`-slot typed-array store + `0.02°` spatial grid index + per-route/hour `Float32Array` speed profiles.
  - No runtime OSM road graph: offline `buildGeometry.ts` precomputes quantized corridors and stop `s` distances into `backend/data/geom_bundle.json`.
- **Delivery (`src/server.ts`) & ETAs (`src/etaEngine.ts`)**:
  - `GET /api/stream?bbox=&selectedRoute=` SSE snapshot + 1 s deltas with per-client backpressure queue and `200`-client cap; `GET /api/buses` polling fallback.
  - `GET /api/stop/:id/arrivals` and `GET /api/bus/:id` with monotone-smoothed ETAs (`reported | predicted | scheduled`).
  - Graceful degradation when RSS `> 380 MB` (sheds viewer-tier polling, caps SSE clients at `50`).

## Frontend (`frontend/src/`)
- **Map Layer (`src/maps/`)**: `GoogleMapAdapter` (`@googlemaps/js-api-loader` + `@deck.gl/google-maps` `GoogleMapsOverlay` with `IconLayer`, `TextLayer` + `CollisionFilterExtension`, `PathLayer`) with automatic fallback to `RadarMap` (MapLibre + CARTO/OFM) on missing key, `gm_authFailure`, quota error, or `8 s` timeout.
- **Motion Engine (`src/busInterpolator.js`)**: Latest-fix dead reckoning (`s(t) = s_fix + v_est * (serverNow - fixTs)`, bounded `<= 120 s`, monotone, `<= 1.5 s` critically-damped correction, `> 150 m` cross-fade).
