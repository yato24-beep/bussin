import express from 'express';
import cors from 'cors';
import compression from 'compression';
import crypto from 'crypto';
import { CONFIG } from './config.js';
import { bmtc } from './bmtcClient.js';
import { routeStore } from './routeStore.js';
import { busRadar } from './busRadar.js';
import { roadMatcher } from './roadMatcher.js';
import { priorityLane } from './priorityLane.js';
import { rateLimiter, mapRateLimiter } from './rateLimiter.js';
import { createMapProxyRouter, mapProxyService } from './mapProxy.js';
import { routePathService } from './routePathService.js';
import { findDirectBuses } from './directBusFinder.js';
import { journeyPlanner } from './journeyPlanner.js';
import { calculateFare, haversineDistance } from './fareCalculator.js';
import { gtfsLookup } from './gtfsLookup.js';

const busTripCache = new Map(); // vehicleId -> { data, ts }
const busTripInFlight = new Map(); // vehicleId -> Promise

const app = express();

// Middleware: Compression (gzip)
app.use(compression({
  threshold: 1024,
  level: 6
}));

// Parse allowed origins from environment variable (comma-separated support)
const rawOrigins = (CONFIG.FRONTEND_ORIGIN || '*').split(',').map(s => s.trim()).filter(Boolean);

function isLocalOrPrivateIP(origin) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const host = url.hostname;
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)
    );
  } catch {
    return false;
  }
}

// Middleware: CORS
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || rawOrigins.includes('*') || rawOrigins.includes(origin) || isLocalOrPrivateIP(origin)) {
      return callback(null, true);
    }
    callback(new Error(`Origin ${origin} not allowed by CORS`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'If-None-Match']
}));

// Map Proxy: Secure server-side vector basemap proxy (1200 req/min)
app.use('/api/map', mapRateLimiter, createMapProxyRouter(express));

// Middleware: General rate limiting per IP for remaining endpoints
app.use('/api', rateLimiter);

// 1. GET /api/buses
// Returns compact array-of-arrays representation, pre-serialised & pre-gzipped
app.get('/api/buses', (req, res) => {
  const bbox = req.query.bbox || null;
  const since = req.query.since || null;
  const selectedRoute = req.query.selectedRoute || null;
  const { jsonBuf, gzipBuf } = busRadar.getCompactBusesSerialized(since, bbox, selectedRoute);

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (acceptEnc.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    return res.send(gzipBuf);
  }
  res.send(jsonBuf);
});

// 2. GET /api/routes?q=
app.get('/api/routes', (req, res) => {
  const q = req.query.q || '';
  const limit = Math.min(50, parseInt(req.query.limit || '25', 10));
  const results = routeStore.searchRoutes(q, limit);
  res.json({ query: q, total: results.length, routes: results });
});

// 3. GET /api/route/:id
// Returns path polyline points, stops, and live buses on this route
app.get('/api/route/:id', async (req, res) => {
  const routeId = req.params.id;
  try {
    const routeInfo = routeStore.getRoute(routeId);
    const data = await priorityLane.getRouteDetails(routeId, (id, details) => {
      busRadar.extractBusesFromRouteDetails(id, details);
    });

    const upStops = data.details?.up?.data || [];
    const downStops = data.details?.down?.data || [];
    const liveBuses = busRadar.getBusesForRoute(routeId);

    const points = (data.points || []).map(p => [
      parseFloat(p.latitude || p.lat),
      parseFloat(p.longitude || p.lon || p.lng)
    ]).filter(([lat, lng]) => !isNaN(lat) && !isNaN(lng));

    const simplifyStop = (s) => ({
      id: s.stationid || s.stationId,
      name: s.stationname || s.stationName,
      lat: parseFloat(s.centerlat || s.centerLat || s.latitude),
      lng: parseFloat(s.centerlong || s.centerLong || s.longitude),
      sequence: s.distance_on_station || 0,
      eta: s.eta || ''
    });

    const routeNo = routeInfo ? routeInfo.routeNo : (upStops[0]?.routeno || `Route ${routeId}`);
    const gtfsMeta = gtfsLookup.getRouteOriginDest(routeNo);
    const origin = upStops[0]?.from || upStops[0]?.stationname || gtfsMeta?.origin || '';
    const destination = upStops[0]?.to || upStops[upStops.length - 1]?.stationname || gtfsMeta?.destination || '';

    // Extract scheduled departures from SearchByRouteDetails_v4, fallback to GTFS
    const depSet = new Set();
    for (const s of [...upStops, ...downStops]) {
      for (const v of (s.vehicleDetails || [])) {
        if (v.sch_tripstarttime) depSet.add(String(v.sch_tripstarttime).slice(0, 5));
      }
    }
    let departures = Array.from(depSet).sort();
    let departuresSource = 'upstream';
    if (departures.length === 0) {
      departures = gtfsLookup.getScheduledDepartures(routeNo);
      departuresSource = departures.length > 0 ? 'scheduled (open data, may be outdated)' : 'none';
    }

    const downFallback = downStops.map(s => [
      parseFloat(s.centerlat || s.centerLat || s.latitude),
      parseFloat(s.centerlong || s.centerLong || s.longitude)
    ]).filter(([lat, lng]) => !isNaN(lat) && !isNaN(lng));
    const geom = await routePathService.getPath(routeId, points, downFallback);
    const upPoints = geom?.upPath?.coords?.length >= 2 ? geom.upPath.coords : points;
    const downPoints = geom?.downPath?.coords?.length >= 2 ? geom.downPath.coords : [...upPoints].reverse();

    res.json({
      routeId: Number(routeId),
      routeNo,
      routeName: routeInfo ? routeInfo.routeName : (gtfsMeta?.longName || ''),
      origin,
      destination,
      points: upPoints,
      downPoints,
      upStops: upStops.map(simplifyStop),
      downStops: downStops.map(simplifyStop),
      liveBuses,
      departures,
      departuresSource,
      isStale: !!data.isStale,
      updatedAt: data.updatedAt
    });
  } catch (err) {
    res.status(502).json({
      error: 'Upstream route details unavailable',
      message: err.message,
      routeId: Number(routeId)
    });
  }
});

// 3b. GET /api/route-geom/:id
// Returns compact high-precision polyline geometry with cumulative distance tables
app.get('/api/route-geom/:id', async (req, res) => {
  const routeId = Number(req.params.id);
  const geom = await routePathService.getPath(routeId);
  if (!geom) {
    return res.status(404).json({ error: 'Route geometry not found', routeId });
  }

  const hash = crypto.createHash('md5').update(`${routeId}-${geom.upPath.coords.length}-${geom.downPath.coords.length}`).digest('hex').slice(0, 16);
  const etag = `W/"geom-${routeId}-${hash}"`;

  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  res.json({
    routeId,
    up: {
      totalDist: Math.round(geom.upPath.totalDist),
      points: geom.upPath.coords,
      cumDist: geom.upPath.cumDist
    },
    down: {
      totalDist: Math.round(geom.downPath.totalDist),
      points: geom.downPath.coords,
      cumDist: geom.downPath.cumDist
    }
  });
});

// 4. GET /api/stops?q=
app.get('/api/stops', async (req, res) => {
  const q = req.query.q || '';
  if (!q.trim()) {
    return res.json({ query: '', stops: [] });
  }

  let stops = routeStore.searchStops(q, 20);

  if (stops.length < 5) {
    try {
      const upstream = await bmtc.findNearbyBusStop(q);
      if (Array.isArray(upstream)) {
        for (const s of upstream) {
          const id = Number(s.routeid || s.stationid);
          const name = s.routename || s.stationname;
          const lat = parseFloat(s.center_lat || s.centerlat);
          const lng = parseFloat(s.center_lon || s.centerlong);
          if (id && name && !isNaN(lat) && !isNaN(lng)) {
            if (!stops.some(existing => existing.id === id)) {
              stops.push({ id, name, lat, lng, routeCount: 0 });
            }
          }
        }
      }
    } catch {}
  }

  res.json({ query: q, total: stops.length, stops: stops.slice(0, 25) });
});

// 5. GET /api/bus/:id (15s cache + max 1 vehicle per 15s rate gate)
let lastVehicleTripReqAt = 0;
app.get('/api/bus/:id', async (req, res) => {
  const busId = Number(req.params.id);
  const live = busRadar.getBusById(busId);
  const now = Date.now();

  let tripDetails = null;
  const cached = busTripCache.get(busId);
  if (cached && now - cached.ts < 15000) {
    tripDetails = cached.data;
  } else if (busTripInFlight.has(busId)) {
    tripDetails = await busTripInFlight.get(busId);
  } else if (now - lastVehicleTripReqAt >= 15000) {
    lastVehicleTripReqAt = now;
    const p = bmtc.getVehicleTrip(busId)
      .then(data => {
        busTripCache.set(busId, { data, ts: Date.now() });
        return data;
      })
      .catch(() => cached?.data || null)
      .finally(() => busTripInFlight.delete(busId));
    busTripInFlight.set(busId, p);
    tripDetails = await p;
  } else {
    tripDetails = cached?.data || null;
  }

  if (!live && (!tripDetails || tripDetails.length === 0)) {
    return res.status(404).json({ error: 'Bus not found or currently inactive', id: busId });
  }

  const routeNo = live?.route || tripDetails?.[0]?.routeno || '';
  const gtfsMeta = gtfsLookup.getRouteOriginDest(routeNo);
  const routeBuses = live?.routeParentId ? busRadar.getBusesForRoute(live.routeParentId) : [];

  res.json({
    id: busId,
    live: live || null,
    origin: tripDetails?.[0]?.sourcestation || gtfsMeta?.origin || '',
    destination: tripDetails?.[0]?.destinationstation || gtfsMeta?.destination || '',
    trip: tripDetails && tripDetails.length > 0 ? tripDetails[0] : null,
    history: tripDetails || [],
    routeBusesCount: routeBuses.length,
    routeBuses: routeBuses.map(b => ({ id: b.id, plate: b.plate, lat: b.lat, lng: b.lng, s: b.s, speed: b.speed, nextStop: b.nextStop, direction: b.direction }))
  });
});

// 6. GET /api/fare
// Official BMTC API fare with fallback to unverified stage table
app.get('/api/fare', async (req, res) => {
  const { from, to, routeId, routeNo, busType } = req.query;
  const fromId = Number(from);
  const toId = Number(to);

  let distanceKm = 8;
  const sFrom = routeStore.stops.get(fromId);
  const sTo = routeStore.stops.get(toId);
  if (sFrom && sTo) {
    distanceKm = haversineDistance(sFrom.lat, sFrom.lng, sTo.lat, sTo.lng);
  }

  const result = await calculateFare({
    fromStationId: fromId,
    toStationId: toId,
    routeNo: routeNo || '',
    busType: busType || 'Standard',
    distanceKm
  });

  res.json({
    fare: result.fare,
    isOfficial: result.isOfficial,
    isEstimated: result.isEstimated,
    label: result.label,
    tooltip: result.tooltip || 'Official Tariff',
    serviceType: result.serviceType,
    distanceKm: parseFloat(distanceKm.toFixed(1)),
    source: result.source
  });
});

// 7. GET /api/timetable
// Parsed from schedule data with transparent "Scheduled (estimated)" indication
app.get('/api/timetable', async (req, res) => {
  const routeId = req.query.routeId;
  if (!routeId) {
    return res.status(400).json({ error: 'routeId required' });
  }

  try {
    const data = await priorityLane.getRouteDetails(routeId);
    const upStops = data.details?.up?.data || [];
    const downStops = data.details?.down?.data || [];
    const schedules = [];

    const extractSchedules = (stops, dir) => {
      for (const stop of stops) {
        if (Array.isArray(stop.vehicleDetails)) {
          for (const v of stop.vehicleDetails) {
            if (v.sch_tripstarttime) {
              schedules.push({
                direction: dir,
                vehicleNo: v.vehiclenumber,
                startTime: v.sch_tripstarttime,
                endTime: v.sch_tripendtime,
                station: stop.stationname,
                isEstimated: true,
                label: 'Scheduled (estimated)'
              });
            }
          }
        }
      }
    };

    extractSchedules(upStops, 'UP');
    extractSchedules(downStops, 'DOWN');

    res.json({
      routeId: Number(routeId),
      schedulesCount: schedules.length,
      isEstimated: true,
      label: 'Scheduled (estimated)',
      schedules: schedules.slice(0, 30)
    });
  } catch (err) {
    res.json({
      routeId: Number(routeId),
      schedulesCount: 0,
      isEstimated: true,
      label: 'Scheduled (estimated)',
      schedules: []
    });
  }
});

// 8. GET /api/directions (RAPTOR up to 2 transfers + direct fallback)
app.get('/api/directions', async (req, res) => {
  const { from, to, time } = req.query;
  if (!from || !to) {
    return res.status(400).json({ error: 'from and to stop IDs are required' });
  }

  try {
    const plan = await journeyPlanner.plan(from, to, time || null);
    let directRoutes = [];
    if (!plan.error && (!plan.options || plan.options.length === 0)) {
      directRoutes = await findDirectBuses(from, to);
    }
    res.json({
      fromStopId: Number(from),
      toStopId: Number(to),
      depTime: plan.depTime || null,
      error: plan.error || null,
      options: plan.options || [],
      count: directRoutes.length,
      routes: directRoutes
    });
  } catch (err) {
    res.status(500).json({ error: 'Error computing bus directions', message: err.message });
  }
});

// 9. GET /api/road-distance (for detour ETA calculation)
app.get('/api/road-distance', (req, res) => {
  const fromLat = parseFloat(req.query.fromLat);
  const fromLng = parseFloat(req.query.fromLng);
  const toLat = parseFloat(req.query.toLat);
  const toLng = parseFloat(req.query.toLng);
  if ([fromLat, fromLng, toLat, toLng].some(isNaN)) {
    return res.status(400).json({ error: 'Invalid coordinates' });
  }
  const distanceM = roadMatcher.shortestRoadDistance(fromLat, fromLng, toLat, toLng);
  res.json({ distanceM });
});

// 10. GET /health
// Fast and cheap for uptime monitors with complete sweep and adaptive tier telemetry
app.get('/health', (req, res) => {
  const stats = busRadar.getStats();
  res.json({
    status: 'ok',
    uptimeSec: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    mapProvider: mapProxyService.getProvider(),
    monthlyTileRequests: mapProxyService.getMonthlyTileRequests(),
    ...stats
  });
});

// 11. GET /debug
// Phase 0 diagnostics: event-loop delay, RSS/heap, latency p50/p95, live-route poll interval,
// fix-age histogram, bytes/SSE client/min, and bus counts by state
app.get('/debug', (req, res) => {
  const stats = busRadar.getStats();
  const stateCounts = { live: 0, delayed: 0, parked: 0, moving: 0, stopped: 0, detour: 0, total: busRadar.buses.size };
  const now = Date.now();
  for (const b of busRadar.buses.values()) {
    const age = Math.max(0, Math.floor((now - (b.fixTs || b.lastSeen)) / 1000));
    if (age > CONFIG.PARKED_AFTER_SEC) stateCounts.parked++;
    else if (age > CONFIG.LIVE_MAX_AGE_SEC) stateCounts.delayed++;
    else stateCounts.live++;
    if (b.isDetour) stateCounts.detour++;
    if ((b.speed || 0) <= 1 && (b.speedMs || 0) <= 0.3) stateCounts.stopped++;
    else stateCounts.moving++;
  }
  res.json({
    uptimeSec: Math.floor(process.uptime()),
    eventLoopDelayMs: stats.eventLoopDelayMs,
    memory: stats.memory,
    latencyMs: { p50: stats.latencyP50Ms, p95: stats.latencyP95Ms },
    liveRoutePollIntervalSec: { p50: stats.routePollP50Sec, p95: stats.routePollP95Sec },
    fixAgeHistogram: stats.funnel?.ageBuckets || {},
    sseBytesPerClientPerMin: 0,
    countsByState: stateCounts,
    requestsPerSec: stats.requestsPerSec,
    currentRate: stats.currentRate,
    circuitState: stats.circuitState
  });
});

// Root welcome
app.get('/', (req, res) => {
  res.json({
    service: 'VECTRA BMTC Live Bus Radar API',
    status: 'live',
    docs: {
      health: '/health',
      buses: '/api/buses?bbox=',
      routes: '/api/routes?q=',
      routeDetails: '/api/route/:id',
      stops: '/api/stops?q=',
      busDetails: '/api/bus/:id',
      fare: '/api/fare?from=&to=&routeNo=',
      directions: '/api/directions?from=&to='
    }
  });
});

process.on('uncaughtException', (err) => {
  console.error('[BMTC-Backend] Uncaught Exception:', err?.stack || err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[BMTC-Backend] Unhandled Rejection:', reason?.stack || reason);
});

const port = CONFIG.PORT;
app.listen(port, '0.0.0.0', async () => {
  console.log(`[BMTC-Backend] Server running on http://0.0.0.0:${port}`);
  console.log(`[BMTC-Backend] Allowed CORS origins: ${rawOrigins.join(', ')}`);
  
  await routeStore.init();
  busRadar.start();
});

const flushAndExit = (sig) => {
  console.log(`[BMTC-Backend] Received ${sig}, saving fleet snapshot...`);
  busRadar.saveSnapshot();
  process.exit(0);
};
process.on('SIGINT', () => flushAndExit('SIGINT'));
process.on('SIGTERM', () => flushAndExit('SIGTERM'));
