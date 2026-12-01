# BUSSIN — Render (Backend) & Vercel (Frontend) Deployment Guide

This guide matches [render.yaml](../render.yaml) and the verified clean-clone production build.

---

## 1. Backend on Render

| Setting | Value |
| :--- | :--- |
| **Service Type** | Web Service |
| **Runtime** | Node (`20.18.0` / `>= 20.0.0`) |
| **Region** | `singapore` (closest to Bengaluru) |
| **Root Directory** | `backend` |
| **Build Command** | `npm install && npm run build` |
| **Start Command** | `npm start` *(runs `node --max-old-space-size=300 dist/src/server.js`)* |
| **Health Check Path** | `/health` |
| **Instance Plan** | `starter` (512 MB RAM, always-on; `standard` 2 GB recommended if traffic grows) |

### Render Environment Variables
See [backend/.env.render.example](../backend/.env.render.example) for the complete list:
- **Required:** `FRONTEND_ORIGIN` — set to your exact Vercel URL (e.g. `https://bussin.vercel.app`, comma-separated if multiple). Used for both REST (`@fastify/cors`) and SSE (`/api/stream`).
- **Recommended:** `MAX_RSS_MB=420`, `SOURCE_MODE=simultaneous`, `BASEMAP_PROVIDER=carto`, `NODE_VERSION=20.18.0`.
- **Render-injected automatically:** `PORT` (server reads `process.env.PORT` and binds `0.0.0.0`).
- **Optional secrets (Render only):** `CARTO_API_KEY`, `GOOGLE_MAPS_API_KEY` (never add to Vercel).

### Runtime Data & Render Caveats (What Could Fail on Render)
1. **Committed runtime caches:** `backend/data/geom_bundle.json` (26.3 MB), `routes_cache.json`, `stops_cache.json`, `route_stops_cache.json`, `chalo_routes_cache.json`, `chalo_stops_cache.json`, and `bengaluru_roads.bin` (39.9 MB) are committed in Git and load directly at startup — `npm run build:geom` is **not** needed during Render builds.
2. **Memory (`512 MB` Starter Plan):** Clean-clone startup uses `~355 MB` RSS (`407 MB` with full live fleet loaded) under `--max-old-space-size=300`. Do **not** use Render's `free` plan (sleeps after 15 min idle, breaking live Socket.IO/BMTC tracking) and keep `MAX_RSS_MB=420` (the previous default `380` immediately triggers `SSE_DEGRADED_CLIENTS=50` once the live fleet loads). Upgrade to `standard` (2 GB) if concurrent SSE traffic pushes RSS near 512 MB.
3. **Ephemeral disk:** Without a Render Persistent Disk mounted at `backend/data`, `fleet_snapshot.json` and `route_last_active.json` reset to `0` on redeploy (the backend still starts cleanly and repopulates live buses from BMTC + Chalo within ~30–60s).

---

## 2. Frontend on Vercel

| Setting | Value |
| :--- | :--- |
| **Framework Preset** | `Vite` |
| **Root Directory** | `frontend` |
| **Build Command** | `npm run build` |
| **Output Directory** | `dist` |
| **Install Command** | `npm install` |

### Vercel Environment Variable
See [frontend/.env.vercel.example](../frontend/.env.vercel.example):
- **Variable Name:** `VITE_API_URL` *(public `VITE_*`)*
- **Value:** Your Render backend URL without trailing slash (e.g. `https://bussin-backend.onrender.com`).
- *(Alternative without rebuilding: set `window.BMTC_API_URL` in `frontend/public/runtime-config.js`.)*

---

## 3. Deploy Order
1. Deploy **Render** backend first (`FRONTEND_ORIGIN=*` temporarily if testing, then lock to the Vercel domain).
2. Confirm `https://<your-render-app>.onrender.com/health` returns `200 OK`.
3. Deploy **Vercel** frontend with `VITE_API_URL=https://<your-render-app>.onrender.com`.
4. Set `FRONTEND_ORIGIN=https://<your-vercel-app>.vercel.app` on Render and redeploy/restart.
