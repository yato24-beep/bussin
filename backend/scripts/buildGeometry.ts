import fs from 'fs';
import { CONFIG } from '../src/config.js';

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function projectToPoly(pts: [number, number][], cum: number[], lat: number, lng: number): number {
  let bestD = Infinity;
  let bestS = 0;
  const cosLat = Math.cos(lat * Math.PI / 180);
  for (let i = 0; i < pts.length - 1; i++) {
    const [aLat, aLng] = pts[i];
    const [bLat, bLng] = pts[i + 1];
    const ax = aLng * cosLat, ay = aLat;
    const bx = bLng * cosLat, by = bLat;
    const px = lng * cosLat, py = lat;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cLat = aLat + t * (bLat - aLat);
    const cLng = aLng + t * (bLng - aLng);
    const d = haversineMeters(lat, lng, cLat, cLng);
    if (d < bestD) {
      bestD = d;
      bestS = cum[i] + t * (cum[i + 1] - cum[i]);
    }
  }
  return Math.round(bestS);
}

function buildCum(pts: [number, number][]): number[] {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + haversineMeters(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
  }
  return cum;
}

function quantizePts(pts: [number, number][]): number[] {
  const flat: number[] = new Array(pts.length * 2);
  for (let i = 0; i < pts.length; i++) {
    flat[i * 2] = Math.round(pts[i][0] * 1e5);
    flat[i * 2 + 1] = Math.round(pts[i][1] * 1e5);
  }
  return flat;
}

function main() {
  const t0 = Date.now();
  const dirShapes: Record<string, [number, number][]> = {};
  if (fs.existsSync(CONFIG.ROUTE_SHAPES_CACHE_FILE)) {
    const raw = JSON.parse(fs.readFileSync(CONFIG.ROUTE_SHAPES_CACHE_FILE, 'utf8'));
    for (const [k, pts] of Object.entries(raw || {})) {
      if (Array.isArray(pts) && pts.length >= 2) {
        dirShapes[k] = pts as [number, number][];
      }
    }
  }

  const routeStopsRaw: Record<string, { up?: any[]; down?: any[] }> = fs.existsSync(CONFIG.ROUTE_STOPS_CACHE_FILE)
    ? JSON.parse(fs.readFileSync(CONFIG.ROUTE_STOPS_CACHE_FILE, 'utf8'))
    : {};

  const dirPolys: Record<string, number[]> = {};
  for (const [dirId, pts] of Object.entries(dirShapes)) {
    dirPolys[dirId] = quantizePts(pts);
  }

  // Precompute parent-route directional stop s-distances and fallback polylines
  const parentMeta: Record<string, {
    upRouteId?: number;
    downRouteId?: number;
    upStopS?: { id: number; name: string; lat: number; lng: number; s: number }[];
    downStopS?: { id: number; name: string; lat: number; lng: number; s: number }[];
  }> = {};

  for (const [pid, entry] of Object.entries(routeStopsRaw)) {
    const upStops = (entry.up || []).filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)));
    const downStops = (entry.down || []).filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)));
    const upRouteId = upStops[0]?.routeId ? Number(upStops[0].routeId) : 0;
    const downRouteId = downStops[0]?.routeId ? Number(downStops[0].routeId) : 0;

    const upPts: [number, number][] = (upRouteId && dirShapes[String(upRouteId)])
      ? dirShapes[String(upRouteId)]
      : upStops.map((s: any) => [Number(s.lat), Number(s.lng)] as [number, number]);
    const downPts: [number, number][] = (downRouteId && dirShapes[String(downRouteId)])
      ? dirShapes[String(downRouteId)]
      : downStops.map((s: any) => [Number(s.lat), Number(s.lng)] as [number, number]);

    if (upPts.length >= 2 && !dirPolys[`p_up_${pid}`] && !upRouteId) {
      dirPolys[`p_up_${pid}`] = quantizePts(upPts);
    }
    if (downPts.length >= 2 && !dirPolys[`p_dn_${pid}`] && !downRouteId) {
      dirPolys[`p_dn_${pid}`] = quantizePts(downPts);
    }

    const upCum = upPts.length >= 2 ? buildCum(upPts) : [];
    const downCum = downPts.length >= 2 ? buildCum(downPts) : [];

    parentMeta[pid] = {
      upRouteId: upRouteId || undefined,
      downRouteId: downRouteId || undefined,
      upStopS: upPts.length >= 2 ? upStops.map((s: any) => ({
        id: Number(s.id),
        name: String(s.name || ''),
        lat: Number(s.lat),
        lng: Number(s.lng),
        s: projectToPoly(upPts, upCum, Number(s.lat), Number(s.lng))
      })) : undefined,
      downStopS: downPts.length >= 2 ? downStops.map((s: any) => ({
        id: Number(s.id),
        name: String(s.name || ''),
        lat: Number(s.lat),
        lng: Number(s.lng),
        s: projectToPoly(downPts, downCum, Number(s.lat), Number(s.lng))
      })) : undefined
    };
  }

  const bundle = { version: 1, builtAt: new Date().toISOString(), dirPolys, parentMeta };
  fs.writeFileSync(CONFIG.GEOM_BUNDLE_FILE, JSON.stringify(bundle));
  const sizeMB = (fs.statSync(CONFIG.GEOM_BUNDLE_FILE).size / (1024 * 1024)).toFixed(2);
  console.log(`[BuildGeometry] Wrote ${CONFIG.GEOM_BUNDLE_FILE} (${sizeMB} MB, ${Object.keys(dirPolys).length} polylines, ${Object.keys(parentMeta).length} parent routes) in ${Date.now() - t0}ms`);
}

main();
