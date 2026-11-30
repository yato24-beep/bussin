import Fastify from 'fastify';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import zlib from 'zlib';
import { monitorEventLoopDelay } from 'perf_hooks';
import { CONFIG } from './config.js';
import { geometryStore } from './geometryStore.js';
import { busState, STATE_DELAYED, STATE_MOVING, STATE_PARKED, STATE_STOPPED } from './busState.js';
import { BmtcAdapter } from './sources/bmtcAdapter.js';
import { ChaloAdapter } from './sources/chaloAdapter.js';
import { MinHeapScheduler } from './scheduler.js';
import { getBusUpcomingStops, getStopArrivals } from './etaEngine.js';
import { routeStore } from '../routeStore.js';
import { journeyPlanner } from '../journeyPlanner.js';
import { findDirectBuses } from '../directBusFinder.js';
import { calculateFare, haversineDistance } from '../fareCalculator.js';
import { parseBmtcTimestamp } from '../timeUtils.js';
import { gtfsLookup } from '../gtfsLookup.js';
import { mapProxyService } from '../mapProxy.js';

const elMonitor = monitorEventLoopDelay({ resolution: 10 });
elMonitor.enable();

const bmtcAdapter = new BmtcAdapter();
const chaloAdapter = new ChaloAdapter();
const scheduler = new MinHeapScheduler(bmtcAdapter, chaloAdapter);

const app = Fastify({ logger: false });
await app.register(cors, { origin: true });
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

function parseBbox(bboxStr?: string): [number, number, number, number] | null {
  if (!bboxStr) return null;
  const parts = String(bboxStr).split(',').map(Number);
  if (parts.length === 4 && parts.every(n => Number.isFinite(n))) {
    scheduler.recordViewerBbox(parts[0], parts[1], parts[2], parts[3]);
    return [parts[0], parts[1], parts[2], parts[3]];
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
  const w = scheduler.warmup();
  payload.warmup = w;
  if (w.warming && payload.status !== 'cached' && payload.status !== 'upstream_offline') {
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
  const bbox = parseBbox(q.bbox);
  const selectedRoute = q.selectedRoute ? String(q.selectedRoute) : '';

  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*'
  });

  const client: SseClient = {
    id: nextClientId++,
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
  });
});

// 2. Polling fallback GET /api/buses?bbox=&since=&selectedRoute=
app.get('/api/buses', (req, reply) => {
  const q = req.query as any;
  const bbox = parseBbox(q.bbox);
  const sinceTs = q.since ? parseInt(String(q.since), 10) : 0;
  const selectedRoute = q.selectedRoute ? String(q.selectedRoute) : '';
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
  let tripStops: any[] = [];
  try {
    tripStops = await bmtcAdapter.getVehicleTrip(id);
  } catch {}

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
  try {
    const upRid = Number(route?.upRouteId || id);
    if (upRid) {
      const pts = await bmtcAdapter.getRoutePoints(upRid);
      if (Array.isArray(pts) && pts.length >= 2) {
        upPts = pts
          .map((p: any) => [Number(p.latitude || p.lat), Number(p.longitude || p.lng)] as [number, number])
          .filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[0] !== 0);
      }
    }
  } catch {}
  if (upPts.length < 2 && rs?.up?.length) upPts = buildFromStops(rs.up);
  if (upPts.length >= 2) geometryStore.setOnDemandCorridor(id, 'UP', upPts, rs?.up || []);

  if (rs?.down?.length) {
    downPts = buildFromStops(rs.down);
    if (downPts.length >= 2) geometryStore.setOnDemandCorridor(id, 'DOWN', downPts, rs.down);
  }
  return geometryStore.getClientGeom(id);
}

app.post('/api/viewport', (req) => {
  const q = (req.query as any)?.bbox;
  const b = (req.body as any)?.bbox;
  const parsed = parseBbox(String(q || b || ''));
  return { ok: Boolean(parsed) };
});

app.get('/api/viewport', (req) => {
  const q = (req.query as any)?.bbox;
  const parsed = parseBbox(String(q || ''));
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
  await scheduler.pollRouteNow(id).catch(() => {});
  const g = await ensureRouteGeometry(id);
  const route = routeStore.getRoute(id);
  const rs = routeStore.routeStops.get(id);
  const upStops = (rs?.up?.length) ? rs.up : ensureRouteStops(id, route?.routeNo || '', 'UP', g.up || []);
  const downStops = (rs?.down?.length) ? rs.down : ensureRouteStops(id, route?.routeNo || '', 'DOWN', g.down || []);
  const gtfsMeta = gtfsLookup.getRouteOriginDest(route?.routeNo || '');
  return {
    routeId: id,
    routeNo: route?.routeNo || `Route ${id}`,
    origin: upStops?.[0]?.name || gtfsMeta?.origin || '',
    destination: upStops?.[upStops.length - 1]?.name || gtfsMeta?.destination || '',
    points: g.up || [],
    downPoints: g.down || [],
    upStops,
    downStops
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
      const d = haversineDistance(lat, lng, s.lat, s.lng) * 1000;
      if (d <= 1200) nearby.push({ ...s, distM: Math.round(d) });
    }
    nearby.sort((a, b) => a.distM - b.distM);
    return { stops: nearby.slice(0, 15) };
  }
  const stops = routeStore.searchStops(q, 25);
  return { query: q, total: stops.length, stops };
});

app.get('/api/fare', async (req) => {
  const q = req.query as any;
  const fromId = Number(q.from);
  const toId = Number(q.to);
  const fromStop = routeStore.stops.get(fromId);
  const toStop = routeStore.stops.get(toId);
  const distKm = fromStop && toStop ? haversineDistance(fromStop.lat, fromStop.lng, toStop.lat, toStop.lng) : 5;
  const est = await calculateFare({ busType: q.isAc ? 'AC' : 'Ordinary', distanceKm: distKm, fromStationId: fromId, toStationId: toId, routeNo: q.routeNo || '' });
  return { estimatedFareInr: est, distanceKm: Number(distKm.toFixed(2)) };
});

app.get('/api/directions', async (req, reply) => {
  const q = req.query as any;
  const fromId = Number(q.from);
  const toId = Number(q.to);
  if (!fromId || !toId) return reply.code(400).send({ error: 'Missing from or to stop id' });
  const direct = findDirectBuses(fromId, toId);
  const plan = await journeyPlanner.plan(fromId, toId);
  return { fromId, toId, directRoutes: direct, options: plan?.options || [] };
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
      else if (busState.sourceId[slot] === 2) staleOver5mBreakdown.liveChalo++;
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
    latencyMs: { p50: scheduler.getLatencyP50(), p95: scheduler.getLatencyP95() },
    liveRoutePollIntervalSec: scheduler.getLivePollIntervalStats(),
    fixAgeHistogram,
    staleOver5mBreakdown,
    sseClients: sseClients.size,
    sseBytesPerClientPerMin,
    countsByState,
    liveBreakdown,
    flagCrossTab,
    activeConcurrency: scheduler.activeConcurrency,
    requestsPerSec: scheduler.getReqPerSec(),
    currentRate: scheduler.getEffectiveCap(),
    emptyShare1m: scheduler.getEmptyShare1m(),
    circuitState: scheduler.circuitState,
    newFixesPerSec: Number((busState.newFixTimestamps.length / 60).toFixed(2)),
    pollCount: scheduler.totalPolls,
    errorCount: scheduler.errorCount,
    sourceHealth: busState.arbiter.getHealth(),
    chaloConfigured: chaloAdapter.isConfigured(),
    chaloWarning: chaloAdapter.isConfigured() ? null : 'CHALO_ACCESS_TOKEN or CHALO_USER_ID missing — running on BMTC-only polling (<=8 req/s cap).'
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
    const src = busState.sourceId[slot] === 2 ? 'chalo' : 'bmtc';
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

  const routes = Array.from(routeMap.values()).map(r => ({
    ...r,
    ...scheduler.getRouteSchedulerInfo(r.routeId)
  })).sort((a, b) => b.busCount - a.busCount);

  const neverReturnedSample: { routeId: number; routeNo: string }[] = [];
  let neverReturnedCount = 0;
  for (const [rid, r] of routeStore.routes.entries()) {
    const info = scheduler.getRouteSchedulerInfo(Number(rid));
    if (info.neverReturnedBus) {
      neverReturnedCount++;
      if (neverReturnedSample.length < 25) {
        neverReturnedSample.push({ routeId: Number(rid), routeNo: r.routeNo });
      }
    }
  }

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
    routesNeverReturnedBus: { count: neverReturnedCount, sample: neverReturnedSample },
    perClassStaleOver5m
  };
});

app.get('/debug/coverage', () => {
  const now = Date.now();
  let seenLast5m = 0;
  let seenLast30m = 0;
  let parkedGt30m = 0;
  let cachedSnapshotOnly = 0;
  let bmtcOnly = 0;
  let chaloOnly = 0;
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
      if (busState.sourceId[slot] === 2) chaloOnly++;
      else bmtcOnly++;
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

  let delayedTotal = 0;
  let delayedOnUnpolled5m = 0;
  for (const slot of busState.idToSlot.values()) {
    if (busState.isCached[slot] === 1) continue;
    const ageSec = Math.max(0, Math.floor((now - busState.fixTs[slot]) / 1000));
    if (ageSec > 300 && ageSec <= 1800) {
      delayedTotal++;
      const rid = busState.routeParentId[slot];
      const lp = scheduler.getRouteLastPolledMs(rid);
      if (!lp || (now - lp) > 300000) delayedOnUnpolled5m++;
    }
  }

  return {
    timestamp: new Date().toISOString(),
    fleetRegistryEstimate: 6976,
    seenLast5m,
    seenLast30m,
    parkedGt30m,
    cachedSnapshotOnly,
    routes: scheduler.getCoverageStats(),
    delayedPollingGap: {
      delayedTotal,
      delayedOnRouteUnpolled5m: delayedOnUnpolled5m,
      sharePct: delayedTotal > 0 ? Number(((delayedOnUnpolled5m / delayedTotal) * 100).toFixed(2)) : 0
    },
    ghostAudit: {
      ...busState.ghostStats,
      falseRetirementRatePct: busState.ghostStats.totalRetirements > 0
        ? Number(((busState.ghostStats.falseRetirements / busState.ghostStats.totalRetirements) * 100).toFixed(2))
        : 0,
      recentLog: busState.retirementLog.slice(-30)
    },
    perSource: {
      bmtcOnly,
      chaloOnly,
      overlap: 0
    },
    dropReasons: {
      ...busState.decisionCounts,
      dedupedByPlate: busState.lastDedupedByPlateCount,
      staleOver30m: parkedGt30m
    },
    classificationCounts: classCounts,
    chaloConfigured: chaloAdapter.isConfigured()
  };
});

app.post('/debug/poller/rate', (req) => {
  const body = (req.body as any) || {};
  const rps = Number(body.rps || (req.query as any)?.rps || 15);
  bmtcAdapter.setTargetRate(rps);
  scheduler.recomputeAdmissionControl();
  return { ok: true, targetMaxRps: bmtcAdapter.targetMaxCap, admissionControl: scheduler.admitted };
});

app.post('/debug/poller/kill', () => {
  bmtcAdapter.setKilled(true);
  return { ok: true, killed: true };
});

app.post('/debug/poller/resume', () => {
  bmtcAdapter.setKilled(false);
  return { ok: true, killed: false };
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

    const upstream: any[] = [];
    for (const pid of parentIds) {
      try {
        const res = await bmtcAdapter.fetchRoute(pid, 0);
        const rawList = [
          ...(Array.isArray(res.raw?.up?.mapData) ? res.raw.up.mapData.map((v: any) => ({ ...v, _dir: 'UP' })) : []),
          ...(Array.isArray(res.raw?.down?.mapData) ? res.raw.down.mapData.map((v: any) => ({ ...v, _dir: 'DOWN' })) : [])
        ];
        const vehicles = rawList.map((v: any) => {
          const rawTs = v.lastrefreshon || v.gpstime || v.packet_time || '';
          const parsed = rawTs ? parseBmtcTimestamp(rawTs) : NaN;
          const ageSec = !isNaN(parsed) && parsed > 0 ? Math.max(0, Math.floor((Date.now() - parsed) / 1000)) : null;
          return {
            id: Number(v.vehicleid || 0),
            plate: String(v.vehiclenumber || '').trim().toUpperCase(),
            direction: v._dir,
            lat: parseFloat(v.centerlat ?? v.currlatitude ?? v.latitude),
            lng: parseFloat(v.centerlong ?? v.currlongitude ?? v.longitude),
            lastrefreshon: String(rawTs),
            ageSec,
            staleFlag: v.lastreceiveddatetimeflag !== undefined ? Number(v.lastreceiveddatetimeflag) : null
          };
        });
        upstream.push({ parentId: pid, count: vehicles.length, vehicles });
      } catch (err: any) {
        upstream.push({ parentId: pid, error: err?.message || 'fetch failed', vehicles: [] });
      }
    }

    results.push({ routeNo, parentIds, inBusState, upstream });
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
  busState.onRouteDiscovered = (routeId, routeNo) => scheduler.ensureRouteInLiveTier(routeId, routeNo);
  setInterval(() => {
    routeStore.buildRouteCatalog().catch(() => {});
  }, 86400000);
  if (!chaloAdapter.isConfigured()) {
    console.warn('[Feed] WARNING: CHALO_ACCESS_TOKEN or CHALO_USER_ID missing in backend/.env — coverage is limited to BMTC per-route polling (<=8 req/s cap).');
  } else {
    console.log('[Feed] Chalo primary feed configured.');
  }
  scheduler.start();

  setInterval(() => busState.refreshStatesAndCleanup(), 10000);
  setInterval(() => busState.saveSnapshot(), 60000);
  setInterval(() => {
    const rssMB = process.memoryUsage().rss / 1048576;
    scheduler.shedViewerTier = rssMB > CONFIG.MAX_RSS_MB;
    if (rssMB > CONFIG.MAX_RSS_MB) {
      console.warn(`[Memory] RSS=${rssMB.toFixed(1)}MB > ${CONFIG.MAX_RSS_MB}MB: shedding viewer-tier polling & capping SSE`);
    }
  }, 15000);

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      scheduler.stop();
      busState.saveSnapshot();
      await bmtcAdapter.close();
      await app.close();
      process.exit(0);
    });
  }

  await app.listen({ port: CONFIG.PORT, host: '0.0.0.0' });
  console.log(`[Fastify] bussin backend listening on http://0.0.0.0:${CONFIG.PORT} (max-old-space-size=300)`);
}

boot();
