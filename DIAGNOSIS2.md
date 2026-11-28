# Diagnosis 2: Per-Bus Direction Mismatch (Route Line, Chevrons, Card Stops & Next Stop)

**Captured at**: 2026-11-28 15:58 IST

## 1. Raw Upstream Inspection (10 Live Buses via `scratch/diagnose_direction.mjs`)
- Upstream `SearchByRouteDetails_v4` returns two separate directional objects: `details.up` (`data` stops with `up.data[0].routeid`, `mapData` vehicles) and `details.down` (`data` stops with `down.data[0].routeid`, `mapData` vehicles).
- Individual vehicle records in `mapData` do **not** carry a `routeid` or `direction` field; their direction is only implied by membership in `up.mapData` vs `down.mapData` (plus `heading`, which is often `0` or noisy, e.g. `401-M` `KA41D2372` had `rawHeading: 0`; `V-500CA` `KA01AR2885` had `rawHeading: 36` while `projUp.tangentHeading = 13` and `projDown.tangentHeading = 285`).

## 2. Exact Root Causes Found
1. **Frontend `showBusTelemetry()` (`frontend/src/app.js` line 984) ALWAYS passes `data.points` (`UP` geometry) to `showRoutePath()`**, even when `bus.direction === 'DOWN'`. As a result, clicking a `DOWN`-direction bus draws the `UP` polyline and `UP` chevrons pointing the opposite way.
2. **Backend `/api/route/:id` (`backend/server.js`)** only returns `points` (UP) without `downPoints`, so the frontend cannot draw the `DOWN` polyline when a `DOWN` bus is selected.
3. **Backend `projectBus()` (`backend/routePathService.js` lines 380–397)** only uses single-fix `perpDist > 50` or `rawHeading` (>90° diff) to switch direction. It does **not** project recent fixes onto BOTH `UP` and `DOWN` polylines to validate **positive progress (`ds > 0`) along the polyline**, nor does it apply movement hysteresis (`>= 3` fixes and `>= 100 m`) or terminus-turnaround detection.
4. **No live card refresh on direction flip**: `renderBusCard()` (`frontend/src/app.js`) is only called on click; it does not re-evaluate direction or refresh the card in place on subsequent polls, nor does it show `"Direction unclear"` when evidence is weak/conflicting or `"Trip reversed"` when a bus flips direction while selected.
