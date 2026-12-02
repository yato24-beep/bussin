import Fastify from 'fastify';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import zlib from 'zlib';
import { monitorEventLoopDelay } from 'perf_hooks';
import { CONFIG } from './config.js';
import { geometryStore } from './geometryStore.js';
import { busState, STATE_DELAYED, STATE_MOVING, STATE_PARKED, STATE_STOPPED } from './busState.js';
import { ChaloManager } from './sources/chaloManager.js';
import { BmtcManager } from './sources/bmtcManager.js';
import { ViewportVehicleRefresher } from './sources/viewportRefresher.js';
import { getBusUpcomingStops, getStopArrivals } from './etaEngine.js';
import { routeStore } from '../routeStore.js';
import { gtfsLookup } from '../gtfsLookup.js';
import { mapProxyService } from '../mapProxy.js';

function haversineDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const elMonitor = monitorEventLoopDelay({ resolution: 10 });
elMonitor.enable();

const chaloManager = new ChaloManager();
const bmtcManager = new BmtcManager();
const viewportRefresher = new ViewportVehicleRefresher({
  chaloLookup: (plate, routeId, routeNo, maxCacheMs) => chaloManager.discovery.lookupVehicleGps(plate, routeId, routeNo, maxCacheMs),
  chaloIngest: (rec, routeNo) => chaloManager.ingestExternalRecord(rec, routeNo),
  chaloIsEnabled: () => CONFIG.CHALO_ENABLED && CONFIG.CHALO_VASUDHA_ENABLED && !chaloManager.isKilled(),
  chaloLastError: () => chaloManager.discovery.lastError,
  bmtcPollVehicle: (bvid) => bmtcManager.feed.pollVehicleNow(bvid),
  bmtcLookupVidByPlate: (plate) => bmtcManager.lookupVehicleIdByPlate(plate),
  bmtcIsEnabled: () => CONFIG.BMTC_ENABLED && CONFIG.BMTC_VEHICLE_POLL_ENABLED && !bmtcManager.isKilled() && bmtcManager.client.circuitState === 'CLOSED',
});

const allowedOrigins = String(CONFIG.FRONTEND_ORIGIN || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const allowAllOrigins = allowedOrigins.length === 0 || allowedOrigins.includes('*');

function resolveCorsOrigin(reqOrigin?: string): string | false {
  if (allowAllOrigins) return reqOrigin || '*';
  if (!reqOrigin) return false;
  return allowedOrigins.includes(reqOrigin) ? reqOrigin : false;
}

const app = Fastify({ logger: false });
await app.register(cors, {
  origin: (origin, cb) => {
    if (allowAllOrigins || !origin) return cb(null, true);
    cb(null, allowedOrigins.includes(origin));
  },
});
await app.register(compress, { threshold: 1024 });

// SSE client registry with backpressure & cap
interface SseClient {
  id: number;
  res: any;
  bbox: [number, number, number, number] | null;
  selectedRoute: string;
  queue: string[];
  writing: boolean;
  bytesSentWindow: { ts: number; bytes: number }[];
}

const sseClients = new Map<number, SseClient>();
let nextClientId = 1;
const activeSelectedRoutes = new Map<string, number>();
const PRIORITY_PINNED_ROUTES = ['O EXP V-213VJ', 'O EXP-213V', '213-V'];
const PRIORITY_PINNED_PIDS = [8931, 8436, 1399];

function markSelectedRouteActive(routeNo: string): void {
  const clean = String(routeNo || '').trim().toUpperCase();
  if (clean) activeSelectedRoutes.set(clean, Date.now() + 30_000);
}

function parseBbox(bboxStr?: string, viewerKey?: string, followedBusId?: number | null): [number, number, number, number] | null {
  if (!bboxStr) return null;
  const parts = String(bboxStr).split(',').map(Number);
  if (parts.length === 4 && parts.every(n => Number.isFinite(n))) {
    const [minLng, minLat, maxLng, maxLat] = parts;
    const bbox: [number, number, number, number] = [minLng, minLat, maxLng, maxLat];
    if (viewerKey) {
      viewportRefresher.updateViewport(viewerKey, bbox, followedBusId ?? null);
    }
    if (CONFIG.CHALO_ENABLED && !chaloManager.isKilled()) {
      chaloManager.recordViewerBbox(minLng, minLat, maxLng, maxLat);
    }
    if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled()) {
      const vpPids = new Set<number>(geometryStore.findRoutesInBbox(minLng, minLat, maxLng, maxLat, 100));
      for (const slot of busState.queryBboxSlots(minLng, minLat, maxLng, maxLat)) {
        const pid = busState.routeParentId[slot];
        if (pid > 0) vpPids.add(pid);
        if (vpPids.size >= 150) break;
      }
      if (vpPids.size > 0) {
        bmtcManager.recordViewportRoutes(Array.from(vpPids));
      }
    }
    return bbox;
  }
  return null;
}

function flushSseClient(client: SseClient): void {
  if (client.writing || client.queue.length === 0) return;
  client.writing = true;
  while (client.queue.length > 0) {
    const chunk = client.queue.shift()!;
    const ok = client.res.write(chunk);
    const now = Date.now();
    client.bytesSentWindow.push({ ts: now, bytes: Buffer.byteLength(chunk) });
    const cut = now - 60000;
    while (client.bytesSentWindow.length > 0 && client.bytesSentWindow[0].ts < cut) {
      client.bytesSentWindow.shift();
    }
    if (!ok) {
      client.res.once('drain', () => {
        client.writing = false;
        flushSseClient(client);
      });
      return;
    }
  }
  client.writing = false;
}

// Pre-serialized full snapshot cache refreshed every 1s for instant cold-load delivery
let preSerializedFullJson = '';
let preSerializedFullGzip: Buffer | null = null;
let preSerializedFullBr: Buffer | null = null;

function attachWarmupStatus(payload: any) {
  const wc = CONFIG.CHALO_ENABLED ? chaloManager.warmup() : { warming: false, scanned: 0, total: 0 };
  const wb = CONFIG.BMTC_ENABLED ? bmtcManager.warmup() : { warming: false, scanned: 0, total: 0 };
  const liveCount = payload.counts?.live ?? 0;
  const stillWarming = (wc.warming && wb.warming) || liveCount === 0;
  payload.warmup = {
    warming: stillWarming,
    scanned: wc.scanned + wb.scanned,
    total: Math.max(1, wc.total + wb.total),
  };
  if (stillWarming && payload.status !== 'cached' && payload.status !== 'upstream_offline') {
    payload.status = 'warming';
  }
  return payload;
}

function refreshPreSerializedSnapshot() {
  const full = attachWarmupStatus(busState.getCompactPayload(null, 0, '', false));
  const json = JSON.stringify(full);
  preSerializedFullJson = json;
  const buf = Buffer.from(json);
  preSerializedFullGzip = zlib.gzipSync(buf, { level: 1 });
  preSerializedFullBr = zlib.brotliCompressSync(buf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
  });
}

// 1-second SSE delta broadcast + pre-serialized full snapshot refresh
setInterval(() => {
  refreshPreSerializedSnapshot();
  if (sseClients.size === 0) {
    busState.clearDirtyFlags();
    return;
  }
  for (const client of sseClients.values()) {
    if (client.queue.length >= 64) {
      // Drop oldest delta frame on slow client backpressure
      client.queue.shift();
    }
    const delta = attachWarmupStatus(busState.getCompactPayload(client.bbox, 0, client.selectedRoute, true));
    if (delta.buses.length === 0 && delta.dropped.length === 0) continue;
    if (delta.buses.length > 0) {
      busState.recordSseEmit(delta.buses.map((b: any[]) => Number(b[0])), true);
    }
    const msg = `event: delta\ndata: ${JSON.stringify(delta)}\n\n`;
    client.queue.push(msg);
    flushSseClient(client);
  }
  busState.clearDirtyFlags();
}, 1000);

// 1. SSE /api/stream?bbox=&selectedRoute=
app.get('/api/stream', (req, reply) => {
  const rssMB = process.memoryUsage().rss / (1024 * 1024);
  const maxClients = rssMB > CONFIG.MAX_RSS_MB ? CONFIG.SSE_DEGRADED_CLIENTS : CONFIG.SSE_MAX_CLIENTS;
  if (sseClients.size >= maxClients) {
    return reply.code(503).send({ error: 'SSE client cap reached', maxClients });
  }

  const q = req.query as any;
  const cid = nextClientId++;
  const followedBusId = q.followedBusId ? Number(q.followedBusId) : null;
  const bbox = parseBbox(q.bbox, `sse:${cid}`, followedBusId);
  const selectedRoute = q.selectedRoute ? String(q.selectedRoute) : '';

  const corsOrigin = resolveCorsOrigin(req.headers.origin);
  const sseHeaders: Record<string, string> = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
  if (corsOrigin) {
    sseHeaders['Access-Control-Allow-Origin'] = corsOrigin;
    if (!allowAllOrigins) sseHeaders['Vary'] = 'Origin';
  }
  reply.raw.writeHead(200, sseHeaders);

  const client: SseClient = {
    id: cid,
    res: reply.raw,
    bbox,
    selectedRoute,
    queue: [],
    writing: false,
    bytesSentWindow: []
  };
  sseClients.set(client.id, client);

  const snapData = (!bbox && !selectedRoute && preSerializedFullJson)
    ? preSerializedFullJson
    : JSON.stringify(attachWarmupStatus(busState.getCompactPayload(bbox, 0, selectedRoute, false)));
  client.queue.push(`event: snapshot\ndata: ${snapData}\n\n`);
  flushSseClient(client);

  req.raw.on('close', () => {
    sseClients.delete(client.id);
    viewportRefresher.removeViewport(`sse:${client.id}`);
  });
});

// 2. Polling fallback GET /api/buses?bbox=&since=&selectedRoute=
app.get('/api/buses', (req, reply) => {
  const q = req.query as any;
  const bbox = parseBbox(q.bbox);
  const sinceTs = q.since ? parseInt(String(q.since), 10) : 0;
  const selectedRoute = q.selectedRoute ? String(q.selectedRoute) : '';
  if (selectedRoute) markSelectedRouteActive(selectedRoute);
  reply.header('Cache-Control', 'no-store');

  if (!bbox && !sinceTs && !selectedRoute && preSerializedFullJson) {
    const ae = String(req.headers['accept-encoding'] || '');
    reply.header('Content-Type', 'application/json; charset=utf-8');
    if (ae.includes('br') && preSerializedFullBr) {
      reply.header('Content-Encoding', 'br');
      return reply.send(preSerializedFullBr);
    }
    if (ae.includes('gzip') && preSerializedFullGzip) {
      reply.header('Content-Encoding', 'gzip');
      return reply.send(preSerializedFullGzip);
    }
    return reply.send(preSerializedFullJson);
  }

  return attachWarmupStatus(busState.getCompactPayload(bbox, sinceTs, selectedRoute, false));
});

// 3. Stop arrivals ETA
app.get('/api/stop/:id/arrivals', (req) => {
  const id = Number((req.params as any).id);
  const arrivals = getStopArrivals(id);
  return { serverTs: Date.now(), stopId: id, arrivals };
});

function ensureRouteStops(parentId: number, routeNo: string, dir: 'UP' | 'DOWN', pts: [number, number][]) {
  const rs = parentId ? routeStore.routeStops.get(parentId) : null;
  let stops: any[] = (dir === 'DOWN' && rs?.down?.length) ? rs.down : (rs?.up || []);
  if (stops.length > 0) return stops;

  // Check sibling parentIds with the same routeNo
  if (routeNo) {
    const siblings = routeStore.routesByNo?.get(String(routeNo).toUpperCase());
    if (siblings) {
      for (const sibId of siblings) {
        const srs = routeStore.routeStops.get(Number(sibId));
        const cand = (dir === 'DOWN' && srs?.down?.length) ? srs.down : (srs?.up || []);
        if (cand.length > 0) return cand;
      }
    }
  }

  // Fallback: match stops near the route polyline ordered along the polyline
  if (Array.isArray(pts) && pts.length >= 2 && routeStore.stops?.size > 0) {
    const matched: { stopid: number; name: string; lat: number; lng: number; idx: number }[] = [];
    const seenNames = new Set<string>();
    const step = Math.max(1, Math.floor(pts.length / 40));
    for (let i = 0; i < pts.length; i += step) {
      const [plat, plng] = pts[i];
      let bestStop: any = null;
      let bestD = 0.0014; // ~150m in deg
      for (const st of routeStore.stops.values()) {
        const d = Math.abs(st.lat - plat) + Math.abs(st.lng - plng);
        if (d < bestD) { bestD = d; bestStop = st; }
      }
      if (bestStop && !seenNames.has(bestStop.name)) {
        seenNames.add(bestStop.name);
        matched.push({ stopid: Number(bestStop.id), name: bestStop.name, lat: bestStop.lat, lng: bestStop.lng, idx: i });
      }
    }
    if (matched.length > 0) return matched;
  }
  return [];
}

// 4. Bus details + upcoming stops ETA
app.get('/api/bus/:id', async (req) => {
  const id = Number((req.params as any).id);
  const slot = busState.idToSlot.get(id);
  const routeParentId = slot !== undefined ? busState.routeParentId[slot] : 0;
  const routeNo = slot !== undefined ? busState.routeNos[slot] : '';
  const dir = slot !== undefined && busState.direction[slot] === 1 ? 'DOWN' : 'UP';
  const bvid = slot !== undefined ? busState.bmtcVehicleIds[slot] : 0;
  const plate = slot !== undefined ? busState.plates[slot] : '';
  const curAgeSec = slot !== undefined ? Math.floor((Date.now() - busState.fixTs[slot]) / 1000) : 0;
  if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled()) {
    const refreshTask = (async () => {
      let targetVid = bvid;
      if (!targetVid && plate && plate.length >= 6) {
        const resolved = await bmtcManager.lookupVehicleIdByPlate(plate).catch(() => null);
        if (resolved && resolved > 0) {
          targetVid = resolved;
          if (slot !== undefined) busState.bmtcVehicleIds[slot] = resolved;
        }
      }
      if (targetVid > 0) {
        await bmtcManager.feed.pollVehicleNow(targetVid).catch(() => {});
      }
    })();
    if (curAgeSec >= 30) {
      await Promise.race([refreshTask, new Promise(r => setTimeout(r, 1200))]);
    }
    if (routeParentId > 0) bmtcManager.feed.pollRouteNow(routeParentId).catch(() => {});
  }
  const tripStops: any[] = [];

  const g = routeParentId ? await ensureRouteGeometry(routeParentId) : { up: [], down: [] };
  const pts = (dir === 'DOWN' && Array.isArray(g.down) && g.down.length >= 2) ? g.down : (g.up || []);
  let stops: any[] = ensureRouteStops(routeParentId, routeNo, dir, pts);

  if ((!stops || stops.length === 0) && Array.isArray(tripStops) && tripStops.length > 0) {
    stops = tripStops
      .map((s: any, idx: number) => ({
        stopid: Number(s.stationid || s.stopid || idx + 1),
        name: String(s.stationname || s.stopname || s.name || `Stop ${idx + 1}`),
        lat: Number(s.latitude || s.lat || 0),
        lng: Number(s.longitude || s.lng || 0),
        eta: s.eta || s.arrivaltime || ''
      }))
      .filter(s => Number.isFinite(s.lat) && Number.isFinite(s.lng) && s.lat !== 0);
  }
  const gtfsMeta = gtfsLookup.getRouteOriginDest(routeNo);

  return {
    serverTs: Date.now(),
    busId: id,
    routeNo,
    routeParentId,
    origin: stops[0]?.name || gtfsMeta?.origin || '',
    destination: stops[stops.length - 1]?.name || gtfsMeta?.destination || '',
    stops,
    points: pts,
    upcomingStops: getBusUpcomingStops(id),
    tripStops
  };
});

// 5. Routes & Geometry
app.get('/api/routes', (req) => {
  const q = String((req.query as any).q || '');
  const limit = Math.min(50, parseInt(String((req.query as any).limit || '25'), 10));
  const results = routeStore.searchRoutes(q, limit);
  return { query: q, total: results.length, routes: results };
});

async function ensureRouteGeometry(id: number) {
  let g = geometryStore.getClientGeom(id);
  if (Array.isArray(g?.up) && g.up.length >= 2) return g;
  const route = routeStore.getRoute(id);
  const rs = routeStore.routeStops.get(id);

  // Try BMTC RoutePoints through shared rate gate (fallback to stop sequence)
  const buildFromStops = (stops: any[]) =>
    (Array.isArray(stops) ? stops : [])
      .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)) && Number(s.lat) !== 0)
      .map((s: any) => [Number(s.lat), Number(s.lng)] as [number, number]);

  let upPts: [number, number][] = [];
  let downPts: [number, number][] = [];
  if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled()) {
    const bmtcPts = await bmtcManager.feed.getCachedRoutePoints(id).catch(() => []);
    if (bmtcPts.length >= 2) upPts = bmtcPts;
  }
  if (upPts.length < 2 && route?.routeNo && CONFIG.CHALO_ENABLED) {
    const chaloRoutes = chaloManager.catalogue.findRoutesByName(route.routeNo);
    if (chaloRoutes.length > 0) {
      const details = await chaloManager.catalogue.getOrFetchRouteDetails(chaloRoutes[0].routeId).catch(() => null);
      const seq = details?.route?.stopSequenceWithDetails;
      if (Array.isArray(seq) && seq.length >= 2) {
        upPts = seq
          .map((s: any) => [Number(s.stop_lat), Number(s.stop_lon)] as [number, number])
          .filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[0] !== 0);
      }
    }
  }
  if (upPts.length < 2 && rs?.up?.length) upPts = buildFromStops(rs.up);
  if (upPts.length >= 2) geometryStore.setOnDemandCorridor(id, 'UP', upPts, rs?.up || []);

  if (rs?.down?.length) {
    downPts = buildFromStops(rs.down);
    if (downPts.length >= 2) geometryStore.setOnDemandCorridor(id, 'DOWN', downPts, rs.down);
  }
  return geometryStore.getClientGeom(id);
}

app.post('/api/viewport', (req) => {
  const q = (req.query as any) || {};
  const b = (req.body as any) || {};
  const followed = Number(q.followedBusId ?? b.followedBusId ?? 0) || null;
  const parsed = parseBbox(String(q.bbox || b.bbox || ''), `http:${req.ip || 'anon'}`, followed);
  return { ok: Boolean(parsed) };
});

app.get('/api/viewport', (req) => {
  const q = (req.query as any) || {};
  const followed = Number(q.followedBusId ?? 0) || null;
  const parsed = parseBbox(String(q.bbox || ''), `http:${req.ip || 'anon'}`, followed);
  return { ok: Boolean(parsed) };
});

app.get('/api/route-geoms', async (req) => {
  const rawIds = String((req.query as any).ids || '');
  const ids = rawIds.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0).slice(0, 150);
  const geoms: Record<number, { up: [number, number][]; down: [number, number][] }> = {};
  for (const id of ids) {
    const g = geometryStore.getClientGeom(id);
    if (Array.isArray(g?.up) && g.up.length >= 2) {
      geoms[id] = { up: g.up, down: g.down || [] };
    }
  }
  return { geoms };
});

app.get('/api/route-geom/:id', async (req) => {
  const id = Number((req.params as any).id);
  const g = await ensureRouteGeometry(id);
  const route = routeStore.getRoute(id);
  const rs = routeStore.routeStops.get(id);
  return {
    routeId: id,
    routeNo: route?.routeNo || '',
    up: g.up,
    down: g.down,
    upStops: rs?.up || [],
    downStops: rs?.down || []
  };
});

app.get('/api/route/:id', async (req) => {
  const id = Number((req.params as any).id);
  const routeForTrigger = routeStore.getRoute(id);
  let routePollPromise: Promise<any> | null = null;
  if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled() && id > 0) {
    bmtcManager.recordViewportRoutes([id]);
    routePollPromise = bmtcManager.feed.pollRouteNow(id).catch(() => null);
  }
  let chaloTriggered = false;
  if (CONFIG.CHALO_ENABLED && routeForTrigger?.routeNo) {
    for (const m of chaloManager.catalogue.findRoutesByName(routeForTrigger.routeNo)) {
      chaloManager.socketFeed.requestOnce(`routes:${m.routeId}`);
      chaloTriggered = true;
    }
  }
  const waitTasks: Promise<any>[] = [];
  if (routePollPromise) waitTasks.push(routePollPromise);
  if (chaloTriggered) waitTasks.push(new Promise(r => setTimeout(r, 350)));
  if (waitTasks.length > 0) {
    await Promise.race([Promise.allSettled(waitTasks), new Promise(r => setTimeout(r, 1200))]);
  }
  const g = await ensureRouteGeometry(id);
  const route = routeStore.getRoute(id);
  const rs = routeStore.routeStops.get(id);
  const upStops = (rs?.up?.length) ? rs.up : ensureRouteStops(id, route?.routeNo || '', 'UP', g.up || []);
  const downStops = (rs?.down?.length) ? rs.down : ensureRouteStops(id, route?.routeNo || '', 'DOWN', g.down || []);
  const gtfsMeta = gtfsLookup.getRouteOriginDest(route?.routeNo || '');
  const now = Date.now();
  const normTargetRoute = String(route?.routeNo || '').trim().toUpperCase().replace(/\s+/g, ' ');
  const liveBuses: any[] = [];
  for (const slot of busState.getDeduplicatedSlots()) {
    if (busState.isCached[slot] === 1) continue;
    const slotRoute = String(busState.routeNos[slot] || '').trim().toUpperCase().replace(/\s+/g, ' ');
    if (busState.routeParentId[slot] !== id && (!normTargetRoute || slotRoute !== normTargetRoute)) continue;
    const ageSec = Math.max(0, Math.floor((now - busState.fixTs[slot]) / 1000));
    if (ageSec > CONFIG.DELAYED_MAX_AGE_SEC) continue;
    if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled() && ageSec >= 30 && liveBuses.length < 12) {
      const bvid = busState.bmtcVehicleIds[slot];
      const plate = busState.plates[slot];
      if (bvid > 0) {
        bmtcManager.feed.pollVehicleNow(bvid).catch(() => {});
      } else if (plate && plate.length >= 6) {
        bmtcManager.lookupVehicleIdByPlate(plate)
          .then((resolved) => {
            if (resolved && resolved > 0) {
              busState.bmtcVehicleIds[slot] = resolved;
              return bmtcManager.feed.pollVehicleNow(resolved);
            }
          })
          .catch(() => {});
      }
    }
    liveBuses.push({
      id: busState.ids[slot],
      plate: busState.plates[slot],
      route: busState.routeNos[slot] || route?.routeNo || '',
      lat: Math.round(busState.lat[slot] * 1e5) / 1e5,
      lng: Math.round(busState.lng[slot] * 1e5) / 1e5,
      heading: Math.round(busState.heading[slot]),
      speed: Math.round(busState.obsSpeedMs[slot] * 3.6),
      speedMs: Number((busState.obsSpeedMs[slot] || 0).toFixed(2)),
      ageSec,
      fixTs: busState.fixTs[slot],
      direction: busState.direction[slot] === 1 ? 'DOWN' : 'UP',
      s: Math.round(busState.s[slot]),
      isSnapped: busState.isSnapped[slot] === 1,
      isOffRoute: busState.isDetour[slot] === 1,
    });
  }
  return {
    routeId: id,
    routeNo: route?.routeNo || `Route ${id}`,
    origin: upStops?.[0]?.name || gtfsMeta?.origin || '',
    destination: upStops?.[upStops.length - 1]?.name || gtfsMeta?.destination || '',
    points: g.up || [],
    downPoints: g.down || [],
    upStops,
    downStops,
    liveBuses,
  };
});

// 6. Stops, Fare, Directions
app.get('/api/stops', (req) => {
  const q = String((req.query as any).q || '');
  const lat = parseFloat((req.query as any).lat);
  const lng = parseFloat((req.query as any).lng);
  if (!isNaN(lat) && !isNaN(lng)) {
    const nearby: any[] = [];
    for (const s of routeStore.stops.values()) {
      const d = haversineDistanceKm(lat, lng, s.lat, s.lng) * 1000;
      if (d <= 1200) nearby.push({ ...s, distM: Math.round(d) });
    }
    nearby.sort((a, b) => a.distM - b.distM);
    return { stops: nearby.slice(0, 15) };
  }
  const stops = routeStore.searchStops(q, 25);
  return { query: q, total: stops.length, stops };
});

app.get('/api/fare', async (req, reply) => {
  const q = req.query as any;
  const fromId = Number(q.from);
  const toId = Number(q.to);
  const fromStop = routeStore.stops.get(fromId);
  const toStop = routeStore.stops.get(toId);
  if (!fromStop || !toStop) {
    return reply.code(400).send({ error: 'Invalid or unknown stop id' });
  }
  const distKm = haversineDistanceKm(fromStop.lat, fromStop.lng, toStop.lat, toStop.lng);
  const routeNo = String(q.routeNo || '');
  const isVayu = /^KIA-/i.test(routeNo);
  const isAc = Boolean(q.isAc) || /^(V-|VV-|KIA-)/i.test(routeNo);
  const serviceCategory = isVayu ? 'vayu_vajra_ac' : (isAc ? 'vajra_ac' : 'ordinary');
  const officialRangeInr = isVayu
    ? { min: 200, max: 425 }
    : (isAc ? { min: null, max: 90 } : { min: 10, max: 45 });

  return {
    verified: false,
    fareAvailable: false,
    estimatedFareInr: null,
    distanceKm: Number(distKm.toFixed(2)),
    serviceCategory,
    officialRangeInr,
    source: 'BMTC Official Fare Revision (Karnataka Transport Dept., ~35% revision)',
    effectiveDate: '2025-01-05',
    reason: 'Exact stage-wise BMTC fare table is not available in the backend; official published range is provided instead of an invented estimate.',
  };
});

app.get('/api/directions', async (req, reply) => {
  const q = req.query as any;
  const fromId = Number(q.from);
  const toId = Number(q.to);
  if (!fromId || !toId || fromId === toId) {
    return reply.code(400).send({ error: 'Missing or invalid from/to stop id' });
  }
  const { directRoutes, options } = routeStore.planJourneys(fromId, toId, { maxOptions: 8 });
  return { fromId, toId, directRoutes, options };
});

// 7. MapLibre proxy routes (CARTO primary without requiring API key; OpenFreeMap fallback)
app.get('/api/map/:provider/style.json', async (req, reply) => {
  const provider = String((req.params as any).provider || 'carto');
  if (provider !== 'carto' && provider !== 'ofm') return reply.code(404).send({ error: 'Unknown provider' });
  const q = req.query as any;
  const theme = String(q.theme || 'light').toLowerCase() === 'dark' ? 'dark' : 'light';
  const cacheKey = `style_${provider}_${theme}.json`;
  let cached = mapProxyService.getCache(cacheKey);
  if (!cached) {
    try {
      const keyQ = CONFIG.CARTO_API_KEY ? `?api_key=${CONFIG.CARTO_API_KEY}` : '';
      const upstreamUrl = provider === 'ofm'
        ? (theme === 'dark' ? 'https://tiles.openfreemap.org/styles/dark' : 'https://tiles.openfreemap.org/styles/positron')
        : `https://basemaps.cartocdn.com/gl/${theme === 'dark' ? 'dark-matter-gl-style' : 'voyager-gl-style'}/style.json${keyQ}`;
      const { body } = await mapProxyService.fetchUpstream(upstreamUrl, false);
      const parsedStyle = JSON.parse(body);
      if (provider === 'ofm') {
        await mapProxyService.resolveOfmTileTemplate(parsedStyle);
      } else {
        const firstVec: any = Object.values(parsedStyle.sources || {}).find((s: any) => s.type === 'vector');
        mapProxyService.cartoAssets[theme] = {
          spriteBase: (parsedStyle.sprite || '').split('?')[0],
          glyphsTemplate: (parsedStyle.glyphs || '').split('?')[0],
          tileTemplate: (firstVec?.tiles?.[0] || '').split('?')[0]
        };
      }
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3001';
      const baseProxyUrl = `${proto}://${host}/api/map`;
      const rewritten = mapProxyService.rewriteStyle(body, baseProxyUrl, provider, theme);
      mapProxyService.setCache(cacheKey, Buffer.from(rewritten), 'application/json; charset=utf-8');
      cached = mapProxyService.getCache(cacheKey);
    } catch {
      return reply.code(502).send({ error: 'Failed to fetch map style' });
    }
  }
  reply.header('Content-Type', cached.contentType);
  reply.header('X-Basemap-Provider', provider === 'ofm' ? 'OpenFreeMap' : 'CARTO');
  reply.header('Cache-Control', 'public, max-age=3600');
  return reply.send(cached.data);
});

app.get('/api/map/:provider/sprite*', async (req, reply) => {
  const provider = String((req.params as any).provider || '');
  const rawStar = String((req.params as any)['*'] || '');
  const q = req.query as any;
  const theme = String(q.theme || 'light').toLowerCase() === 'dark' ? 'dark' : 'light';
  if ((provider !== 'carto' && provider !== 'ofm') || !/^(@2x)?\.(json|png)$/.test(rawStar)) {
    return reply.code(400).send();
  }
  const cacheKey = `sprite_${provider}_${theme}${rawStar}`;
  let cached = mapProxyService.getCache(cacheKey);
  if (!cached) {
    try {
      const styleSlug = theme === 'dark' ? 'dark-matter-gl-style' : 'voyager-gl-style';
      const cartoSpriteBase = mapProxyService.cartoAssets[theme]?.spriteBase || `https://tiles.basemaps.cartocdn.com/v/20261118-01/gl/${styleSlug}/sprite`;
      const keySuffix = CONFIG.CARTO_API_KEY ? `?key=${CONFIG.CARTO_API_KEY}` : '';
      const upstreamUrl = provider === 'ofm'
        ? `https://tiles.openfreemap.org/sprites/ofm_f384/ofm${rawStar}`
        : `${cartoSpriteBase}${rawStar}${keySuffix}`;
      const { body, contentType } = await mapProxyService.fetchUpstream(upstreamUrl, true);
      mapProxyService.setCache(cacheKey, body, contentType);
      cached = mapProxyService.getCache(cacheKey);
    } catch {
      return reply.code(502).send();
    }
  }
  reply.header('Content-Type', cached.contentType);
  reply.header('Cache-Control', 'public, max-age=86400, immutable');
  return reply.send(cached.data);
});

app.get('/api/map/:provider/fonts/:fontstack/:range.pbf', async (req, reply) => {
  const { provider, fontstack, range } = req.params as any;
  if ((provider !== 'carto' && provider !== 'ofm') || !/^\d+-\d+$/.test(range)) {
    return reply.code(400).send();
  }
  const resolvedFont = String(fontstack).toLowerCase().includes('barlow') ? 'Open Sans Bold' : String(fontstack);
  const cacheKey = `fonts_${provider}_${resolvedFont}_${range}`;
  let cached = mapProxyService.getCache(cacheKey);
  if (!cached) {
    try {
      const encodedFont = encodeURIComponent(resolvedFont);
      const cartoGlyphs = mapProxyService.cartoAssets.light?.glyphsTemplate || mapProxyService.cartoAssets.dark?.glyphsTemplate || 'https://tiles.basemaps.cartocdn.com/v/20261118-01/fonts/{fontstack}/{range}.pbf';
      const keySuffix = CONFIG.CARTO_API_KEY ? `?key=${CONFIG.CARTO_API_KEY}` : '';
      const upstreamUrl = provider === 'ofm'
        ? `https://tiles.openfreemap.org/fonts/${encodedFont}/${range}.pbf`
        : `${cartoGlyphs.replace('{fontstack}', encodedFont).replace('{range}', range)}${keySuffix}`;
      const { body } = await mapProxyService.fetchUpstream(upstreamUrl, true);
      mapProxyService.setCache(cacheKey, body, 'application/x-protobuf');
      cached = mapProxyService.getCache(cacheKey);
    } catch {
      return reply.code(502).send();
    }
  }
  reply.header('Content-Type', 'application/x-protobuf');
  reply.header('Cache-Control', 'public, max-age=604800, immutable');
  return reply.send(cached.data);
});

app.get('/api/map/:provider/tiles/:z/:x/:y.mvt', async (req, reply) => {
  const p = req.params as any;
  const provider = String(p.provider || '');
  const z = parseInt(p.z, 10), x = parseInt(p.x, 10), y = parseInt(p.y, 10);
  if ((provider !== 'carto' && provider !== 'ofm') || isNaN(z) || isNaN(x) || isNaN(y) || z < 0 || z > 22 || x < 0 || y < 0) {
    return reply.code(400).send();
  }
  const key = `tile_${provider}_${z}_${x}_${y}`;
  let cached = mapProxyService.getCache(key);
  if (!cached) {
    try {
      if (provider === 'carto') mapProxyService.recordTileRequest();
      const cartoTile = mapProxyService.cartoAssets.light?.tileTemplate || mapProxyService.cartoAssets.dark?.tileTemplate || 'https://tiles.basemaps.cartocdn.com/v/20261118-01/vectortiles/carto.streets/v2/{z}/{x}/{y}.mvt';
      const keySuffix = CONFIG.CARTO_API_KEY ? `?key=${CONFIG.CARTO_API_KEY}` : '';
      const upstreamUrl = provider === 'ofm'
        ? (mapProxyService.ofmTileTemplate || 'https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf').replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))
        : `${cartoTile.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))}${keySuffix}`;
      const { body } = await mapProxyService.fetchUpstream(upstreamUrl, true);
      mapProxyService.setCache(key, body, 'application/x-protobuf');
      cached = mapProxyService.getCache(key);
    } catch {
      return reply.code(502).send({ error: 'Tile fetch failed' });
    }
  }
  reply.header('Content-Type', 'application/x-protobuf');
  reply.header('Cache-Control', 'public, max-age=86400, immutable');
  return reply.send(cached.data);
});

// Google Map Tiles API session & 2D roadmap tile proxy
let googleSession: { token: string; expiryMs: number } | null = null;
async function ensureGoogleSession(): Promise<string | null> {
  if (!CONFIG.GOOGLE_MAPS_API_KEY) return null;
  const now = Date.now();
  if (googleSession && googleSession.expiryMs - now > 300000) {
    return googleSession.token;
  }
  const res = await fetch(`https://tile.googleapis.com/v1/createSession?key=${encodeURIComponent(CONFIG.GOOGLE_MAPS_API_KEY)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mapType: 'roadmap', language: 'en-IN', region: 'IN' })
  });
  if (!res.ok) {
    throw new Error(`Google createSession HTTP ${res.status}`);
  }
  const j = (await res.json()) as any;
  if (!j?.session) throw new Error('Google createSession missing session token');
  const expSec = Number(j.expiry || 0);
  googleSession = {
    token: String(j.session),
    expiryMs: expSec > 1e9 ? expSec * 1000 : now + 3600 * 1000
  };
  return googleSession.token;
}

app.get('/api/map/google/session', async () => {
  if (!CONFIG.GOOGLE_MAPS_API_KEY) {
    return { ok: false, reason: 'GOOGLE_MAPS_API_KEY not configured' };
  }
  try {
    await ensureGoogleSession();
    return {
      ok: true,
      tileUrl: '/api/map/google/tiles/{z}/{x}/{y}',
      attribution: '© Google',
      expiresAt: googleSession ? new Date(googleSession.expiryMs).toISOString() : null
    };
  } catch (err: any) {
    googleSession = null;
    return { ok: false, reason: err?.message || 'Google session failed' };
  }
});

app.get('/api/map/google/tiles/:z/:x/:y', async (req, reply) => {
  const p = req.params as any;
  const z = parseInt(p.z, 10), x = parseInt(p.x, 10), y = parseInt(p.y, 10);
  if (isNaN(z) || isNaN(x) || isNaN(y) || z < 0 || z > 22 || x < 0 || y < 0) {
    return reply.code(400).send();
  }
  const key = `google_2d_${z}_${x}_${y}`;
  let cached = mapProxyService.getCache(key);
  if (!cached) {
    try {
      const token = await ensureGoogleSession();
      if (!token) return reply.code(503).send();
      const url = `https://tile.googleapis.com/v1/2dtiles/${z}/${x}/${y}?session=${encodeURIComponent(token)}&key=${encodeURIComponent(CONFIG.GOOGLE_MAPS_API_KEY)}`;
      const res = await fetch(url);
      if (res.status === 401 || res.status === 403) googleSession = null;
      if (!res.ok) return reply.code(res.status >= 500 ? 502 : res.status).send();
      const buf = Buffer.from(await res.arrayBuffer());
      const ct = res.headers.get('content-type') || 'image/png';
      mapProxyService.setCache(key, buf, ct);
      cached = mapProxyService.getCache(key);
    } catch {
      return reply.code(502).send();
    }
  }
  reply.header('Content-Type', cached.contentType || 'image/png');
  reply.header('Cache-Control', 'public, max-age=3600');
  return reply.send(cached.data);
});

// 8. /health & /debug
function buildDiagnostics() {
  const mem = process.memoryUsage();
  const now = Date.now();
  const countsByState = { live: 0, delayed: 0, parked: 0, moving: 0, stopped: 0, detour: 0, cached: 0, total: busState.size };
  const fixAgeHistogram = { le60: 0, le120: 0, le180: 0, le240: 0, le300: 0, le1800: 0, gt1800: 0 };
  const staleOver5mBreakdown = { total: 0, cached: 0, liveBmtc: 0, liveChalo: 0 };
  const mkLiveNode = () => ({ moving: { onRoute: 0, detour: 0 }, stopped: { onRoute: 0, detour: 0 } });
  const liveBreakdown = {
    total: 0,
    standard: mkLiveNode(),
    ac: mkLiveNode(),
    express: mkLiveNode(),
    feeder: mkLiveNode()
  };
  const mkFlagBuckets = () => ({ le60: 0, le120: 0, le180: 0, le300: 0, le600: 0, le1800: 0, gt1800: 0, total: 0 });
  const flagCrossTab = {
    flag0: mkFlagBuckets(),
    flag1: mkFlagBuckets(),
    unknown: mkFlagBuckets(),
    oldestAgeWithFlag0Sec: null as number | null,
    youngestAgeWithFlag1Sec: null as number | null
  };
  const typeNames = ['standard', 'ac', 'express', 'feeder'] as const;

  for (const slot of busState.idToSlot.values()) {
    const age = Math.max(0, Math.floor((now - busState.fixTs[slot]) / 1000));
    if (age <= 60) fixAgeHistogram.le60++;
    if (age <= 120) fixAgeHistogram.le120++;
    if (age <= 180) fixAgeHistogram.le180++;
    if (age <= 240) fixAgeHistogram.le240++;
    if (age <= 300) fixAgeHistogram.le300++;
    if (age <= 1800) fixAgeHistogram.le1800++;
    else fixAgeHistogram.gt1800++;

    if (busState.isCached[slot] === 1) {
      countsByState.cached++;
    } else {
      const sf = busState.staleFlag[slot];
      const row = sf === 0 ? flagCrossTab.flag0 : (sf === 1 ? flagCrossTab.flag1 : flagCrossTab.unknown);
      row.total++;
      if (age <= 60) row.le60++;
      else if (age <= 120) row.le120++;
      else if (age <= 180) row.le180++;
      else if (age <= 300) row.le300++;
      else if (age <= 600) row.le600++;
      else if (age <= 1800) row.le1800++;
      else row.gt1800++;
      if (sf === 0 && (flagCrossTab.oldestAgeWithFlag0Sec === null || age > flagCrossTab.oldestAgeWithFlag0Sec)) {
        flagCrossTab.oldestAgeWithFlag0Sec = age;
      }
      if (sf === 1 && (flagCrossTab.youngestAgeWithFlag1Sec === null || age < flagCrossTab.youngestAgeWithFlag1Sec)) {
        flagCrossTab.youngestAgeWithFlag1Sec = age;
      }
    }
    if (age > CONFIG.LIVE_MAX_AGE_SEC && age <= CONFIG.DELAYED_MAX_AGE_SEC) {
      staleOver5mBreakdown.total++;
      if (busState.isCached[slot] === 1) staleOver5mBreakdown.cached++;
      else if (busState.sourceId[slot] === 1) staleOver5mBreakdown.liveChalo++;
      else staleOver5mBreakdown.liveBmtc++;
    }

    const st = busState.state[slot];
    if (st === STATE_PARKED) countsByState.parked++;
    else if (st === STATE_DELAYED) countsByState.delayed++;
    else {
      countsByState.live++;
      if (busState.isCached[slot] === 0) {
        const tc = typeNames[busState.typeClass[slot]] || 'standard';
        const motionKey = (st === STATE_STOPPED || busState.stationaryCount[slot] >= 2) ? 'stopped' : 'moving';
        const routeKey = busState.isDetour[slot] ? 'detour' : 'onRoute';
        liveBreakdown[tc][motionKey][routeKey]++;
        liveBreakdown.total++;
      }
    }

    if (st === STATE_STOPPED) countsByState.stopped++;
    else if (st === STATE_MOVING) countsByState.moving++;
    if (busState.isDetour[slot]) countsByState.detour++;
  }

  let totalSseBytes1m = 0;
  for (const c of sseClients.values()) {
    for (const item of c.bytesSentWindow) {
      if (now - item.ts <= 60000) totalSseBytes1m += item.bytes;
    }
  }
  const sseBytesPerClientPerMin = sseClients.size > 0 ? Math.round(totalSseBytes1m / sseClients.size) : 0;

  return {
    status: 'ok',
    uptimeSec: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    eventLoopDelayMs: {
      p50: Number((elMonitor.percentile(50) / 1e6).toFixed(2)),
      p99: Number((elMonitor.percentile(99) / 1e6).toFixed(2))
    },
    memory: {
      rssMB: (mem.rss / 1048576).toFixed(1),
      heapUsedMB: (mem.heapUsed / 1048576).toFixed(1),
      heapTotalMB: (mem.heapTotal / 1048576).toFixed(1),
      externalMB: (mem.external / 1048576).toFixed(1),
      arrayBuffersMB: (mem.arrayBuffers / 1048576).toFixed(1)
    },
    fixAgeHistogram,
    staleOver5mBreakdown,
    sseClients: sseClients.size,
    sseBytesPerClientPerMin,
    countsByState,
    liveBreakdown,
    perSourceLive: busState.getSourcesDiagnostics().byEndpoint,
    coverage: busState.getCoverageAndFreshnessStats(),
    flagCrossTab,
    newFixesPerSec: Number((busState.newFixTimestamps.length / 60).toFixed(2)),
    sourceHealth: busState.arbiter.getHealth(),
    bmtc: bmtcManager.getDiagnostics(),
    chalo: chaloManager.getDiagnostics()
  };
}

app.get('/health', () => buildDiagnostics());
app.get('/debug', () => buildDiagnostics());

app.get('/debug/region', (req) => {
  const q = req.query as any;
  const bbox = parseBbox(q.bbox) || [77.20, 12.55, 77.95, 13.00];
  const clsFilter = String(q.class || 'all').toLowerCase();
  const now = Date.now();
  const byAgeBucket = { le60: 0, le300: 0, le1800: 0, gt1800: 0 };
  const routeMap = new Map<number, { routeId: number; routeNo: string; busCount: number; liveCount: number; delayedCount: number; source: string }>();
  const perClass: Record<string, { total: number; gt5m: number; sumPollAge: number }> = {
    standard: { total: 0, gt5m: 0, sumPollAge: 0 },
    ac: { total: 0, gt5m: 0, sumPollAge: 0 },
    express: { total: 0, gt5m: 0, sumPollAge: 0 },
    feeder: { total: 0, gt5m: 0, sumPollAge: 0 }
  };
  const NUM_TO_TC = ['standard', 'ac', 'express', 'feeder'];

  for (const slot of busState.getDeduplicatedSlots()) {
    if (busState.isCached[slot] === 1) continue;
    const ageSec = Math.max(0, Math.floor((now - busState.fixTs[slot]) / 1000));
    const tc = NUM_TO_TC[busState.typeClass[slot]] || 'standard';
    if (ageSec <= 1800) {
      perClass[tc].total++;
      perClass[tc].sumPollAge += ageSec;
      if (ageSec > 300) perClass[tc].gt5m++;
    }

    const lng = busState.lng[slot], lat = busState.lat[slot];
    if (lng < bbox[0] || lng > bbox[2] || lat < bbox[1] || lat > bbox[3]) continue;
    if (clsFilter !== 'all' && tc !== clsFilter) continue;

    if (ageSec <= 60) byAgeBucket.le60++;
    else if (ageSec <= 300) byAgeBucket.le300++;
    else if (ageSec <= 1800) byAgeBucket.le1800++;
    else byAgeBucket.gt1800++;

    const rid = busState.routeParentId[slot] || 0;
    const rNo = busState.routeNos[slot] || String(rid);
    const src = busState.sourceId[slot] === 1 ? 'chalo' : 'bmtc';
    let entry = routeMap.get(rid);
    if (!entry) {
      entry = { routeId: rid, routeNo: rNo, busCount: 0, liveCount: 0, delayedCount: 0, source: src };
      routeMap.set(rid, entry);
    }
    if (ageSec <= 1800) {
      entry.busCount++;
      if (ageSec <= 300) entry.liveCount++;
      else entry.delayedCount++;
    }
  }

  const routes = Array.from(routeMap.values()).sort((a, b) => b.busCount - a.busCount);

  const perClassStaleOver5m: Record<string, any> = {};
  for (const [k, v] of Object.entries(perClass)) {
    const rc = busState.receiptAgeCountByClass[k] || 0;
    perClassStaleOver5m[k] = {
      total: v.total,
      gt5m: v.gt5m,
      shareGt5m: v.total > 0 ? Number((v.gt5m / v.total).toFixed(3)) : 0,
      avgReceiptAgeSec: rc > 0 ? Math.round((busState.receiptAgeSumByClass[k] || 0) / rc) : 0,
      avgPollAgeSec: v.total > 0 ? Math.round(v.sumPollAge / v.total) : 0
    };
  }

  return {
    bbox,
    classFilter: clsFilter,
    totalInBbox: byAgeBucket.le60 + byAgeBucket.le300 + byAgeBucket.le1800,
    byAgeBucket,
    routesCount: routes.length,
    routes: routes.slice(0, 100),
    perClassStaleOver5m
  };
});

app.get('/debug/coverage', () => {
  const now = Date.now();
  let seenLast5m = 0;
  let seenLast30m = 0;
  let parkedGt30m = 0;
  let cachedSnapshotOnly = 0;
  const classCounts = { standard: 0, ac: 0, express: 0, feeder: 0, all: 0 };
  const deduped = busState.getDeduplicatedSlots();
  const dedupedSet = new Set(deduped);

  for (const slot of busState.idToSlot.values()) {
    if (busState.isCached[slot] === 1) {
      cachedSnapshotOnly++;
      continue;
    }
    const ageSec = Math.max(0, Math.floor((now - busState.fixTs[slot]) / 1000));
    if (ageSec <= 300) seenLast5m++;
    if (ageSec <= 1800) {
      seenLast30m++;
      if (dedupedSet.has(slot)) {
        const tc = busState.typeClass[slot];
        if (tc === 1) classCounts.ac++;
        else if (tc === 2) classCounts.express++;
        else if (tc === 3) classCounts.feeder++;
        else classCounts.standard++;
        classCounts.all++;
      }
    } else {
      parkedGt30m++;
    }
  }

  const sockStats = chaloManager.socketFeed.getStats();
  const crtsCoverage = chaloManager.socketFeed.getCoverageReport();
  const bmtcStats = bmtcManager.getDiagnostics();
  const coverage = busState.getCoverageAndFreshnessStats();
  const payload = busState.getCompactPayload(null, 0, '', false);
  return {
    timestamp: new Date().toISOString(),
    providers: ['bmtc', 'chalo'].filter(p => (p === 'bmtc' ? CONFIG.BMTC_ENABLED : CONFIG.CHALO_ENABLED)),
    sourceMode: CONFIG.SOURCE_MODE,
    totalDistinctRegistrations: busState.plateToSlots.size,
    busCounts: {
      live: payload.counts.live,
      delayed: payload.counts.delayed,
      parked: payload.counts.parked,
      allActive: payload.counts.all,
      totalStored: busState.idToSlot.size,
    },
    coverage,
    seenLast5m,
    seenLast30m,
    parkedGt30m,
    cachedSnapshotOnly,
    routes: {
      catalogueTotal: sockStats.catalogueSize,
      bmtcParentRoutes: bmtcStats.totalParentRoutes,
      bmtcHotRoutes: bmtcStats.hotRoutesCount,
      bmtcActiveRoutes: bmtcStats.activeRoutesCount,
      hotRoutes: sockStats.hotRouteCount,
      warmRoutes: sockStats.warmRouteCount,
      coldRoutes: sockStats.coldRouteCount,
      activeSubscriptions: sockStats.activeSubscriptions,
    },
    bmtc: bmtcStats,
    crtsCoverage,
    discovery: chaloManager.discovery.getDiagnostics(),
    dropReasons: {
      ...busState.decisionCounts,
      dedupedByPlate: busState.lastDedupedByPlateCount,
      staleOver30m: parkedGt30m
    },
    classificationCounts: classCounts,
  };
});

app.get('/debug/completeness', (req) => {
  const query = (req.query as Record<string, string>) || {};
  const q = (query.q || '').trim();
  const routeIdParam = (query.routeId || '').trim();
  const crts = chaloManager.socketFeed.getCompletenessAudit(q || undefined);
  const payload = busState.getCompactPayload(null, 0, '', false);
  const apiPlates = new Set<string>();
  for (const b of payload.buses) {
    if (b[1]) apiPlates.add(String(b[1]));
  }

  const seenEntries = chaloManager.socketFeed.getSeenRegistrationEntries();
  const now = Date.now();
  let crtsSeenInApiBusesCount = 0;
  let crtsSeenButMissingFromApiBusesCount = 0;
  const missingBreakdown: Record<string, number> = {
    parked_over_delayed_max_age: 0,
    retired_or_evicted_from_busState: 0,
    cached_only: 0,
    other_filtered: 0,
  };
  const crtsSeenButMissingSample: Array<{
    registration: string;
    lastSeenAt: string;
    lastFixTs: string;
    ageSinceFixSec: number;
    routeIds: string[];
    reason: string;
  }> = [];

  for (const entry of seenEntries) {
    if (apiPlates.has(entry.registration)) {
      crtsSeenInApiBusesCount++;
      continue;
    }
    crtsSeenButMissingFromApiBusesCount++;
    const slots = busState.plateToSlots.get(entry.registration);
    let reason = 'retired_or_evicted_from_busState';
    if (slots && slots.size > 0) {
      let hasNonCached = false;
      let minAgeSec = Infinity;
      for (const s of slots) {
        if (busState.isCached[s] === 0) {
          hasNonCached = true;
          const age = Math.max(0, Math.floor((now - busState.fixTs[s]) / 1000));
          if (age < minAgeSec) minAgeSec = age;
        }
      }
      if (!hasNonCached) reason = 'cached_only';
      else if (minAgeSec > CONFIG.DELAYED_MAX_AGE_SEC) reason = 'parked_over_delayed_max_age';
      else reason = 'other_filtered';
    }
    missingBreakdown[reason] = (missingBreakdown[reason] || 0) + 1;
    if (crtsSeenButMissingSample.length < 25) {
      crtsSeenButMissingSample.push({
        registration: entry.registration,
        lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
        lastFixTs: new Date(entry.lastFixTs).toISOString(),
        ageSinceFixSec: Math.max(0, Math.floor((now - entry.lastFixTs) / 1000)),
        routeIds: entry.routeIds,
        reason,
      });
    }
  }

  const numericRouteId = /^\d+$/.test(routeIdParam) ? Number(routeIdParam) : 0;
  return {
    timestamp: new Date().toISOString(),
    routeSubscription: routeIdParam ? chaloManager.socketFeed.getRouteSubscriptionState(routeIdParam) : undefined,
    bmtcRouteHealth: numericRouteId ? bmtcManager.feed.getRouteHealth(numericRouteId) : undefined,
    coverage: busState.getCoverageAndFreshnessStats(),
    sourceHealth: busState.arbiter.getHealth(),
    bmtc: bmtcManager.getDiagnostics(),
    crts,
    busState: {
      totalCanonicalRecords: busState.idToSlot.size,
      totalDistinctRegistrations: busState.plateToSlots.size,
      decisionCounts: { ...busState.decisionCounts },
      dedupedByPlate: busState.lastDedupedByPlateCount,
    },
    apiBuses: {
      count: payload.buses.length,
      counts: payload.counts,
      distinctPlatesInApi: apiPlates.size,
    },
    crossCheck: {
      crtsSeenRegistrations24h: seenEntries.length,
      crtsSeenInApiBusesCount,
      crtsSeenButMissingFromApiBusesCount,
      missingBreakdown,
      crtsSeenButMissingSample,
    },
  };
});

app.get('/debug/sources', () => {
  return {
    timestamp: new Date().toISOString(),
    sourceMode: CONFIG.SOURCE_MODE,
    sourceHealth: busState.arbiter.getHealth(),
    coverage: busState.getCoverageAndFreshnessStats(),
    bmtc: bmtcManager.getDiagnostics(),
    chalo: chaloManager.getDiagnostics(),
    viewportRefresh: viewportRefresher.getDiagnostics(),
    ...busState.getSourcesDiagnostics()
  };
});

app.post('/debug/viewport-refresh/kill', () => {
  viewportRefresher.setKilled(true);
  return { ok: true, killed: true };
});

app.post('/debug/viewport-refresh/resume', () => {
  viewportRefresher.setKilled(false);
  return { ok: true, killed: false };
});

app.post('/debug/poller/kill', () => {
  chaloManager.setKilled(true);
  bmtcManager.setKilled(true);
  viewportRefresher.setKilled(true);
  return { ok: true, killed: true };
});

app.post('/debug/poller/resume', () => {
  chaloManager.setKilled(false);
  bmtcManager.setKilled(false);
  viewportRefresher.setKilled(false);
  return { ok: true, killed: false };
});

app.post('/debug/bmtc/kill', () => {
  bmtcManager.setKilled(true);
  return { ok: true, bmtcKilled: true };
});

app.post('/debug/bmtc/resume', () => {
  bmtcManager.setKilled(false);
  return { ok: true, bmtcKilled: false };
});

app.get('/debug/identity', () => {
  const payload = busState.getCompactPayload(null, 0, '', false);
  const sock = chaloManager.socketFeed.getStats();
  return {
    timestamp: new Date().toISOString(),
    ...busState.getIdentityDiagnostics(),
    apiBusesCount: payload.buses.length,
    apiCounts: payload.counts,
    sseClients: sseClients.size,
    socketStats: {
      connected: sock.connected,
      catalogueSize: sock.catalogueSize,
      messagesReceived: sock.messagesReceived,
      vehiclesIngested: sock.vehiclesIngested,
      recentUniqueVehicles: sock.recentUniqueVehicles,
    },
  };
});

app.post('/debug/ledger/start', (req) => {
  const b = (req.body as any) || {};
  const q = (req.query as any) || {};
  const bboxStr = b.bbox || q.bbox || '';
  let bbox: [number, number, number, number] | null = null;
  if (bboxStr) {
    const parts = String(bboxStr).split(',').map(Number);
    if (parts.length === 4 && parts.every(n => Number.isFinite(n))) {
      bbox = [parts[0], parts[1], parts[2], parts[3]];
    }
  }
  const oldestN = Number(b.oldestN || q.oldestN || 20);
  return busState.startLedger(bbox, oldestN);
});

app.post('/debug/ledger/stop', () => {
  busState.stopLedger();
  return { ok: true, rows: busState.ledgerRows.length };
});

app.get('/debug/ledger', () => {
  return {
    active: busState.ledgerConfig.active,
    startedAt: busState.ledgerConfig.startedAt,
    bbox: busState.ledgerConfig.bbox,
    trackedTargetIdsCount: busState.ledgerConfig.targetIds.size,
    targetIds: Array.from(busState.ledgerConfig.targetIds),
    rowsCount: busState.ledgerRows.length,
    sseEventsCount: busState.ledgerSseEvents.length,
    routePollsCount: busState.ledgerRoutePolls.length,
    rows: busState.ledgerRows,
    sseEvents: busState.ledgerSseEvents,
    routePolls: busState.ledgerRoutePolls,
  };
});

app.get('/debug/vehicle/:query', async (req) => {
  const rawQuery = String((req.params as any).query || '').trim().toUpperCase();
  const normQuery = rawQuery.replace(/[\s-]+/g, '');
  const altBadgeSuffix = (normQuery.startsWith('EX') && normQuery.length > 3) ? normQuery.slice(2) : '';
  if (normQuery) busState.traceQueries.add(normQuery);
  if (altBadgeSuffix) busState.traceQueries.add(altBadgeSuffix);

  const now = Date.now();
  const payload = busState.getCompactPayload(null, 0, '', false);
  const apiBusIds = new Set(payload.buses.map((b: any[]) => Number(b[0])));

  const matchingChaloRoutes: any[] = [];
  if (CONFIG.CHALO_ENABLED && !chaloManager.isKilled()) {
    for (const r of chaloManager.catalogue.byRouteId.values()) {
      const normName = r.routeName.toUpperCase().replace(/[\s-]+/g, '');
      if (normName.includes(normQuery) || (altBadgeSuffix && normName.includes(altBadgeSuffix))) {
        matchingChaloRoutes.push({
          routeId: r.routeId,
          routeName: r.routeName,
          firstStop: r.firstStop,
          lastStop: r.lastStop,
        });
        chaloManager.socketFeed.requestOnce(`routes:${r.routeId}`);
      }
    }
  }

  // Trigger live BMTC lookup if plate matches a KA vehicle or route matches BMTC parent routes
  if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled()) {
    if (/^KA\d{2}[A-Z0-9]{2,}$/.test(normQuery)) {
      const bvid = await bmtcManager.lookupVehicleIdByPlate(normQuery);
      if (bvid) {
        await bmtcManager.feed.pollVehicleNow(bvid).catch(() => null);
      }
    }
    const bmtcMatches = routeStore.searchRoutes(rawQuery, 5);
    for (const bm of bmtcMatches) {
      if (bm?.routeParentId) bmtcManager.feed.pollRouteNow(Number(bm.routeParentId)).catch(() => null);
    }
  }

  const canonicalRecords: any[] = [];
  for (const slot of busState.idToSlot.values()) {
    const plate = String(busState.plates[slot] || '').toUpperCase();
    const rNo = String(busState.routeNos[slot] || '').toUpperCase().replace(/[\s-]+/g, '');
    const sid = String(busState.stableIds[slot] || '').toUpperCase();
    const chaloVid = String(busState.chaloVehicleIds[slot] || '').toUpperCase();
    const bmtcVid = String(busState.bmtcVehicleIds[slot] || '');
    const matches =
      plate.includes(normQuery) ||
      sid.includes(normQuery) ||
      chaloVid.includes(normQuery) ||
      (bmtcVid !== '0' && bmtcVid === normQuery) ||
      rNo.includes(normQuery) ||
      (altBadgeSuffix && rNo.includes(altBadgeSuffix));
    if (!matches) continue;

    canonicalRecords.push(busState.getVehicleHealthRecord(slot, now, apiBusIds));
  }

  const matchingEvents = busState.traceEvents.filter((e) => {
    const ep = e.plate.toUpperCase();
    const er = e.routeName.toUpperCase().replace(/[\s-]+/g, '');
    const sid = (e.stableId || '').toUpperCase();
    return ep.includes(normQuery) || sid.includes(normQuery) || er.includes(normQuery) || (altBadgeSuffix && er.includes(altBadgeSuffix));
  });

  return {
    timestamp: new Date().toISOString(),
    query: rawQuery,
    counters: {
      received: busState.traceStats.received,
      merged: busState.traceStats.merged,
      rejected: busState.traceStats.rejected,
      distinctVehicleIds: busState.traceStats.distinctVehicleIds.size,
      distinctStreamIds: busState.traceStats.distinctStreamIds.size,
      distinctRouteIds: busState.traceStats.distinctRouteIds.size,
      distinctCanonicalRecords: canonicalRecords.length,
    },
    matchingChaloRoutes,
    canonicalRecords,
    recentTraceEvents: matchingEvents.slice(-50),
  };
});

app.get('/debug/find', async (req) => {
  const q = req.query as any;
  const rawRoutes = Array.isArray(q.route) ? q.route : (q.route ? [q.route] : []);
  const routes = rawRoutes.map((r: any) => String(r).trim()).filter(Boolean);
  const now = Date.now();
  const hideAgeThresh = CONFIG.LIVE_MAX_AGE_SEC + 60;
  const results: any[] = [];

  for (const routeNo of routes) {
    const upper = routeNo.toUpperCase();
    const byNo = routeStore.routesByNo?.get(upper);
    const parentIds: number[] = byNo ? Array.from(byNo).map(Number).filter(Boolean) : [];
    if (parentIds.length === 0 && routeStore.routes) {
      for (const [id, r] of routeStore.routes.entries()) {
        if (String(r.routeNo || '').trim().toUpperCase() === upper) {
          parentIds.push(Number(id));
        }
      }
    }

    const parentIdSet = new Set(parentIds);
    const inBusState: any[] = [];
    for (const slot of busState.idToSlot.values()) {
      const rNo = String(busState.routeNos[slot] || '').trim().toUpperCase();
      const pid = busState.routeParentId[slot];
      if (rNo === upper || parentIdSet.has(pid)) {
        const ageSec = Math.max(0, Math.floor((now - busState.fixTs[slot]) / 1000));
        const st = busState.state[slot];
        const stateStr = st === STATE_PARKED ? 'parked' : (st === STATE_DELAYED ? 'delayed' : (st === STATE_STOPPED ? 'stopped' : 'moving'));
        inBusState.push({
          id: busState.ids[slot],
          plate: busState.plates[slot],
          routeNo: busState.routeNos[slot],
          routeParentId: pid,
          lat: Number(busState.lat[slot].toFixed(6)),
          lng: Number(busState.lng[slot].toFixed(6)),
          ageSec,
          state: stateStr,
          isCached: busState.isCached[slot] === 1,
          staleFlag: busState.staleFlag[slot],
          isDetour: busState.isDetour[slot] === 1,
          direction: busState.direction[slot] === 1 ? 'DOWN' : 'UP',
          hiddenByFrontendAge: ageSec > hideAgeThresh
        });
      }
    }

    const chaloRoutes = chaloManager.catalogue.findRoutesByName(routeNo);
    for (const cr of chaloRoutes) {
      chaloManager.socketFeed.requestOnce(`routes:${cr.routeId}`);
    }

    results.push({
      routeNo,
      parentIds,
      chaloRouteIds: chaloRoutes.map(r => r.routeId),
      inBusState,
    });
  }

  return {
    timestamp: new Date().toISOString(),
    liveWindowSec: CONFIG.LIVE_MAX_AGE_SEC,
    hideAfterSec: hideAgeThresh,
    results
  };
});

// Boot sequence
async function boot() {
  geometryStore.load();
  await routeStore.init();
  busState.loadSnapshot();
  refreshPreSerializedSnapshot();
  setInterval(() => {
    routeStore.buildRouteCatalog().catch(() => {});
  }, 86400000);

  console.log(`[Feed] Starting multi-source tracking (mode=${CONFIG.SOURCE_MODE}, bmtc=${CONFIG.BMTC_ENABLED}, chalo=${CONFIG.CHALO_ENABLED})`);

  const starts: Promise<void>[] = [];
  if (CONFIG.BMTC_ENABLED) {
    starts.push(
      bmtcManager.start().catch((err) => {
        console.warn('[Feed] BMTC start error (Chalo stays active):', err?.message || err);
      })
    );
  }
  if (CONFIG.CHALO_ENABLED) {
    starts.push(
      chaloManager.start().catch((err) => {
        console.warn('[Feed] Chalo start error (BMTC stays active):', err?.message || err);
      })
    );
  }
  await Promise.allSettled(starts);
  viewportRefresher.start();

  // Dedicated 5s priority pinger for pinned routes (O EXP V-213VJ, O EXP-213V, 213-V) + active selectedRoute
  // Uses Chalo Socket `once` (zero-403) + BMTC route/vehicle polling (when BMTC circuit CLOSED).
  // Avoids hammering Chalo Vasudha REST API on every 5s tick to prevent Cloudflare/WAF 403 blocks.
  let priorityPingRunning = false;
  let lastPriorityVasudhaAt = 0;
  let priorityVasudhaBackoffUntil = 0;
  let priorityVehicleCursor = 0;
  const runPriorityRoutePing = async () => {
    if (priorityPingRunning) return;
    priorityPingRunning = true;
    try {
      const now = Date.now();
      for (const [k, exp] of activeSelectedRoutes.entries()) {
        if (exp < now) activeSelectedRoutes.delete(k);
      }
      const routeNames = new Set<string>(PRIORITY_PINNED_ROUTES);
      for (const k of activeSelectedRoutes.keys()) routeNames.add(k);
      for (const c of sseClients.values()) {
        if (c.selectedRoute) routeNames.add(c.selectedRoute.trim().toUpperCase());
      }

      const targetPids = new Set<number>(PRIORITY_PINNED_PIDS);
      for (const rName of routeNames) {
        const sibs = routeStore.routesByNo?.get(rName.toUpperCase());
        if (sibs) {
          for (const pid of sibs) {
            if (Number(pid) > 0) targetPids.add(Number(pid));
          }
        }
      }

      // 1. Chalo Socket `once` + BMTC route poll in parallel
      const tasks: Promise<unknown>[] = [];
      if (CONFIG.CHALO_ENABLED && !chaloManager.isKilled()) {
        for (const rName of routeNames) {
          const chaloRoutes = chaloManager.catalogue.findRoutesByName(rName);
          for (const cr of chaloRoutes) {
            chaloManager.socketFeed.requestOnce(`routes:${cr.routeId}`);
          }
        }
      }
      if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled() && bmtcManager.client.circuitState === 'CLOSED') {
        for (const pid of targetPids) {
          tasks.push(bmtcManager.feed.pollRouteNow(pid).catch(() => null));
        }
      }

      // 2. Per-vehicle ping: BMTC VehicleTripDetails_v2 (when circuit CLOSED) + at most 1 Chalo Vasudha check / 15s
      const targetVehicles: Array<{ plate: string; bvid: number; pid: number; routeNo: string; ageSec: number }> = [];
      for (const slot of busState.idToSlot.values()) {
        if (busState.isCached[slot] === 1) continue;
        const pid = busState.routeParentId[slot];
        const rNo = String(busState.routeNos[slot] || '').toUpperCase();
        if (!targetPids.has(pid) && !routeNames.has(rNo)) continue;
        const plate = String(busState.plates[slot] || '').trim().toUpperCase().replace(/[\s-]+/g, '');
        const bvid = busState.bmtcVehicleIds[slot] || (plate ? (busState.plateToBmtcVehicleId.get(plate) || 0) : 0);
        const ageSec = (now - busState.fixTs[slot]) / 1000;
        targetVehicles.push({ plate, bvid, pid, routeNo: rNo || '213-V', ageSec });
      }

      if (CONFIG.BMTC_ENABLED && !bmtcManager.isKilled() && bmtcManager.client.circuitState === 'CLOSED') {
        for (const v of targetVehicles.slice(0, 16)) {
          if (v.bvid > 0) {
            tasks.push(bmtcManager.feed.pollVehicleNow(v.bvid).catch(() => null));
          }
        }
      }

      // Gentle Vasudha fallback: at most 1 stale (>15s) vehicle every 15s, and back off 120s on any 403/429
      if (
        CONFIG.CHALO_ENABLED &&
        CONFIG.CHALO_VASUDHA_ENABLED &&
        !chaloManager.isKilled() &&
        now >= priorityVasudhaBackoffUntil &&
        (now - lastPriorityVasudhaAt) >= 15_000
      ) {
        const staleWithPlate = targetVehicles.filter(v => v.plate.length >= 6 && v.ageSec >= 15 && v.ageSec <= 1800);
        if (staleWithPlate.length > 0) {
          const v = staleWithPlate[priorityVehicleCursor % staleWithPlate.length];
          priorityVehicleCursor++;
          lastPriorityVasudhaAt = now;
          const errBefore = chaloManager.discovery.lastError;
          tasks.push(
            chaloManager.discovery.lookupVehicleGps(v.plate, v.pid, v.routeNo, 10_000)
              .then((rec) => {
                const errAfter = chaloManager.discovery.lastError;
                if (errAfter && errAfter !== errBefore && (errAfter.includes('403') || errAfter.includes('429'))) {
                  priorityVasudhaBackoffUntil = Date.now() + 120_000;
                } else if (rec) {
                  chaloManager.ingestExternalRecord(rec, v.routeNo);
                }
              })
              .catch(() => null)
          );
        }
      }

      await Promise.allSettled(tasks);
    } finally {
      priorityPingRunning = false;
    }
  };
  runPriorityRoutePing().catch(() => {});
  const priorityPingTimer = setInterval(() => {
    runPriorityRoutePing().catch(() => {});
  }, 5000);

  setInterval(() => busState.refreshStatesAndCleanup(), 10000);
  setInterval(() => busState.saveSnapshot(), 60000);

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      clearInterval(priorityPingTimer);
      viewportRefresher.stop();
      bmtcManager.stop();
      chaloManager.stop();
      busState.saveSnapshot();
      await app.close();
      process.exit(0);
    });
  }

  await app.listen({ port: CONFIG.PORT, host: '0.0.0.0' });
  console.log(`[Fastify] bussin backend listening on http://0.0.0.0:${CONFIG.PORT} (max-old-space-size=300)`);
}

boot();
