# BUSSIN — Online Hosting & Deployment Guide

## 1. Recommended Hosting Architecture

Because `bussin` separates a static Vite/MapLibre frontend from a stateful Node.js Fastify backend (which maintains in-memory SSE streams, Socket.IO connections, BMTC/Chalo pollers, and ~185 MB of route/stop/road caches), the cleanest production setup is:

- **Frontend (Static CDN):** **Cloudflare Pages** or **Netlify** (existing `netlify.toml` is already configured with `base = "frontend"`, `publish = "dist"`, `command = "npm run build"`, security headers, and SPA redirect).
  - **Cost:** Free tier (`$0/month` on Cloudflare Pages / Netlify Starter, unlimited/generous bandwidth, automatic HTTPS).
- **Backend (Stateful Node.js >=20):** **Render Web Service (Starter)**, **Railway**, or **Fly.io** with **Persistent Disk** mounted at `/opt/render/project/src/backend/data` (or equivalent).
  - **Memory:** Backend runs with `--max-old-space-size=300` and `MAX_RSS_MB=380` (fits in **512 MB RAM**, though **1 GB RAM** gives comfortable headroom for SSE + geometry caches).
  - **Cost:** Render Starter (`$7/month` for 512 MB RAM + `~$0.25/GB/month` for 1 GB persistent disk ≈ `$7.25/month`), or Fly.io / Railway (`~$5–$10/month`).
- **Cross-Domain Communication:**
  - Frontend connects to the backend over HTTPS via `VITE_API_URL` (build-time) or `window.BMTC_API_URL` in `frontend/public/runtime-config.js` (runtime without rebuild).
  - Both `/api/*` REST calls and `/api/stream` SSE connections use `API_BASE_URL` resolved in `frontend/config.js`.

## 2. Data & Persistent Storage

The backend loads these critical files from `backend/data/` on startup:
- `routes_cache.json` (~320 KB), `stops_cache.json` (~2.3 MB), `route_stops_cache.json` (~17.5 MB)
- `chalo_routes_cache.json` (~3.3 MB), `chalo_stops_cache.json` (~3.8 MB)
- `geom_bundle.json` (~27.5 MB), `bengaluru_roads.bin` (~41.8 MB), `route_shapes_cache.json` (~18.3 MB)
- Runtime state: `fleet_snapshot.json`, `route_last_active.json`, `tile_usage.json`, `rate_state.json`

**Important:** Ephemeral container filesystems wipe local writes on redeploy/restart. Mount a persistent volume at `backend/data` (or pre-bake the read-only catalogue/geometry files into the image and persist snapshots on the mounted disk).

## 3. Environment Variables

### Frontend (`frontend/.env.example`)
- `VITE_API_URL` — Public HTTPS URL of the backend (e.g., `https://api.bussin.example.com`).

### Backend (`backend/.env.example`)
- `PORT` — HTTP listen port (e.g., `3001`, or platform-injected `$PORT`).
- `FRONTEND_ORIGIN` — Allowed frontend origin for CORS (e.g., `https://bussin.example.com`).
- `POLLER_MAX_REQ_PER_SEC`, `POLLER_CONCURRENCY`, `MAX_RSS_MB` — Poller/memory tuning.
- `CARTO_API_KEY`, `CHALO_ACCESS_TOKEN`, `CHALO_USER_ID` — Server-side secrets (never exposed to frontend).

## 4. Production Build Instructions

```bash
# 1. Backend build
cd backend
npm ci
npm run build

# 2. Frontend build (with production API URL)
cd ../frontend
npm ci
VITE_API_URL=https://your-backend-domain.example.com npm run build
```

## 5. Health Check, Rollback & Smoke-Test Checklist

- **Health Check:** `GET https://<backend>/health` must return HTTP `200` with JSON status.
- **Rollback Procedure:**
  1. Re-deploy previous known-good Git commit / Docker image or promote previous Cloudflare Pages / Netlify deploy.
  2. Restore `backend/data/fleet_snapshot.json` only if needed; route/stop catalogues remain intact on persistent disk.
- **Production Smoke-Test Checklist:**
  1. `GET /health` returns `200 OK`.
  2. `GET /api/buses` returns live fleet array and `GET /api/stream` (SSE) stays open with `text/event-stream`.
  3. `GET /api/routes?q=EX213V` returns `O EXP-213V` / `O EXP V-213VJ` (Express), while `q=213V` returns `213-V` (Standard).
  4. `GET /api/directions?from=20569&to=39936` returns multi-leg options (e.g., `500-A` → `Banashankari Bus Station` → `O EXP V-213VJ`).
  5. `GET /api/fare?from=20569&to=39936` returns `fareAvailable: false` with official `officialRangeInr`, `source`, and `effectiveDate`.
  6. Frontend loads over HTTPS with zero console/CORS errors and renders the `B` favicon.
