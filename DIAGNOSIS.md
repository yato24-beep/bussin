# Phase 0 Diagnosis: Live Bus Count Halving & Road Alignment

**Captured at**: 2026-11-28 15:36–15:39 IST

## 1. Environment Check
- **Backend `:3001`**: Exactly 1 process (`PID 35040`, `LISTENING` on `0.0.0.0:3001`).
- **Frontend `:5173`**: Exactly 1 Vite dev server (`PID 23376`, `LISTENING` on `0.0.0.0:5173`).
- **Vite Proxy** (`frontend/vite.config.js`): `/api` and `/health` proxy directly to `http://localhost:3001`.

## 2. `scripts/count_trace.mjs` Baseline (60 s @ 10 s)
```
t=  0s | store=3099 onDuty=2888 le120=2231 health=2238 api=2238 | feRecv=2239 tracks=2239 feAge=2233 domAll=2233 domStat=2233 inView=665 drawn=207+758 | sweep=404.6s req/s=10.7
t= 10s | store=3112 onDuty=2902 le120=2275 health=2278 api=2278 | feRecv=2278 tracks=2330 feAge=2237 domAll=2237 domStat=2237 inView=670 drawn=205+765 | sweep=404.6s req/s=9.8
t= 20s | store=3120 onDuty=2903 le120=2294 health=2300 api=2300 | feRecv=2300 tracks=2374 feAge=2218 domAll=2238 domStat=2238 inView=674 drawn=200+767 | sweep=404.6s req/s=10.3
t= 30s | store=3138 onDuty=2928 le120=2312 health=2313 api=2313 | feRecv=2313 tracks=2426 feAge=2048 domAll=2067 domStat=2067 inView=658 drawn=200+723 | sweep=404.6s req/s=10.1
t= 40s | store=3114 onDuty=2902 le120=2283 health=2292 api=2292 | feRecv=2290 tracks=2444 feAge=1869 domAll=1916 domStat=1916 inView=638 drawn=193+676 | sweep=404.6s req/s=10.1
t= 50s | store=3137 onDuty=2925 le120=2243 health=2257 api=2257 | feRecv=2251 tracks=2503 feAge=1507 domAll=1539 domStat=1539 inView=617 drawn=190+620 | sweep=404.6s req/s=10.0
```

## 3. Root Causes Identified

### Root Cause 1 (Client-Side): Double-Counted Age Drops ~750 Buses Within 50 s
- **Evidence**: At `t=50 s`, `/api/buses` delivered **2,251** live buses (`tracks=2,503`), yet `feAge` fell to **1,507** and `domAll` to **1,539**.
- **Exact Cause**: In `frontend/src/busInterpolator.js` (`updateTelemetry`, line 357), `track.lastFixReceivedTime = now` is only updated inside `if (packetFixTs > track.fixTs)`. When `packetFixTs === track.fixTs` (route not yet re-polled or vehicle stationary), `track.ageSec` is updated on line 354, **while `track.lastFixReceivedTime` stays frozen at track creation time**.
- Then `frontend/src/fleetCounts.js` (`computeFleetCounts`) computes `totalAge = track.ageSec + (now - track.lastFixReceivedTime) / 1000`, **double-counting elapsed time** and dropping buses after ~50–60 s!

### Root Cause 2 (Backend): 404.6 s Poll Sweep Starves Non-Watched Routes vs 120 s Cutoff
- **Evidence**: `/health` at 15:36 IST: `storeSize: 2,993`, `activeBuses: 2,163`, `offDutyHidden: 197`, **`muted120to300: 569`**, `staleOver300: 64`, `sweepSeconds: 404.6 s`, `routesPolled: 1,712`, `reqPerSec: 10.2`, `errors: 0` (across 9,555 polls).
- **Exact Cause**: In `backend/busRadar.js` (`getNextRouteToPoll`), `watchedRoutesList` (120 routes polled every 30 s = `4 req/s`) + `coldQueue` (1 every 4 reqs = `2.5 req/s`) consume `6.5 req/s` of the `10 req/s` budget, leaving only `~3.5 req/s` for the ~1,600 remaining `hotRoutes`. A full hot sweep takes **404.6 s**, while the live cutoff (`now - fixTs <= 120 s`) is measured against `now`. Over 600 valid on-duty buses age past 120 s simply waiting for their route to be re-polled.

### Root Cause 3 (Freshness Gap Distribution)
- Measured in `scratch/diagnose_freshness_gaps.mjs` (315 vehicles, 2,193 distinct `lastrefreshon` transitions):
  - **p10**: `10 s`, **p50**: `10 s`, **p90**: `16 s`, **p95**: `20 s`, **max**: `473 s`.
  - Upstream GPS updates every 10–20 s (`p95 = 20 s`).

### Root Cause 4 (Frontend Hidden Caps Check)
- No marker cap or viewport-only cap feeds `counts.all`; `radarMap.js` decluttering does not remove buses from `domAll`. The sole client-side count drop was Root Cause 1.
- Note on `soak_log.jsonl` `2293 -> 2211` drop after restart: caused by snapshot buses aging past `120 s` faster than the `3.5 req/s` hot sweep could re-poll their routes.

## 4. Plan
- **Phase 1**:
  1. Fix client double-counting: frontend must NOT re-filter counts by age (`backend` computes the single authoritative live set + counts; `busInterpolator` uses `track.lastServerSyncTime = now` on every received packet instead of `lastFixReceivedTime` inside `packetFixTs > track.fixTs`).
  2. Optimize backend polling in `busRadar.js`: prioritize routes with known live buses (`hotRoutes` sorted by bus count / recent hit) with ~75–85% of the request budget, reduce `watchedRoutes` refresh to 45 s (and cap at 40 routes), and poll `coldQueue` at 1 in 10 requests (~1 req/s). Raise polite concurrency/rate slightly (e.g. `14–16 req/s` with automatic backoff on 429/403/5xx) so active routes sweep in **< 90–100 s**.
  3. Set live threshold to `150 s` (`p95 gap 20 s + ~100 s sweep + 30 s margin`), and show `150–300 s` buses dimmed as `"last seen N min ago"` excluded from live counts.
- **Phase 2**: Road-snapped polylines (GTFS shapes + OSM/Valhalla or OSRM where available, or road-snapped route geometry), project onto own route polyline (`s`), hold off-route (`>60 m`), and verify `p95 <= 5 m` to own route polyline.
- **Phase 3**: Route panel with full ordered stop timeline, `Passed` / `Arriving` / `N min · X m`, auto-scroll, direction toggle, and IST ETA.
