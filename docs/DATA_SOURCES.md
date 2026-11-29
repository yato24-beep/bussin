# Data Sources & Adapter Policy

## 1. BMTC Web API (Default / Active)
- **Base URL**: `https://bmtcmobileapi.karnataka.gov.in/WebAPI`
- **Owner confirmation**: Active default adapter. Polite request cap: `<= 8 req/s` daytime, `4 req/s` overnight (`23:00–05:00 IST`), honest `User-Agent: bussin/1.0 (community project)`.
- **Endpoints & Capabilities**:
  - `SearchByRouteDetails_v4`: Per-route live vehicle positions (`vehicleid`, `vehiclenumber`, `centerlat`, `centerlong`, `heading`, `speed`, `lastrefreshon` IST, `servicetype`, `servicetypeid`, `nextstop`, `eta`, `tripposition`, `direction` via `up`/`down`), plus route stop lists.
  - `VehicleTripDetails_v2`: Per-vehicle stop-by-stop trip progress & ETAs.
  - `GetAllRouteList`: Catalogue of `9,982` directional route entries (`routeparentid`, `routeid`, `routeno`).
  - `ListVehicles` (`{ vehicleRegNo: 'KA', deviceType: 'WEB' }`): Probed in Phase 0 — returns `6,976` records containing only `{ vehicleid, vehicleregno, responsecode }`; **no live coordinates**.
  - `RoutePoints`: Directional route polyline points.
  - `GetFareRoutes` / `GetMobileFareData_v2` / `FindNearByBusStop_v2`: Fare and stop search.
- **Bulk / Nearby Vehicle Probe (Phase 0)**:
  - No public bulk or area/nearby-vehicles live position endpoint exists on the BMTC Web API (`ListVehicles` has no coordinates; `AroundBusStops` returned `404`).
  - Observed `SearchByRouteDetails_v4` latency: `p50 ~ 149–179 ms`, `p95 ~ 427–589 ms`.
  - Official BMTC GTFS-RT / ONDC open-data feeds are in rollout/announcements for Namma BMTC 2.0 & ONDC, with no direct unauthenticated public GTFS-RT URL available at this time.

## 2. Chalo / Zophop Adapter (Owner-Permitted — Awaiting Credentials & Docs)
- **Owner confirmation**: The owner has confirmed permission to use Chalo data with credentials/keys in their possession.
- **Status**: **Pending owner-supplied API documentation, `CHALO_*` environment variables, and usage terms** (rate limits, attribution text, caching rules).
- **Capabilities / Limits / Attribution**: To be populated strictly from the owner-supplied documentation before enabling the adapter (no guessing or reverse-engineering).
