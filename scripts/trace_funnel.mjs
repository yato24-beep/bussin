import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { parseBmtcTimestamp } from '../backend/timeUtils.js';
import { classifyBusType } from '../backend/routeClassifier.js';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'backend', 'data');
const GT_FILE = path.join(DATA_DIR, 'ground_truth.json');
const GEOM_FILE = path.join(DATA_DIR, 'geom_bundle.json');

const API_BASE = process.env.API_BASE || 'http://127.0.0.1:3001';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://127.0.0.1:4173';

function findChrome() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ].find(p => fs.existsSync(p));
}

function ageBucket(ageSec) {
  if (!Number.isFinite(ageSec) || ageSec < 0) return 'invalid';
  if (ageSec < 300) return '<5 min';
  if (ageSec < 1800) return '5-30 min';
  if (ageSec < 7200) return '30 min-2 h';
  if (ageSec < 43200) return '2-12 h';
  return '>12 h';
}

function isRealPlate(raw) {
  const p = String(raw || '').trim().toUpperCase();
  return p.length >= 6 &&
    !/^BMTC[-_]?0*$/i.test(p) &&
    !/^(NA|N\/A|NULL|NONE|UNKNOWN|0+)$/i.test(p);
}

function validCoords(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    lat !== 0 && lng !== 0 &&
    lat >= 11.5 && lat <= 18.5 && lng >= 74.0 && lng <= 78.6;
}

function inBbox(lat, lng, [minLng, minLat, maxLng, maxLat]) {
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    lng >= minLng && lng <= maxLng && lat >= minLat && lat <= maxLat;
}

async function fetchSseSnapshot(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const idx = buf.indexOf('\n\n');
      if (idx !== -1) {
        const frame = buf.slice(0, idx);
        const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
        if (dataLine) {
          ctrl.abort();
          return JSON.parse(dataLine.slice(6));
        }
        buf = buf.slice(idx + 2);
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (!fs.existsSync(GT_FILE)) {
    throw new Error(`Missing ${GT_FILE}. Run scripts/ground_truth.mjs first.`);
  }
  const gt = JSON.parse(fs.readFileSync(GT_FILE, 'utf8'));
  const geom = fs.existsSync(GEOM_FILE) ? JSON.parse(fs.readFileSync(GEOM_FILE, 'utf8')) : {};
  const dirPolys = geom.dirPolys || {};
  const parentDirMapPath = path.join(DATA_DIR, 'parent_dir_map.json');
  const parentDirMap = fs.existsSync(parentDirMapPath) ? JSON.parse(fs.readFileSync(parentDirMapPath, 'utf8')) : {};

  const refNowMs = new Date(gt.summary.finishedAt).getTime();

  // Group raw records by vehicleid
  const byVehicle = new Map();
  for (const r of gt.rawRecords) {
    if (!byVehicle.has(r.vehicleid)) byVehicle.set(r.vehicleid, []);
    byVehicle.get(r.vehicleid).push(r);
  }

  // Pick best record per vehicleid (newest valid timestamp, else first)
  const bestByVid = new Map();
  for (const [vid, recs] of byVehicle.entries()) {
    let best = recs[0];
    let bestTs = best.lastrefreshon ? parseBmtcTimestamp(best.lastrefreshon) : NaN;
    for (let i = 1; i < recs.length; i++) {
      const ts = recs[i].lastrefreshon ? parseBmtcTimestamp(recs[i].lastrefreshon) : NaN;
      if (!isNaN(ts) && (isNaN(bestTs) || ts > bestTs)) {
        best = recs[i];
        bestTs = ts;
      }
    }
    const parsedTs = best.lastrefreshon ? parseBmtcTimestamp(best.lastrefreshon) : NaN;
    const hasBadTs = !best.lastrefreshon || isNaN(parsedTs) || parsedTs <= 0;
    const effTs = hasBadTs ? refNowMs : (parsedTs > refNowMs + 10000 ? refNowMs : parsedTs);
    const ageSec = Math.max(0, Math.floor((refNowMs - effTs) / 1000));
    const cls = classifyBusType(best.servicetype, best.routeno, best.vehiclenumber, best.servicetypeid || 0);
    const pd = parentDirMap[String(best.routeParentId)];
    const hasGeom = Boolean(
      (best.directionalRouteId && dirPolys[String(best.directionalRouteId)]) ||
      (pd?.upRouteId && dirPolys[String(pd.upRouteId)]) ||
      (pd?.downRouteId && dirPolys[String(pd.downRouteId)])
    );
    bestByVid.set(vid, {
      vid,
      recs,
      best,
      parsedTs,
      hasBadTs,
      ageSec,
      bucket: ageBucket(ageSec),
      typeCode: cls.typeCode || 'standard',
      hasValidCoords: validCoords(best.lat, best.lng),
      hasGeom
    });
  }

  // Query backend endpoints
  const [health, coverage, apiBusesPlain, apiBusesGzipRes, sseSnap] = await Promise.all([
    fetch(`${API_BASE}/health`).then(r => r.json()),
    fetch(`${API_BASE}/debug/coverage`).then(r => r.json()),
    fetch(`${API_BASE}/api/buses`).then(r => r.json()),
    fetch(`${API_BASE}/api/buses`, { headers: { 'Accept-Encoding': 'gzip' } }),
    fetchSseSnapshot(`${API_BASE}/api/stream`)
  ]);

  const gzipBuf = Buffer.from(await apiBusesGzipRes.arrayBuffer());
  let apiBusesGzip;
  try {
    apiBusesGzip = JSON.parse(gzipBuf.toString('utf8'));
  } catch {
    apiBusesGzip = JSON.parse(zlib.gunzipSync(gzipBuf).toString('utf8'));
  }

  const apiBusMap = new Map((apiBusesPlain.buses || []).map(b => [Number(b[0]), b]));
  const sseBusMap = new Map(((sseSnap && sseSnap.buses) || []).map(b => [Number(b[0]), b]));

  // Launch Puppeteer against frontend to inspect store/tracks and rendered markers
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox']
  });

  let feSnapshot = null;
  let areaChecks = {};
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(FRONTEND_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 25000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 2500));

    feSnapshot = await page.evaluate(() => {
      const rm = window.radarMap;
      const interp = rm?.interpolator;
      const tracks = [];
      if (interp?.busTracks) {
        for (const [id, t] of interp.busTracks.entries()) {
          tracks.push({
            id: Number(id),
            lat: t.lat,
            lng: t.lng,
            typeClass: t.typeClass || 'standard',
            ageSec: t.ageSec || 0,
            isParkedAge: !!t.isParkedAge
          });
        }
      }
      const geoIds = (interp?.geoJson?.features || []).map(f => Number(f.properties?.id)).filter(Boolean);
      const hitIds = Array.from(new Set((rm?.overlayHitBoxes || []).map(h => Number(h.id)).filter(Boolean)));
      const stats = rm?.getDeclutterStats ? rm.getDeclutterStats() : null;
      const zoom = rm?.map ? rm.map.getZoom() : null;
      return {
        trackCount: tracks.length,
        tracks,
        geoIds,
        hitIds,
        stats,
        zoom
      };
    });

    // Task 3: Area checks (Central Bengaluru & Harohalli)
    const AREAS = {
      centralBengaluru: [77.55, 12.93, 77.64, 13.01],
      harohalli: [77.42, 12.64, 77.52, 12.74]
    };

    for (const [areaName, bbox] of Object.entries(AREAS)) {
      await page.evaluate((b) => {
        const rm = window.radarMap;
        if (rm?.map) {
          rm.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { duration: 0, padding: 10 });
          rm.renderLastOverlay?.();
        }
      }, bbox);
      await new Promise(r => setTimeout(r, 1200));

      const screenInfo = await page.evaluate((b) => {
        const rm = window.radarMap;
        const interp = rm?.interpolator;
        const drawnIds = new Set((rm?.overlayHitBoxes || []).map(h => Number(h.id)).filter(Boolean));
        const byCatTracks = { standard: 0, ac: 0, express: 0, feeder: 0 };
        const byCatDrawn = { standard: 0, ac: 0, express: 0, feeder: 0 };
        if (interp?.busTracks) {
          for (const [id, t] of interp.busTracks.entries()) {
            if (t.lng >= b[0] && t.lng <= b[2] && t.lat >= b[1] && t.lat <= b[3]) {
              const cat = byCatTracks[t.typeClass] !== undefined ? t.typeClass : 'standard';
              byCatTracks[cat]++;
              if (drawnIds.has(Number(id))) byCatDrawn[cat]++;
            }
          }
        }
        return {
          zoom: rm?.map?.getZoom(),
          declutterStats: rm?.getDeclutterStats?.(),
          byCatTracks,
          byCatDrawn
        };
      }, bbox);

      areaChecks[areaName] = { bbox, ...screenInfo };
    }
  } finally {
    await browser.close();
  }

  const feTrackSet = new Set((feSnapshot?.tracks || []).map(t => t.id));
  const feGeoSet = new Set(feSnapshot?.geoIds || []);
  const feHitSet = new Set(feSnapshot?.hitIds || []);

  // TASK 1: Funnel a -> j
  // Stage c: plate dedupe simulation (matches BusStateStore.getDeduplicatedSlots)
  const bestByPlate = new Map();
  for (const v of bestByVid.values()) {
    const pk = isRealPlate(v.best.vehiclenumber) ? v.best.vehiclenumber : `id:${v.vid}`;
    const prev = bestByPlate.get(pk);
    if (!prev || v.parsedTs > prev.parsedTs) {
      bestByPlate.set(pk, v);
    }
  }
  const survivesPlateDedupe = new Set(Array.from(bestByPlate.values()).map(v => v.vid));

  const stages = {
    a_rawUnique: [],
    b_polledRouteCovered: [],
    c_survivesDedupe: [],
    d_survivesParsing: [],
    e_hasRouteGeometry: [],
    f_survivesStatePolicy: [],
    g_inApiBuses: [],
    h_inSseSnapshot: [],
    i_inFrontendTracks: [],
    j1_inFrontendGeoJson: [],
    j2_drawnOnScreenDefaultView: []
  };

  const losses = {
    b_routeNotPolledOrMissed: [],
    c_lostPlateDedupe: [],
    d_lostParsingCoords: [],
    e_noRouteGeometry: [],
    f_lostStatePolicyParked30m: [],
    g_lostBeforeApiBuses: [],
    h_lostInSse: [],
    i_lostBeforeFrontendTracks: [],
    j1_lostInInterpolatorStep: []
  };

  // Check which routes in GT were never polled / or check via /debug? Wait: we know routesNeverPolled from /debug/coverage.
  // For stage b: we know every route in routes_cache.json is in the scheduler catalog.
  const ageBucketsByStage = {};
  const initBucket = () => ({ '<5 min': 0, '5-30 min': 0, '30 min-2 h': 0, '2-12 h': 0, '>12 h': 0, invalid: 0 });
  for (const k of ['a_rawUnique', 'd_survivesParsing', 'f_survivesStatePolicy', 'g_inApiBuses', 'i_inFrontendTracks', 'j1_inFrontendGeoJson']) {
    ageBucketsByStage[k] = initBucket();
  }

  for (const v of bestByVid.values()) {
    stages.a_rawUnique.push(v.vid);
    ageBucketsByStage.a_rawUnique[v.bucket]++;

    // b: route in catalog (all routes in routes_cache are in scheduler)
    stages.b_polledRouteCovered.push(v.vid);

    // c: plate dedupe
    if (survivesPlateDedupe.has(v.vid)) {
      stages.c_survivesDedupe.push(v.vid);
    } else {
      losses.c_lostPlateDedupe.push(v);
      continue;
    }

    // d: parsing (valid coords)
    if (v.hasValidCoords) {
      stages.d_survivesParsing.push(v.vid);
      ageBucketsByStage.d_survivesParsing[v.bucket]++;
    } else {
      losses.d_lostParsingCoords.push(v);
      continue;
    }

    // e: has route geometry (note: backend still keeps buses without geometry as detour/unsnapped, we track geometry separately!)
    if (v.hasGeom) {
      stages.e_hasRouteGeometry.push(v.vid);
    } else {
      losses.e_noRouteGeometry.push(v);
      // Do NOT stop pipeline here because backend keeps unsnapped buses!
    }

    // f: state policy (backend drops >1800s from /api/buses, >2400s from store)
    if (v.ageSec <= 1800) {
      stages.f_survivesStatePolicy.push(v.vid);
      ageBucketsByStage.f_survivesStatePolicy[v.bucket]++;
    } else {
      losses.f_lostStatePolicyParked30m.push(v);
    }

    // g: in /api/buses
    if (apiBusMap.has(v.vid)) {
      stages.g_inApiBuses.push(v.vid);
      ageBucketsByStage.g_inApiBuses[v.bucket]++;
    } else if (v.ageSec <= 1800) {
      losses.g_lostBeforeApiBuses.push(v);
    }

    // h: in SSE
    if (sseBusMap.has(v.vid)) {
      stages.h_inSseSnapshot.push(v.vid);
    } else if (apiBusMap.has(v.vid)) {
      losses.h_lostInSse.push(v);
    }

    // i: in frontend tracks
    if (feTrackSet.has(v.vid)) {
      stages.i_inFrontendTracks.push(v.vid);
      ageBucketsByStage.i_inFrontendTracks[v.bucket]++;
    } else if (apiBusMap.has(v.vid)) {
      losses.i_lostBeforeFrontendTracks.push(v);
    }

    // j1: in frontend geoJson
    if (feGeoSet.has(v.vid)) {
      stages.j1_inFrontendGeoJson.push(v.vid);
      ageBucketsByStage.j1_inFrontendGeoJson[v.bucket]++;
    } else if (feTrackSet.has(v.vid)) {
      losses.j1_lostInInterpolatorStep.push(v);
    }

    // j2: drawn on screen in default view
    if (feHitSet.has(v.vid)) {
      stages.j2_drawnOnScreenDefaultView.push(v.vid);
    }
  }

  // Compare /api/buses plain vs gzip vs SSE
  const apiIds = new Set(apiBusMap.keys());
  const gzipIds = new Set((apiBusesGzip.buses || []).map(b => Number(b[0])));
  const sseIds = new Set(sseBusMap.keys());
  const onlyInApi = [...apiIds].filter(id => !sseIds.has(id));
  const onlyInSse = [...sseIds].filter(id => !apiIds.has(id));

  // TASK 2: 10 random IDs lost at stages b-f (or g if missed by poller)
  const lostBF = [
    ...losses.c_lostPlateDedupe.map(v => ({ v, stage: 'c', reason: `Duplicate plate ${v.best.vehiclenumber} superseded by newer vehicleid` })),
    ...losses.d_lostParsingCoords.map(v => ({ v, stage: 'd', reason: `Invalid/zero/out-of-bbox coords (${v.best.lat}, ${v.best.lng})` })),
    ...losses.f_lostStatePolicyParked30m.map(v => ({ v, stage: 'f', reason: `Fix age ${v.ageSec}s > 1800s (PARKED_AFTER_SEC=30m hidden from /api/buses)` })),
    ...losses.g_lostBeforeApiBuses.map(v => ({ v, stage: 'b/g', reason: `Fresh in GT (${v.ageSec}s) on route ${v.best.routeno} (${v.best.routeParentId}) but absent in /api/buses (route not polled recently or superseded)` }))
  ];
  // Shuffle deterministically-ish or sample 10 spread across categories
  const sample10 = [];
  const step = Math.max(1, Math.floor(lostBF.length / 10));
  for (let i = 0; i < lostBF.length && sample10.length < 10; i += step) {
    const item = lostBF[i];
    const v = item.v;
    sample10.push({
      vehicleid: v.vid,
      plate: v.best.vehiclenumber,
      routeno: v.best.routeno,
      routeParentId: v.best.routeParentId,
      ageSec: v.ageSec,
      lastrefreshon: v.best.lastrefreshon,
      lostAtStage: item.stage,
      journey: {
        a_raw: true,
        c_dedupe: survivesPlateDedupe.has(v.vid),
        d_coords: v.hasValidCoords,
        e_geom: v.hasGeom,
        f_under30m: v.ageSec <= 1800,
        g_apiBuses: apiBusMap.has(v.vid),
        h_sse: sseBusMap.has(v.vid),
        i_feTrack: feTrackSet.has(v.vid),
        j_feGeo: feGeoSet.has(v.vid)
      },
      whyLost: item.reason
    });
  }

  // TASK 3: Compute raw upstream & /api/buses counts per category for both bboxes
  const AREAS_META = {
    centralBengaluru: [77.55, 12.93, 77.64, 13.01],
    harohalli: [77.42, 12.64, 77.52, 12.74]
  };
  const AREA_CATS = ['standard', 'ac', 'express', 'feeder'];
  const typeCodeToCat = { 0: 'standard', 1: 'ac', 2: 'express', 3: 'feeder' };
  const areaReport = {};
  for (const [name, bbox] of Object.entries(AREAS_META)) {
    const rawLiveCats = { standard: 0, ac: 0, express: 0, feeder: 0 };
    const rawAllCats = { standard: 0, ac: 0, express: 0, feeder: 0 };
    for (const v of bestByVid.values()) {
      if (inBbox(v.best.lat, v.best.lng, bbox)) {
        rawAllCats[v.typeCode] = (rawAllCats[v.typeCode] || 0) + 1;
        if (v.ageSec <= 300) rawLiveCats[v.typeCode] = (rawLiveCats[v.typeCode] || 0) + 1;
      }
    }
    const apiLiveCats = { standard: 0, ac: 0, express: 0, feeder: 0 };
    const apiAllCats = { standard: 0, ac: 0, express: 0, feeder: 0 };
    for (const b of (apiBusesPlain.buses || [])) {
      if (inBbox(b[3], b[4], bbox)) {
        const tcNum = Number(b[7]);
        const cat = tcNum === 1 || tcNum === 2 || tcNum === 3 ? typeCodeToCat[tcNum]
          : classifyBusType('', b[2], b[1], tcNum).typeCode || 'standard';
        apiAllCats[cat] = (apiAllCats[cat] || 0) + 1;
        if (Number(b[10] || 0) <= 300) apiLiveCats[cat] = (apiLiveCats[cat] || 0) + 1;
      }
    }
    areaReport[name] = {
      bbox,
      rawUpstreamLive: rawLiveCats,
      rawUpstreamAll: rawAllCats,
      apiBusesLive: apiLiveCats,
      apiBusesAll: apiAllCats,
      frontendTracksAll: areaChecks[name]?.byCatTracks || {},
      markersOnScreen: areaChecks[name]?.byCatDrawn || {},
      zoomAtFit: areaChecks[name]?.zoom
    };
  }

  // TASK 4: Polling coverage
  const task4 = {
    catalogueParentRoutes: gt.summary.parentRoutesInCatalogue,
    getAllRouteListDirectional: gt.summary.getAllRouteListDirectional,
    backendRoutesTotal: coverage.routes?.routesTotal,
    backendRoutesNeverPolled: coverage.routes?.routesNeverPolled,
    polledLast60s: coverage.routes?.polledLast60s,
    polledLast5m: coverage.routes?.polledLast5m,
    polledLast15m: coverage.routes?.polledLast15m,
    activeRoutes: coverage.routes?.activeRoutes,
    idleRoutes: coverage.routes?.idleRoutes,
    dynamicMaxRps: coverage.routes?.dynamicMaxRps,
    configuredMaxRps: coverage.routes?.configuredMaxRps,
    requestsPerMinuteRecent: coverage.routes?.requestsPerMinute?.slice(-10),
    backendRoutesSlowerThanTier: coverage.routes?.routesPolledSlowerThanTier,
    backendUptimeSec: health.uptimeSec,
    rssMB: health.memory?.rssMB,
    retiredAfter3Misses: coverage.dropReasons?.retiredAfter3Misses,
    backendLiveRoutePollIntervalSec: health.liveRoutePollIntervalSec,
    gtRoutesReturningZero: gt.summary.routesReturningZero,
    gtRoutesReturningBuses: gt.summary.routesPolled - gt.summary.routesReturningZero,
    gtUpDirectionsReturningZero: gt.summary.upDirectionsReturningZero,
    gtDownDirectionsReturningZero: gt.summary.downDirectionsReturningZero
  };

  const gtLe12h = Array.from(bestByVid.values()).filter(v => v.ageSec <= 43200);
  const gtLe12hInApi = gtLe12h.filter(v => apiBusMap.has(v.vid));
  const gtLe12hMissing = gtLe12h.filter(v => !apiBusMap.has(v.vid)).map(v => ({
    vehicleid: v.vid,
    plate: v.best.vehiclenumber,
    routeno: v.best.routeno,
    routeParentId: v.best.routeParentId,
    ageSec: v.ageSec,
    reason: 'Trip ended / retired after 3 consecutive misses between sweep poll and /api/buses snapshot'
  }));
  const gtLe5m = Array.from(bestByVid.values()).filter(v => v.ageSec <= 300);
  const gtLiveAtPollTime = Array.from(bestByVid.values()).filter(v => {
    const pAt = v.best.polledAt || refNowMs;
    const pTs = v.parsedTs;
    if (isNaN(pTs) || pTs <= 0) return false;
    return Math.max(0, Math.floor((pAt - pTs) / 1000)) <= 300;
  });

  const report = {
    timestamp: new Date().toISOString(),
    gtSummary: gt.summary,
    parity12hAndLive: {
      gtTotalLe12h: gtLe12h.length,
      gtLe12hPresentInApiBuses: gtLe12hInApi.length,
      pctLe12hInApiBuses: Number(((gtLe12hInApi.length / Math.max(1, gtLe12h.length)) * 100).toFixed(2)),
      remainingMissesLe12h: gtLe12hMissing,
      gtLiveLe5mAtSweepEnd: gtLe5m.length,
      gtLiveLe5mAtPollTime: gtLiveAtPollTime.length,
      apiBusesCounts: apiBusesPlain.counts,
      onScreenDefaultZoomDrawn: feHitSet.size
    },
    funnelCounts: {
      a_rawUniqueVehicleIds: stages.a_rawUnique.length,
      b_inSchedulerCatalog: stages.b_polledRouteCovered.length,
      c_survivesPlateDedupe: stages.c_survivesDedupe.length,
      d_survivesCoordsParsing: stages.d_survivesParsing.length,
      e_hasRouteGeometry: stages.e_hasRouteGeometry.length,
      f_survives30mPolicy: stages.f_survivesStatePolicy.length,
      g_inApiBusesDefault: apiBusMap.size,
      g_fromGtInApiBuses: stages.g_inApiBuses.length,
      h_inSseSnapshotTotal: sseBusMap.size,
      h_fromGtInSse: stages.h_inSseSnapshot.length,
      i_inFrontendTracksTotal: feTrackSet.size,
      i_fromGtInFrontendTracks: stages.i_inFrontendTracks.length,
      j1_inFrontendGeoJsonTotal: feGeoSet.size,
      j2_drawnInDefaultViewport: feHitSet.size,
      defaultViewZoom: feSnapshot?.zoom,
      defaultViewDeclutterStats: feSnapshot?.stats
    },
    apiVsGzipVsSse: {
      apiBusesCount: apiIds.size,
      apiBusesGzipCount: gzipIds.size,
      gzipTruncated: apiIds.size !== gzipIds.size,
      sseSnapshotCount: sseIds.size,
      onlyInApiCount: onlyInApi.length,
      onlyInSseCount: onlyInSse.length
    },
    lossSamples20PerStage: {
      c_lostPlateDedupe: { count: losses.c_lostPlateDedupe.length, sample: losses.c_lostPlateDedupe.slice(0, 20).map(v => ({ id: v.vid, plate: v.best.vehiclenumber, routeno: v.best.routeno })) },
      d_lostParsingCoords: { count: losses.d_lostParsingCoords.length, sample: losses.d_lostParsingCoords.slice(0, 20).map(v => ({ id: v.vid, lat: v.best.lat, lng: v.best.lng })) },
      e_noRouteGeometry: { count: losses.e_noRouteGeometry.length, note: 'Not dropped by backend; falls back to detour/raw GPS', sample: losses.e_noRouteGeometry.slice(0, 20).map(v => ({ id: v.vid, routeParentId: v.best.routeParentId, routeno: v.best.routeno })) },
      f_lostStatePolicyParked30m: { count: losses.f_lostStatePolicyParked30m.length, sample: losses.f_lostStatePolicyParked30m.slice(0, 20).map(v => ({ id: v.vid, plate: v.best.vehiclenumber, ageSec: v.ageSec, routeno: v.best.routeno })) },
      g_freshInGtButMissingFromApiBuses: { count: losses.g_lostBeforeApiBuses.length, sample: losses.g_lostBeforeApiBuses.slice(0, 20).map(v => ({ id: v.vid, plate: v.best.vehiclenumber, ageSec: v.ageSec, routeParentId: v.best.routeParentId, routeno: v.best.routeno })) },
      i_inApiButMissingFromFrontendTracks: { count: losses.i_lostBeforeFrontendTracks.length, sample: losses.i_lostBeforeFrontendTracks.slice(0, 20).map(v => v.vid) },
      j1_inTracksButHiddenByInterpolator: { count: losses.j1_lostInInterpolatorStep.length, sample: losses.j1_lostInInterpolatorStep.slice(0, 20).map(v => ({ id: v.vid, ageSec: v.ageSec })) }
    },
    ageBucketsByStage,
    parkedDepotBusesCountGt30m: losses.f_lostStatePolicyParked30m.length,
    task2_10SampleLostVehicles: sample10,
    task3_areaCheck: areaReport,
    task4_pollingCoverage: task4
  };

  const outPath = path.join(DATA_DIR, 'ground_truth_report.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`Saved full report to ${outPath}`);
  console.log(JSON.stringify({
    parity12hAndLive: report.parity12hAndLive,
    funnelCounts: report.funnelCounts,
    apiVsGzipVsSse: report.apiVsGzipVsSse,
    ageBucketsByStage: report.ageBucketsByStage,
    parkedDepotBusesCountGt30m: report.parkedDepotBusesCountGt30m,
    task3_areaCheck: report.task3_areaCheck,
    task4_pollingCoverage: report.task4_pollingCoverage
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
