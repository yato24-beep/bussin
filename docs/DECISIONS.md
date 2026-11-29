# Architecture & Engineering Decisions

## Phase 0
1. **BMTC Bulk Probe**: `ListVehicles` (`6,976` rows) only returns `{ vehicleid, vehicleregno }` without coordinates; `AroundBusStops` returns `404`. Therefore BMTC live tracking uses per-route `SearchByRouteDetails_v4` under a shared token bucket (`<= 8 req/s` day, `4 req/s` `23:00–05:00 IST`).
2. **Chalo Adapter Reference**: Git history (`c187aab`) had no Source A Chalo implementation; the Chalo OpenAPI 3.1.0 spec supplied by the owner (`crtslb.chalo.com` Socket.IO `/products/live/partitions/0`, `geoquery.zophop.com/nearbybus/v2/city/{city}`, `production.zophop.com/vasudha/location/...`) is used for the adapter interface and stub, gated on `CHALO_*` env vars.

## Phase 1
3. **Runtime & Stack**: Node 24 + TypeScript (`tsc` build to `backend/dist/`, `fastify`, `@fastify/cors`, `@fastify/compress`, `undici` HTTP/1.1 keep-alive pool). `express` and `supervisor.mjs` are removed so Render manages the single Node process (`--max-old-space-size=300`) directly.
4. **Offline Geometry (No Runtime Road Graph)**: `bengaluru_roads.*` and runtime `roadMatcher` are removed from the server runtime (`~40 MB` arrayBuffers + per-fix Dijkstra CPU saved). An offline build script (`backend/scripts/buildGeometry.ts`) converts `route_shapes_cache.json` + `route_stops_cache.json` into a compact binary/quantized geometry store (`backend/data/geom_bin.json` + typed Float32/Int32 buffers) with precomputed stop `s` distances along each route/direction.
5. **Struct-of-Arrays (SoA) Bus State**: `7,500`-slot typed-array pool (`Float64Array` for `fixTs`/`lastSeen`, `Float32Array` for `lat`/`lng`/`s`/`speedMs`/`heading`/`perpDist`, `Uint8Array` for `state`/`direction`/`typeClass`/`isDetour`/`sourceId`) plus a `0.02°` spatial grid index for O(1) bbox queries and per-route/hour speed profiles in `Float32Array`.
6. **SSE + Binary/Compact Deltas**: `/api/stream?bbox=&filters=` sends a full snapshot on connect, then 1 s quantized deltas (`lat`/`lng` * 1e5 ints, changed fields, `dropped` ids, `serverTs`, `counts`) with per-client queue backpressure (`max 64` queued frames) and a `200`-client cap. `/api/buses?bbox=&since=` remains as polling fallback.

## Phase 2
7. **Google Maps Primary + MapLibre Automatic Fallback**: `GoogleMapAdapter` uses `@googlemaps/js-api-loader` + `@deck.gl/google-maps` (`GoogleMapsOverlay`) with `IconLayer`, `TextLayer` + `CollisionFilterExtension`, and `PathLayer`. Missing `VITE_GOOGLE_MAP_ID` uses Google raster mode with a console warning; missing key, `gm_authFailure`, quota error, or `> 8 s` load timeout falls back to `MapLibreAdapter` for the session with a `"using backup map"` notice.
8. **Latest-Fix Dead Reckoning**: `s(t) = s_fix + v_est * (serverNow - fixTs)` bounded to `120 s`, monotone along route corridor (never backwards), `<= 1.5 s` critically-damped correction (`> 150 m` cross-fade).

## Item 1 Root Cause & Fix (Missing Bus Icons on Google Maps)
9. **Root Cause**: Reproduction at zooms 11–17 showed (a) `zoom < 13.5` rendered only `ScatterplotLayer` dots, (b) `bus-arrows` used `mask: true` on an SVG triangle (rendering solid blue triangles without the white circular badge), and (c) `TextLayer` + `CollisionFilterExtension` failed luma.gl WebGL uniform block reflection (`collisionUniforms.sort` layout mismatch), dropping all route pills.
10. **Fix**: Pre-render 2x DPR white circular heading/stopped badges and rounded route pills onto `<canvas>` sprites in `busIcons.js` (LRU capped at `2,000` pills), and render both via `IconLayer` (`sizeUnits: 'pixels'`) from `zoom >= 11` (`ScatterplotLayer` dots below `zoom 11`).



## Bus/Pill/Stop Click & Card Root Cause (2026-11-29)
- **Root cause**:
  1. `GoogleMapAdapter` lacked `setFollowingBus()`, `recenter()`, `setLanguage()`, and `selectRoute()` methods expected by `app.js`, so `showBusTelemetry()` threw `TypeError: this.map.setFollowingBus is not a function` before `openDrawer('bus')` could execute.
  2. `GoogleMapsOverlay` had no `pickingRadius` (defaulting to 0 px on touch) or `getCursor` pointer styling, and did not resolve overlapping buses at a clicked coordinate.
  3. `handleStopClick(stop)` in `app.js` only opened the `'routes'` tab instead of fetching `/api/stop/:id/arrivals` and rendering a Stop Card.
- **Additional Google Maps Raster-Mode Root Cause**: Without a `mapId`, `GoogleMapsOverlay` mounts its `<canvas>` beneath Google Maps' `gm-style` event `DIV`, so DOM pointer events on the deck canvas do not trigger `IconLayer.onClick`. Handling `gmap.addListener('click', ...)` and `gmap.addListener('mousemove', ...)` with `overlay.pickMultipleObjects({ x, y, radius: 14 })` resolves both desktop clicks and mobile taps reliably.


## Google Maps Eager Fallback Root Cause (2026-11-29)
- **Root cause**: `createMapWithFallback.js` persisted `sessionStorage.setItem('bussin_map_fallback', '1')` on any transient error (such as 3 tile `<img>` errors or a 10 s `tilesloaded` delay), permanently locking the session onto MapLibre/OpenFreeMap with no recovery path.
- **Fix**: Removed sticky `sessionStorage` lock; removed per-tile `<img>` error fallback; raised tile-load timeout to 16 s with a retry; added `window.__basemapDebug` + badge tooltip + `"Try Google again"` menu button + 60 s auto-retry on network/timeout errors + fresh Google attempt on theme toggle + explicit `RefererNotAllowedMapError` origin log.


## Dashed Rings & Selection Dimming/Blur Root Cause (2026-11-29)
- **Root cause**:
  1. `radarMap.js` drew `ctx.setLineDash([3, 3])` around every `isWaiting` bus on the 2D canvas overlay.
  2. `busInterpolator.js` assigned `_dimmed` to all non-selected buses whenever a bus or route was selected, and `busIcons.js` rendered `_dimmed` with `ctx.globalAlpha = 0.35` and `ctx.shadowBlur = 4`, making the rest of the map look blurry and inactive.
- **Fix**: Removed the `isWaiting` dashed ring in `radarMap.js`; removed selection-induced `_dimmed` in `busInterpolator.js` (keeping non-selected live buses `>= 0.75` opacity, stale `5–30 min` buses at `0.65` opacity with zero `shadowBlur`); brought selected bus to the front in `GoogleMapAdapter.js`.


## Missing Route Geometries Root Cause (2026-11-29)
- **Root cause**: `backend/src/config.ts` checked `fs.existsSync(path.resolve(__dirname, '..', 'data'))`, which matched `backend/dist/data` (created at runtime for snapshots) instead of `backend/data`, so `geom_bundle.json` (`4,575` corridors) was never loaded on startup.
- **Fix**: Updated `config.ts` to check `geom_bundle.json` specifically, and added `ensureRouteGeometry()` + `GeometryStore.setOnDemandCorridor()` (500-entry LRU) to build missing corridors on demand from BMTC `RoutePoints` or the route's stop sequence.
