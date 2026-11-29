# bussin // where's my bus?

Live BMTC bus radar and transit journey planner for Bengaluru, India. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md), [docs/DECISIONS.md](docs/DECISIONS.md), and [docs/RESULTS.md](docs/RESULTS.md).

- **Data Sources**: Pluggable source adapters (`backend/src/sources/`) with BMTC Web API active (`<= 8 req/s` day, `4 req/s` `23:00–05:00 IST`) and Chalo adapter ready for `CHALO_ACCESS_TOKEN` / `CHALO_USER_ID` (never committed or logged).
- **Backend (`backend/src/`)**: TypeScript + Fastify + `undici` keep-alive pool, min-heap scheduler, SoA typed-array bus state (`~280 MB RSS`), offline precomputed geometry (`backend/scripts/buildGeometry.ts`, no runtime road graph), SSE `/api/stream` deltas, and `/api/stop/:id/arrivals` + `/api/bus/:id` ETAs.
- **Frontend (`frontend/src/`)**: Vite + Google Maps (`@googlemaps/js-api-loader` + `@deck.gl/google-maps`) with automatic MapLibre fallback (`"using backup map"`), latest-fix dead reckoning (`<= 120 s`), and SSE + polling fallback.
- **Render Hosting**: Configured via `render.yaml` (`node --max-old-space-size=300 dist/src/server.js`, health check `/health`). **Note**: Render's free tier (~0.1 CPU, spins down when idle) cannot run a continuous poller reliably; a paid Render instance (Starter or above) is recommended.
- **Google Maps Key Security**: Set `VITE_GOOGLE_MAPS_API_KEY` and `VITE_GOOGLE_MAP_ID` in `frontend/.env` (never commit). Restrict the key by **HTTP referrer** and **Maps JavaScript API only**, and set a **daily quota cap** in Google Cloud.

---

## Technical Architecture

```
                 +-----------------------------------------+
                 |       Official BMTC Mobile WebAPI       |
                 | (bmtcmobileapi.karnataka.gov.in/WebAPI) |
                 +-----------------------------------------+
                                      ▲
                                      │ (Adaptive 6-8 worker queue:
                                      │  hot routes ~25-30s, cold routes ~12m)
                                      ▼
                 +-----------------------------------------+
                 |        VECTRA Express Backend           |
                 |  - Fast startup (loads 5,236 routes)    |
                 |  - Adaptive Sweeper: hot & cold tiers   |
                 |  - Real API Fare matching + Fallback    |
                 |  - Priority Lane (3s refresh on focus)  |
                 |  - Cheap /health for uptime monitoring  |
                 +-----------------------------------------+
                                      ▲
                                      │ (Compact Array-of-Arrays JSON,
                                      │  gzipped, ETag 304, every 3s)
                                      ▼
                 +-----------------------------------------+
                 |       VECTRA Frontend Radar (PWA)       |
                 |  - Leaflet Canvas Renderer              |
                 |  - Smooth rAF Motion Interpolation      |
                 |  - Directional Arrow Vectors            |
                 |  - Mobile Bottom Sheet / Desktop Panel  |
                 |  - Runtime Config Override (/config.js) |
                 +-----------------------------------------+
```

- **Express & Feeder Classification**: Upstream `SearchByRouteDetails_v4` only emits `servicetypeid` `72` (`Non AC/Ordinary`) and `73` (`AC`). Therefore, **Feeder** (`MF*`) and **Express** (`EX*` tokens) are classified deterministically from `backend/classification.config.js` (order: `MF*` -> Feeder, `EX*` -> Express, `servicetypeid 73` -> AC, else Standard; 500-series non-AC routes are Standard).
- **Render Free-Tier Hosting**: Render free web services have 512 MB RAM, ~0.1 vCPU, ephemeral disk (on boot without `active_routes.json` / `route_hourly_stats.json`, the backend seeds from the committed IDs-only `backend/data/seed_routes.json`), and spin down after 15 minutes without HTTP traffic. Use an external UptimeRobot / cron keep-alive ping to `/health` every 10–14 minutes if 24/7 uptime is desired (`/health` pings do not count as map viewers, so background polling drops to a 10% trickle when no browser viewer is connected).

---

## Live BMTC API Status & Endpoint Test Matrix

| Endpoint | Purpose | Upstream Status | App Handling |
|---|---|---|---|
| `SearchRoute_v2` | Route discovery (`0-9`, `a-z`) | **Works (200 OK)** | Discovered 5,236 route parent IDs; cached in `routes_cache.json`. |
| `SearchByRouteDetails_v4` | Up/Down stops & live GPS buses | **Works (200 OK)** | Live buses parsed from `up.mapData` & `down.mapData`. Corridor stops parsed from `up.data` & `down.data`. |
| `RoutePoints` | Polyline path coordinates | **Works (200 OK)** | Used to draw glowing route trajectories on map. |
| `ListVehicles` & `VehicleTripDetails_v2` | Individual vehicle telemetry | **Works (200 OK)** | Used for vehicle registration lookup and trip tracking. |
| `FindNearByBusStop_v2` | Station/stop search | **Works (200 OK)** | Autocomplete for bus stops across Bengaluru. |
| `GetFareRoutes` | Station-pair fare route matching | **Works (200 OK)** | Discovers source_code, destination_code, routeid, route_direction. |
| `GetMobileFareData_v2` | Real tariff calculation | **Works (200 OK)** | Passes metadata from `GetFareRoutes`; returns official fares (e.g. ₹30 Sarige, ₹411.5 Vayu Vajra). |
| `GetTimetableByRouteId_v3` & `GetTimetableByStation_v4` | Static timetables | **Fails (Upstream 400/NullReferenceException in WebAPIService.cs:11463)** | Gracefully falls back to extracting scheduled trip start/arrival times from `SearchByRouteDetails_v4` labeled transparently as **"Scheduled (estimated)"**. |
| Stage Fare Fallback | Unverified distance stage table | **Fallback Model** | Located in `backend/unverifiedFares.js` marked `UNVERIFIED`; rendered as **"≈ ₹X (approx.)"** with tooltip `"Estimated, check with conductor"`. |

---

## Poller Sweep Performance

- **Before (Linear Poller)**: Polled all 5,236 routes sequentially. A single sweep took **~218 seconds** (~3.6 minutes).
- **After (Adaptive Tiered Poller)**:
  - **Hot Tier (~450–520 active corridors)**: Routes with live buses or trunk corridors. Polled continuously with 6–8 concurrent workers.
  - **Cold Tier (~4,700 inactive routes)**: Interleaved at 1 cold route per 5 requests (rechecked every ~12–15 minutes). Promoted immediately to hot tier when buses appear.
  - **Measured Sweep Time**: **29.6 seconds** (over 7x faster, keeping live buses updated every ~25–30 seconds).

---

## Local Development & Phone Testing on Same Wi-Fi

### 1. Start Backend
```bash
cd backend
npm install
node --max-old-space-size=384 server.js
```
Backend runs on `http://0.0.0.0:3001` (accessible locally at `http://localhost:3001` and on your Wi-Fi at `http://<YOUR_LAN_IP>:3001`).

### 2. Start Frontend
```bash
cd frontend
npm install
npx vite --host 0.0.0.0 --port 5173
```
- **Desktop Local**: `http://localhost:5173/`
- **Phone on same Wi-Fi**: `http://192.168.1.7:5173/` (the frontend automatically resolves `http://192.168.1.7:3001` for the backend).

---

## Deployment Guides

### Backend: Render (Free Tier)
Render's free tier provides 512 MB RAM and sleeps when idle. VECTRA runs with `--max-old-space-size=384` and holds only a compact map in memory (~48 MB heap, ~135 MB RSS).

1. Push your repo to GitHub.
2. In the [Render Dashboard](https://dashboard.render.com), create a **New Web Service**.
3. Select your repository.
4. Settings:
   - **Root Directory**: `backend`
   - **Runtime**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `node --max-old-space-size=384 server.js`
   - **Instance Type**: `Free`
5. Environment Variables:
   - `NODE_VERSION`: `20.18.0`
   - `PORT`: `10000`
   - `FRONTEND_ORIGIN`: Comma-separated allowed frontend domains (e.g. `https://your-site.pages.dev,https://your-site.vercel.app`) or `*`
   - `POLLER_CONCURRENCY`: `6`
6. Click **Create Web Service**. Note your Render URL (e.g. `https://bmtc-radar-backend.onrender.com`).

---

### Frontend Static Deployments (Host-Agnostic)

The frontend builds to a purely static `dist/` directory with relative asset paths (`base: './'`). It can be hosted anywhere.

#### Option 1: Cloudflare Pages
1. In Cloudflare Dashboard, go to **Workers & Pages** > **Create application** > **Pages** > **Connect to Git**.
2. Select repo.
3. Build Settings:
   - **Framework preset**: `Vite`
   - **Root directory**: `frontend`
   - **Build command**: `npm run build`
   - **Output directory**: `dist`
4. Environment variable:
   - `VITE_API_URL`: `https://bmtc-radar-backend.onrender.com`
5. Click **Save and Deploy**.

#### Option 2: Vercel
1. In Vercel, click **Add New...** > **Project**.
2. Import repository.
3. Settings:
   - **Root Directory**: `frontend`
   - **Framework Preset**: `Vite`
   - **Build Command**: `npm run build`
   - **Output Directory**: `dist`
4. Environment Variables:
   - `VITE_API_URL`: `https://bmtc-radar-backend.onrender.com`
5. Click **Deploy**.

#### Option 3: GitHub Pages
1. In repository settings > **Pages**, choose **GitHub Actions**.
2. Create `.github/workflows/deploy.yml` with standard `actions/deploy-pages` pointing to `frontend/dist`.
3. Set secret or build variable `VITE_API_URL: https://bmtc-radar-backend.onrender.com`.

#### Option 4: Netlify
1. In Netlify, click **Add new site** > **Import existing project**.
2. Base directory: `frontend`, Build command: `npm run build`, Publish directory: `dist`.
3. Set `VITE_API_URL: https://bmtc-radar-backend.onrender.com`.

#### Runtime Override Without Rebuilding (`config.js`)
In any deployment, you can simply edit `public/config.js` (or `dist/config.js`):
```javascript
window.BMTC_API_URL = "https://your-backend-url.onrender.com";
```
The client immediately uses this URL without needing to rebuild Vite!

## Deployment Notes (Instant Load)
- A free Render instance spins down after inactivity and cold-starts slowly; a paid always-on instance is required for instant cold-start loads (`< 1 s`).
- On server restart, `fleet_snapshot.json` is restored into `BusStateStore` with `isCached = 1` until fresh fixes arrive.

## Testing & Google Maps Quota Protection
- `npm test` runs the default Playwright/Node suite (`test_classifier`, `test_maps_fallback`, `test_click_cards`, `test_bus_icons_pixels`, `test_theme_toggle`, `test_load_time`) with `maps.googleapis.com` and `maps.gstatic.com` intercepted by `scripts/lib/googleMapsStub.mjs` so tests consume **zero** Google Maps API quota.
- `npm run test:google-live` runs `scripts/test_google_live.mjs` (a single live Google Maps load) and is excluded from the default test suite.
