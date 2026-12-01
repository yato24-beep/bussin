# bussin Backend (Chalo Public Live-Tracking Architecture)

Real-time Bengaluru BMTC bus tracker powered exclusively by **Chalo's public, unauthenticated APIs** (no login, OTP, or access tokens required).

## Architecture

- **`src/sources/chaloClient.ts`** — Rate-limited HTTP client (`TokenBucket`, timeouts, exponential backoff) for Chalo's public transit endpoints:
  - `GET /configuration/crts/live/v2/cities/{city}` (dynamic CRTS Socket.IO config)
  - `GET /scheduler_v4/v4/{city}/autocomplete/route` (full Bengaluru route catalogue)
  - `GET /scheduler_v4/v4/{city}/routedetails` & `POST /scheduler_v4/v5/{city}/routedetails`
  - `GET /scheduler_v4/v5/{city}/routesbetweenstops`
  - `GET /scheduler_v4/v4/{city}/stops/id`, `GET /scheduler_v4/v4/{city}/nearby/stops`, `POST /scheduler_v4/v4/{city}/stopDetails`
  - `POST https://geoquery.zophop.com/nearbybus/v2/city/{city}` (geographic nearby-bus discovery)
  - `GET /vasudha/location/{city}/{agency}/bus/{busNo}` (point GPS lookup)
  - `POST https://chalo.com/app/api/vasudha/cities/{city}/stop-route-eta`
- **`src/sources/chaloCatalogue.ts`** — Indexes all directional routes (`route_id`, `route_name`, `spf`, stops) and city stops, preserving multiple directions/variants per `route_name`.
- **`src/sources/chaloSocket.ts`** — Socket.IO v2 (Engine.IO 3) live client connecting dynamically to `connection.baseUrl` + `connection.path`, supporting both continuous `subscribe` (`routes:<route_id>`, `etas:<stop_id>:<route_id>`) with reconnect restoration and controlled 3-tier `once` sweeps across the entire route catalogue.
- **`src/sources/chaloDiscovery.ts`** — Overlapping Bengaluru grid sweeps (`nearbybus/v2`), targeted `vasudha/location` point lookups, and ETA parsing.
- **`src/sources/chaloManager.ts`** — Coordinates catalogue sync, Socket.IO feed, nearby discovery, and targeted point refreshes.
- **`src/busState.ts`** — Canonical SoA vehicle store with plate/ID deduplication, timestamp-aware merging, direction-aware corridor snapping, and `/api/buses` + `/api/stream` (SSE) payloads.

## Running & Testing

```bash
npm install
npm run build
npm test
npm start
```

## Diagnostics

- `GET /health` — Server health, `fixAgeHistogram`, `countsByState`, `liveBreakdown`, and `chalo` stats.
- `GET /debug/sources` — Chalo Socket.IO, nearby-bus, `vasudha/location`, and per-endpoint live vehicle counts.
- `GET /debug/coverage` — Route catalogue coverage (`hot`, `warm`, `cold`, active subscriptions) and discovery stats.
- `GET /debug/find?route=KIA-8` — Inspect tracked vehicles and Chalo `route_id`s for a route.
