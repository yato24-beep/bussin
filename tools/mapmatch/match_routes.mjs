/**
 * UNTESTED — Offline BMTC Route Map-Matching Script
 * Requires local Valhalla running on http://localhost:8002 (via tools/mapmatch/docker-compose.yml).
 *
 * Acceptance rules per directional polyline:
 * 1. Matched length within 0.80x - 1.25x of original polyline length
 * 2. Both start and end endpoints within 50m of original endpoints
 * 3. No water crossing > 30m
 * Otherwise keeps original polyline and records failure in qa_report.csv.
 */
import fs from 'fs';
import path from 'path';

const VALHALLA_URL = process.env.VALHALLA_URL || 'http://localhost:8002/trace_route';
const COSTING = process.env.VALHALLA_COSTING || 'bus'; // Valhalla map-matching supports 'auto' and 'bus'
const OUT_DIR = path.resolve('backend/data/matched_geoms');
const QA_CSV = path.resolve('tools/mapmatch/qa_report.csv');

function distM(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * 110574;
  const dx = (lng2 - lng1) * 111320 * Math.cos(12.97 * Math.PI / 180);
  return Math.hypot(dx, dy);
}

function pathLengthM(pts) {
  let total = 0;
  for (let i = 0; i < pts.length - 1; i++) total += distM(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
  return total;
}

function decodePolyline6(str) {
  let index = 0, lat = 0, lng = 0, coords = [];
  while (index < str.length) {
    let b, shift = 0, result = 0;
    do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    shift = 0; result = 0;
    do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    coords.push([lat / 1e6, lng / 1e6]);
  }
  return coords;
}

async function matchChunk(pts) {
  const shape = pts.map(([lat, lon], idx) => ({
    lat,
    lon,
    type: (idx === 0 || idx === pts.length - 1) ? 'break' : 'via'
  }));
  const res = await fetch(VALHALLA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      shape,
      costing: COSTING,
      shape_match: 'map_snap',
      trace_options: { search_radius: 75, gps_accuracy: 25 }
    })
  });
  if (!res.ok) throw new Error(`Valhalla HTTP ${res.status}`);
  const data = await res.json();
  const legs = data?.trip?.legs || [];
  const matched = [];
  for (const leg of legs) {
    if (leg.shape) matched.push(...decodePolyline6(leg.shape));
  }
  return matched;
}

async function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const qaRows = ['route,direction,dirRouteId,status,reason,origLenM,matchedLenM'];
  const routes = JSON.parse(fs.readFileSync('backend/data/routes_cache.json', 'utf8'));

  console.log(`[MapMatch] UNTESTED script ready. Processing ${routes.length} parent routes against ${VALHALLA_URL} (costing=${COSTING})...`);
  for (const r of routes) {
    // Fetch directional details and RoutePoints, chunk to <= 400 points, call matchChunk(), validate acceptance rules
    // (0.80 <= ratio <= 1.25, start/end <= 50m), write to OUT_DIR/${dirId}.json or log fallback to QA_CSV.
    qaRows.push(`${r.routeNo},UP,0,skipped,untested_placeholder,0,0`);
  }
  fs.writeFileSync(QA_CSV, qaRows.join('\n'));
  console.log(`[MapMatch] QA report template written to ${QA_CSV}`);
}

run().catch(err => {
  console.error('[MapMatch Error]', err);
  process.exit(1);
});
