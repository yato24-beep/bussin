# Offline BMTC Route Map-Matching (UNTESTED)

> **Status:** **UNTESTED** — Docker, `osmium`, and Valhalla were not installed on this machine, so these scripts and configs have not been executed yet.

## 1. Simplest Way to Get a Clipped Bengaluru OSM Extract (Without `osmium`)
- Use **BBBike Custom Extract** (`https://extract.bbbike.org/`): select Bengaluru (`77.30, 12.70` to `77.90, 13.25`), choose **Protocolbuffer (PBF)**, and download `bengaluru.osm.pbf` (~30–50 MB).
- Alternatively, if you have Docker, download Geofabrik's Southern Zone (`~518 MB`) and clip it inside an `osmium` container:
  ```powershell
  mkdir tools\mapmatch\custom_files
  curl.exe -L -o tools\mapmatch\custom_files\southern-zone-latest.osm.pbf https://download.geofabrik.de/asia/india/southern-zone-latest.osm.pbf
  docker run --rm -v "${PWD}\tools\mapmatch\custom_files:/data" ibox/osmium osmium extract -b 77.30,12.70,77.90,13.25 /data/southern-zone-latest.osm.pbf -o /data/bengaluru.osm.pbf --overwrite
  ```

## 2. Valhalla Costing for Map-Matching
Valhalla's `/trace_route` (`shape_match: "map_snap"`) supports `auto`, `bus`, `truck`, `bicycle`, and `pedestrian` costing. Use `bus` (respects bus-only lanes and heavy-vehicle restrictions) or `auto` as fallback.

## 3. Running Offline Map-Matching
1. Start local Valhalla (`docker-compose.yml` builds tiles into `tools/mapmatch/custom_files`):
   ```powershell
   docker compose -f tools/mapmatch/docker-compose.yml up -d
   ```
2. Wait for `http://localhost:8002/status` to return `200 OK`.
3. Run the matcher:
   ```powershell
   node tools/mapmatch/match_routes.mjs
   ```

## 4. Expected Resources & Licensing
- **Disk:** ~550 MB for Southern Zone PBF (or ~40 MB if using BBBike) + ~200 MB for clipped Bengaluru Valhalla tiles.
- **RAM:** ~2–3 GB during tile build, ~512 MB while serving `trace_route`.
- **Time:** ~2–4 minutes for Bengaluru tile build; ~5–10 minutes to match all ~5,200 routes.
- **License (ODbL):** OSM-derived geometries are licensed under **ODbL 1.0** — keep OpenStreetMap attribution visible and keep `.osm.pbf` and Valhalla tiles out of git (`.gitignore`).
