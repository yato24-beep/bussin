# Speed & ETA Documentation

## 1. Live Speed Derivation (`backend/busRadar.js`)
BMTC's `SearchByRouteDetails_v4` returns `speed = 0` for ~96% of vehicles. When `rawSpeed === 0` and a new device fix arrives (`fixTs > existing.fixTs`) on the same route with `3 s <= dtFixSec <= 120 s`:
- **Distance delta (`deltaDist`)**:
  - If both fixes snap to the same directional polyline (`s >= existing.s`), `deltaDist = projection.s - existing.s`.
  - Otherwise, `deltaDist = haversineMeters(existing.rawLat, existing.rawLng, rawLat, rawLng)`.
- **Noise & stationary rules**:
  - Reject spikes implying `> 25 m/s` (`90 km/h`) or `> 500 m` in `< 25 s`.
  - If `deltaDist >= 4 m` and `< 1,800 m`: `observedMs = min(22, deltaDist / dtFixSec)`.
  - **Exponential smoothing**: `speedMs = 0.6 * observedMs + 0.4 * existing.speedMs` (when `existing.speedMs > 0`).
  - If `deltaDist < 4 m` over `dtFixSec >= 10 s`: `speedMs = 0` (confirmed stopped).

## 2. Client Interpolation & Display (`frontend/src/busInterpolator.js`)
- `MAX_SPEED_MS = 16.5 m/s` (`59.4 km/h` cap).
- **Parked deadband**: `speedKmH < 2` and displacement `< 25 m` holds the bus stationary.
- **Heading smoothing**: Computed over a `>= 3 s` ring buffer of displayed positions (`dispHist`), rate-limited to `120 deg/s`.
- **Stale GPS display (`frontend/src/app.js`)**: When `fixAgeSec > 150 s`, the bus card displays `"No recent GPS (N min ago)"` rather than `"0 km/h stopped"`.

## 3. Next-Stop & ETA Formula (`frontend/src/stopEta.js`)
- **Next-stop selection**: From the bus's current displayed position (`lat, lng`) and its direction's stop list, select the closest stop ahead (`minD < 40 m` advances to `closestIdx + 1`).
- **Speed floor & ceiling**:
  - `vMs = speedMs >= 1.5 ? clamp(speedMs, 3.5, 15.5) : 5.5` (floor `3.5 m/s` = `12.6 km/h`, fallback `5.5 m/s` = `19.8 km/h`, ceiling `15.5 m/s` = `55.8 km/h`).
- **Dwell time**: `DWELL_SEC = 15 s` added per intermediate stop (`hops = i - nextIdx`).
- **ETA formula**: `etaSec = max(15, round(runningDist / vMs + hops * DWELL_SEC))`.
- **Formatting**: Displayed in `Asia/Kolkata` (IST) as `"HH:MM · in N min"`, or `"waiting · B–(B+3) min"` when confirmed stopped.
- **Timetable fallback**: `gtfsLookup.getScheduledDepartures(routeNo)` (open GTFS data) supplies `"Today's departures"` when upstream schedules are absent; Journey Planner uses `~18 km/h` (`300 m/min`) + `0.35 min/stop` dwell when GTFS stop times are unavailable.

## 4. Measured Accuracy & Known Weaknesses
- **Measured (`scratch/measure_eta_accuracy.mjs`, 230 stop-arrival events)**:
  - Horizon `0–60 s` (n=217): **MAE = 14.1 s**
  - Horizon `60–120 s` (n=13): **MAE = 36.8 s**
  - Overall (n=230): **MAE = 15.4 s**
- **Known weaknesses**:
  1. Traffic signal queues and major junctions can push actual arrival past the `15 s/stop` dwell assumption.
  2. When a bus has been stationary (`v = 0`) and is about to depart, the `5.5 m/s` fallback gives a range (`waiting · X–Y min`) rather than exact departure timing.
  3. Long-horizon (3, 5, 10 stops ahead) accuracy degrades during peak-hour congestion spikes because BMTC does not expose live segment traffic speeds.
