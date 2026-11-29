import fs from 'fs';
import { CONFIG } from './config.js';
import { bmtc } from './bmtcClient.js';
import { routeStore } from './routeStore.js';
import { gtfsLookup } from './gtfsLookup.js';
import { priorityLane } from './priorityLane.js';
import { classifyBusType, BUS_TYPES } from './routeClassifier.js';
import { routePathService } from './routePathService.js';
import { roadMatcher } from './roadMatcher.js';
import { parseBmtcTimestamp } from './timeUtils.js';
import crypto from 'crypto';
import zlib from 'zlib';
import { monitorEventLoopDelay } from 'perf_hooks';

const elMonitor = monitorEventLoopDelay({ resolution: 10 });
elMonitor.enable();

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

class BusRadar {
  constructor() {
    this.buses = new Map(); // vehicleId -> compact bus record
    this.droppedBusIds = new Set(); // recently dropped bus IDs for delta updates
    
    // Unified priority-queue routing state
    this.activeRoutes = [];
    this.activeRouteSet = new Set();
    this.routeMissCount = new Map();
    this.routeBackoffUntil = new Map(); // routeParentId -> backoffUntilMs (60s if active in last hour, 180s otherwise)
    this.routeLastHitAt = new Map(); // routeParentId -> lastHitMs
    this.cooldown60sRoutes = new Set();
    this.routeHourlyStats = new Map(); // routeId -> { [hour]: { h, p } }

    // Adaptive concurrency sized via Little's law, capped at CONFIG.POLLER_CONCURRENCY
    const cfgConc = Math.max(2, Number(CONFIG.POLLER_CONCURRENCY || 8));
    this.maxConcurrency = cfgConc;
    this.minConcurrency = Math.min(4, cfgConc);
    this.activeConcurrency = cfgConc;
    this.pollAttemptHistory = []; // { ts, isTransientErr } sliding 60s window
    this.maxReqPerSec = Number(CONFIG.POLLER_MAX_REQ_PER_SEC || 8);
    this.lastCleanRate = Math.min(8, this.maxReqPerSec);
    this.currentRate = Math.min(8, this.maxReqPerSec);
    this.effectiveReqPerSec = this.currentRate;
    this.rateHoldUntil = 0;
    this.lastRateStepAt = Date.now();
    this.trunkEmptySinceLastStep = false;
    this.slotTimestamps = []; // reserved request slots for strict <= currentRate req/s pacing
    this.circuitState = 'CLOSED'; // CLOSED | OPEN | HALF_OPEN
    this.circuitBackoffIdx = 0;
    this.outageSinceTs = null;
    this.lastThrottleAt = null;
    this.outcomeHistory = []; // { ts, isEmpty }
    this.inFlightRoutes = new Set();
    this.recentOutcomes = []; // { isEmpty, hadLiveRecently }
    this.consecutiveTrunkEmpty = 0;
    this.lastViewerPollAt = Date.now();
    this.watchedRoutesSet = new Set();
    this.latencyWindow = []; // last 120 SearchByRouteDetails_v4 durations (ms)
    this.pollTimestamps = []; // timestamps of recent polls for req/s
    this.recentErrorCount = 0;
    this.lastConcurrencyAdjust = Date.now();
    this.backoffUntil = 0;
    this.lastCpuUsage = process.cpuUsage();
    this.lastCpuSampleAt = Date.now();
    this.cpuSecPerMin = 0;
    this.cachedGzipBuffer = null;
    this.cachedJsonBuffer = null;
    this.cachedGzipTime = 0;
    this.cachedGzipEtag = null;

    // Viewport-priority watched routes (cap 80, refreshed every 6-10s)
    this.viewerBboxes = new Map(); // bboxKey -> { minLng, minLat, maxLng, maxLat, expiresAt }
    this.watchedRouteLastPolled = new Map(); // routeParentId -> lastPolledMs
    this.watchedRoutesList = [];
    this.lastWatchedRebuild = 0;
    this.watchedPollTimestamps = [];

    // Metrics
    this.currentSweepStartTime = Date.now();
    this.sweepCount = 0;
    this.lastSweepDuration = 0;
    this.lastSweepAt = null;
    this.routesPolledInSweep = 0;
    this.totalPollCount = 0;
    this.errorCount = 0;
    this.emptyResponsesCount = 0;
    this.errorPayloadsCount = 0;
    this.decisionCounts = { accepted: 0, fastPath: 0, notNewer: 0, invalidCoords: 0, deduped: 0 };
    this.funnel = {
      polledRoutes: new Set(),
      successRoutes: new Set(),
      dataNotFoundRoutes: new Set(),
      failedRoutes: new Set(),
      rawUpSum: 0,
      rawDownSum: 0,
      rawDistinctIds: new Set(),
      rawDistinctPlates: new Set(),
      plateRoutes: new Map(), // plate -> Set<routeParentId>
      drops: { noId: 0, invalidCoords: 0, noiseJump: 0, multiRoutePending: 0 },
      cleanupDropped: 0
    };
    this.httpStatusCounts = { s429: 0, s403: 0, s5xx: 0 };
    this.liveRoutes = new Set();
    this.routeLiveMeta = new Map(); // routeParentId -> { count, allParked, maxAgeSec }
    this.routeLastPolledAt = new Map();
    this.routePollIntervals = [];
    this.newFixTimestamps = [];
    this._cachedGzipBytes = 0;
    this._cachedGzipAt = 0;
    this.parkedRoutesUntil = new Map();
    this.lastSuccessfulPoll = 0;
    this.snapshotTimestamp = 0;
    this.classificationStats = { upstream: 0, heuristic: 0 };
    this.multiRouteVehicles = new Set();
    this.candidateDecisions = { closerPolyline: 0, newerFix: 0, runningStatus: 0, keptExisting: 0 };

    this.isPolling = false;
    this.cachedCompactResponse = null;
    this.cachedResponseTime = 0;
    this.bootTime = Date.now();
  }

  start() {
    if (this.isPolling) return;
    this.isPolling = true;

    this.loadRateState();
    this.loadSnapshot();
    roadMatcher.init();
    routePathService.preloadParentGeoms(routeStore, gtfsLookup);
    this.initAdaptiveQueues();
    this.startPriorityLoop();

    bmtc.setSlotAcquirer(() => this.waitForSlot());
    priorityLane.setPollerBridge({
      waitForSlot: () => this.waitForSlot(),
      inFlightRoutes: this.inFlightRoutes,
      onPolled: (rid, ts) => {
        this.routeLastPolledAt.set(rid, ts);
        this.watchedRouteLastPolled.set(rid, ts);
        this.lastSuccessfulPoll = ts;
        this.totalPollCount++;
        this.pollTimestamps.push(ts);
      }
    });
    const maxWorkers = this.maxConcurrency;
    for (let i = 0; i < maxWorkers; i++) {
      setTimeout(() => this.workerLoop(i), i * 250);
    }
    setInterval(() => this.adjustConcurrency(), 10000);
    setInterval(() => this.evaluateAdaptiveRate(), 60000);

    // Cleanup stale buses (inactive for > 30 min) every 10 seconds
    setInterval(() => this.cleanupStaleBuses(), 10000);

    // Save snapshot periodically every 30 seconds
    setInterval(() => this.saveSnapshot(), 30000);

    // Clear old dropped bus IDs every 30 seconds
    setInterval(() => {
      this.droppedBusIds.clear();
    }, 30000);

    console.log(`[BusRadar] Started bus radar | concurrency=${this.minConcurrency}..${this.maxConcurrency} (start=${this.activeConcurrency}) reqPerSecCap=${this.maxReqPerSec} scheduler=priority_queue`);
  }

  loadSnapshot() {
    try {
      if (CONFIG.FLEET_SNAPSHOT_FILE && fs.existsSync(CONFIG.FLEET_SNAPSHOT_FILE)) {
        const raw = fs.readFileSync(CONFIG.FLEET_SNAPSHOT_FILE, 'utf8');
        const data = JSON.parse(raw);
        if (data.isGenuineLive === true && typeof data.timestamp === 'number' && Array.isArray(data.buses) && data.buses.length > 0) {
          const now = Date.now();
          this.snapshotTimestamp = data.timestamp;
          let loaded = 0;
          let skippedOld = 0;
          for (const b of data.buses) {
            const fixTs = Number(b[18]) || data.timestamp;
            const ageMs = now - fixTs;
            if (ageMs > 3600000) { // Cut parked retention to 1 hour
              skippedOld++;
              continue;
            }
            this.buses.set(b[0], {
              id: b[0],
              plate: b[1],
              route: b[2],
              lat: b[3],
              lng: b[4],
              heading: b[5],
              speed: b[6] || 0,
              typeCode: b[7],
              nextStop: b[8],
              eta: b[9],
              ageSec: Math.max(0, Math.floor(ageMs / 1000)),
              isOffRoute: b[11] === 1,
              lookahead: [],
              isExpress: b[13] === 1,
              routeParentId: b[14] || 0,
              direction: b[15] || 'UP',
              s: b[16] || 0,
              speedMs: b[17] || 0,
              fixTs,
              isSnapped: b[19] === 1,
              typeClass: b[20] || 'standard',
              isOnDuty: b[21] !== undefined ? b[21] === 1 : true,
              isDetour: b[22] === 1,
              subFamily: b[23] || 'std',
              isCachedFallback: true,
              lastSeen: fixTs
            });
            loaded++;
          }
          console.log(`[BusRadar] Loaded ${loaded} buses (<30m old, skipped ${skippedOld} >30m) from fleet_snapshot.json.`);
        }
      }
    } catch (err) {
      console.warn('[BusRadar] Could not load fleet snapshot:', err.message);
    }
  }

  saveSnapshot() {
    try {
      if (this.liveRoutes.size > 0 && CONFIG.ACTIVE_ROUTES_FILE) {
        fs.writeFileSync(CONFIG.ACTIVE_ROUTES_FILE, JSON.stringify(Array.from(this.liveRoutes)));
      }
      if (this.routeHourlyStats.size > 0 && CONFIG.ROUTE_HOURLY_FILE) {
        const obj = {};
        for (const [rid, hours] of this.routeHourlyStats.entries()) obj[rid] = hours;
        fs.writeFileSync(CONFIG.ROUTE_HOURLY_FILE, JSON.stringify(obj));
      }
      if (this.buses.size > 0 && CONFIG.FLEET_SNAPSHOT_FILE) {
        const liveBuses = [];
        const now = Date.now();
        for (const b of this.buses.values()) {
          const fixTs = b.fixTs || b.lastSeen || now;
          if (now - fixTs > 3600000) continue; // Keep <= 1h in snapshot
          liveBuses.push([
            b.id, b.plate, b.route, b.lat, b.lng, b.heading, b.speed || 0, b.typeCode,
            b.nextStop, b.eta, Math.max(0, Math.floor((now - fixTs) / 1000)),
            b.isOffRoute ? 1 : 0, [], b.isExpress ? 1 : 0, b.routeParentId || 0,
            b.direction || 'UP', b.s || 0, b.speedMs || 0, fixTs,
            b.isSnapped ? 1 : 0, b.typeClass || 'standard',
            b.isOnDuty !== false ? 1 : 0, b.isDetour ? 1 : 0,
            b.subFamily || 'std'
          ]);
        }
        if (liveBuses.length > 0) {
          fs.writeFileSync(CONFIG.FLEET_SNAPSHOT_FILE, JSON.stringify({
            isGenuineLive: true,
            timestamp: now,
            total: liveBuses.length,
            buses: liveBuses
          }));
        }
      }
    } catch (err) {
      console.warn('[BusRadar] Could not save fleet snapshot:', err.message);
    }
  }

  initAdaptiveQueues() {
    const allIds = routeStore.getAllRouteIds();
    const now = Date.now();
    for (const id of allIds) {
      if (!this.activeRouteSet.has(id)) {
        this.activeRouteSet.add(id);
        this.activeRoutes.push(id);
        // Slightly stagger initial lastPolledAt so seed/active routes go first on cold start
        this.routeLastPolledAt.set(id, now - 30000);
      }
    }

    // Load persisted hourly route activity counts (route IDs & counts only, never positions)
    try {
      if (CONFIG.ROUTE_HOURLY_FILE && fs.existsSync(CONFIG.ROUTE_HOURLY_FILE)) {
        const rawHourly = JSON.parse(fs.readFileSync(CONFIG.ROUTE_HOURLY_FILE, 'utf8'));
        if (rawHourly && typeof rawHourly === 'object') {
          for (const [rid, hours] of Object.entries(rawHourly)) {
            this.routeHourlyStats.set(Number(rid), hours);
          }
          console.log(`[BusRadar] Loaded hourly activity stats for ${this.routeHourlyStats.size} routes.`);
        }
      }
    } catch {}

    // Prioritize persisted active route IDs (or committed seed_routes.json on fresh/ephemeral boot)
    let prioritized = 0;
    try {
      const routeIdsFile = (CONFIG.ACTIVE_ROUTES_FILE && fs.existsSync(CONFIG.ACTIVE_ROUTES_FILE))
        ? CONFIG.ACTIVE_ROUTES_FILE
        : (CONFIG.SEED_ROUTES_FILE && fs.existsSync(CONFIG.SEED_ROUTES_FILE) ? CONFIG.SEED_ROUTES_FILE : null);
      if (routeIdsFile) {
        const savedIds = JSON.parse(fs.readFileSync(routeIdsFile, 'utf8'));
        if (Array.isArray(savedIds)) {
          for (const id of savedIds) {
            const num = Number(id);
            if (num && this.activeRouteSet.has(num)) {
              this.routeLastPolledAt.set(num, 0);
              prioritized++;
            }
          }
          console.log(`[BusRadar] Prioritized ${prioritized} route IDs from ${routeIdsFile.includes('seed_routes') ? 'seed_routes.json' : 'active_routes.json'}.`);
        }
      }
    } catch {}

    for (const [id, r] of routeStore.routes.entries()) {
      const no = r.routeNo.toUpperCase();
      if (
        no.startsWith('KIA') ||
        no.startsWith('500') ||
        no.startsWith('335') ||
        no.startsWith('365') ||
        no.startsWith('201') ||
        no.startsWith('G-') ||
        no.startsWith('MF-')
      ) {
        this.routeLastPolledAt.set(id, 0);
      }
    }
  }

  startPriorityLoop() {
    const tick = async () => {
      try {
        const activeIds = priorityLane.getActiveRouteIds().slice(0, 3); // bounded to 3 routes per 3s tick
        for (const routeId of activeIds) {
          try {
            await priorityLane.getRouteDetails(routeId, (id, details) => {
              this.extractBusesFromRouteDetails(id, details);
            });
          } catch {}
        }
      } finally {
        setTimeout(tick, 3000);
      }
    };
    setTimeout(tick, 3000);
  }

  recordViewerBbox(minLng, minLat, maxLng, maxLat) {
    const now = Date.now();
    this.lastViewerPollAt = now;
    const key = `${minLng.toFixed(2)},${minLat.toFixed(2)},${maxLng.toFixed(2)},${maxLat.toFixed(2)}`;
    this.viewerBboxes.set(key, { minLng, minLat, maxLng, maxLat, expiresAt: now + 60000 });

    if (now - this.lastWatchedRebuild > 4000) {
      this.rebuildWatchedRoutes();
    }
  }

  rebuildWatchedRoutes() {
    const now = Date.now();
    this.lastWatchedRebuild = now;
    const activeBoxes = [];
    for (const [k, box] of this.viewerBboxes.entries()) {
      if (box.expiresAt < now) {
        this.viewerBboxes.delete(k);
      } else {
        activeBoxes.push(box);
      }
    }

    if (activeBoxes.length === 0) {
      this.watchedRoutesList = [];
      return;
    }

    const counts = new Map(); // routeParentId -> visible bus count
    for (const b of this.buses.values()) {
      if (!b.routeParentId) continue;
      for (const box of activeBoxes) {
        if (b.lng >= box.minLng && b.lng <= box.maxLng && b.lat >= box.minLat && b.lat <= box.maxLat) {
          counts.set(b.routeParentId, (counts.get(b.routeParentId) || 0) + 1);
          break;
        }
      }
    }

    // Cap at 120 watched routes in 60s interest set
    this.watchedRoutesList = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 120)
      .map(([rid]) => rid);
    this.watchedRoutesSet = new Set(this.watchedRoutesList);
  }

  getIstHour() {
    return new Date(Date.now() + 5.5 * 3600 * 1000).getUTCHours();
  }

  getRouteHourProb(routeId, hour = this.getIstHour()) {
    const s = this.routeHourlyStats.get(routeId)?.[hour];
    if (!s) return 0.25; // Neutral prior for unvisited route-hour
    return (s.h + 0.5) / (s.p + 2);
  }

  recordRouteHourlyPoll(routeId, hadBuses, busCount = 0) {
    const h = this.getIstHour();
    let entry = this.routeHourlyStats.get(routeId);
    if (!entry) {
      entry = {};
      this.routeHourlyStats.set(routeId, entry);
    }
    if (!entry[h]) entry[h] = { h: 0, p: 0, bSum: 0 };
    entry[h].p++;
    if (hadBuses) {
      entry[h].h++;
      entry[h].bSum = (entry[h].bSum || 0) + Math.max(1, busCount);
    }
  }

  getLatencyMetrics() {
    const now = Date.now();
    this.pollTimestamps = this.pollTimestamps.filter(ts => now - ts <= 10000);
    const reqPerSec = parseFloat((this.pollTimestamps.length / 10).toFixed(2));
    if (this.latencyWindow.length === 0) return { p50: 0, p95: 0, reqPerSec };
    const sorted = [...this.latencyWindow].sort((a, b) => a - b);
    const p50 = Math.round(sorted[Math.floor(sorted.length * 0.5)]);
    const p95 = Math.round(sorted[Math.floor(sorted.length * 0.95)]);
    return { p50, p95, reqPerSec };
  }

  async waitForSlot() {
    while (Date.now() < this.backoffUntil || !this.canMakeRequest()) {
      await new Promise(r => setTimeout(r, 60));
    }
  }

  recordPollAttempt(isTransientErr) {
    const now = Date.now();
    this.pollAttemptHistory.push({ ts: now, isTransientErr: !!isTransientErr });
    const cut = now - 60000;
    while (this.pollAttemptHistory.length > 0 && this.pollAttemptHistory[0].ts < cut) {
      this.pollAttemptHistory.shift();
    }
  }

  adjustConcurrency() {
    const now = Date.now();
    const cut = now - 60000;
    while (this.pollAttemptHistory.length > 0 && this.pollAttemptHistory[0].ts < cut) {
      this.pollAttemptHistory.shift();
    }
    const total = this.pollAttemptHistory.length;
    const errs = this.pollAttemptHistory.filter(x => x.isTransientErr).length;
    const errRate = total >= 10 ? errs / total : 0;
    const { p50 } = this.getLatencyMetrics();
    const littleTarget = p50 > 0
      ? Math.max(this.minConcurrency, Math.min(this.maxConcurrency, Math.ceil(this.currentRate * (p50 / 1000) * 1.3)))
      : this.activeConcurrency;

    if (errRate >= 0.05) {
      const next = Math.max(this.minConcurrency, this.activeConcurrency - 2);
      if (next !== this.activeConcurrency) {
        console.warn(`[BusRadar] Backing off concurrency ${this.activeConcurrency} -> ${next} (errRate=${(errRate * 100).toFixed(1)}%, p50=${p50}ms)`);
        this.activeConcurrency = next;
      }
      this.recentErrorCount = 0;
      return;
    }

    if (errRate < 0.02) {
      if (this.activeConcurrency < littleTarget) {
        this.activeConcurrency = Math.min(this.maxConcurrency, this.activeConcurrency + 1);
        console.log(`[BusRadar] Ramping concurrency -> ${this.activeConcurrency} (littleTarget=${littleTarget}, p50=${p50}ms, errRate=${(errRate * 100).toFixed(1)}%)`);
      } else if (this.activeConcurrency > littleTarget) {
        this.activeConcurrency = Math.max(littleTarget, this.activeConcurrency - 1);
      }
    }
    this.recentErrorCount = 0;
  }

  isRouteOutOfServiceForHour(rid, hour) {
    const hs = this.routeHourlyStats.get(rid)?.[hour];
    if (hs && hs.p >= 4 && (hs.bSum || hs.h || 0) === 0) {
      const rInfo = routeStore.routes.get(rid);
      const deps = rInfo?.routeNo ? gtfsLookup.getScheduledDepartures(rInfo.routeNo) : [];
      if (deps && deps.length > 0) {
        const hasNearbyDep = deps.some(t => {
          const h = parseInt(String(t).split(':')[0], 10);
          return Number.isFinite(h) && Math.abs(h - hour) <= 1;
        });
        if (!hasNearbyDep) return true;
      } else if (hs.p >= 6) {
        return true;
      }
    }
    return false;
  }

  getRouteTargetIntervalSec(rid, hour, now) {
    const meta = this.routeLiveMeta.get(rid);
    const liveCount = meta?.count || 0;
    if (liveCount > 0) {
      return Math.max(25, Math.min(45, 45 - Math.min(15, (liveCount - 1) * 3)));
    }
    if ((this.routeLastHitAt.get(rid) || 0) >= now - 7200000) {
      return 90;
    }
    if (this.isRouteOutOfServiceForHour(rid, hour)) {
      return 1800;
    }
    return 750;
  }

  getNextRouteToPoll(workerId) {
    if (this.activeRoutes.length === 0) {
      this.initAdaptiveQueues();
    }

    const now = Date.now();
    const hour = this.getIstHour();

    // Prune watched poll timestamps (60s window) to enforce <=25% budget share
    const cut60 = now - 60000;
    while (this.watchedPollTimestamps.length > 0 && this.watchedPollTimestamps[0] < cut60) {
      this.watchedPollTimestamps.shift();
    }
    const recentTotalPolls = this.pollTimestamps.filter(ts => ts >= cut60).length || 1;
    const watchedShareOk = this.watchedPollTimestamps.length < Math.max(2, Math.floor(recentTotalPolls * 0.25));

    // Check if any live route is severely overdue (>= 1.5x its target interval)
    let hasUrgentStaleLive = false;
    for (const rid of this.liveRoutes) {
      if (this.inFlightRoutes.has(rid)) continue;
      const last = this.routeLastPolledAt.get(rid) || 0;
      const secSince = last === 0 ? 900 : (now - last) / 1000;
      const target = this.getRouteTargetIntervalSec(rid, hour, now);
      if (secSince >= target * 1.5) {
        hasUrgentStaleLive = true;
        break;
      }
    }

    // 1. Viewport-priority interest routes: capped at <=25% budget and yield to stale live routes
    if (watchedShareOk && !hasUrgentStaleLive && this.watchedRoutesList.length > 0) {
      const limit = Math.min(20, this.watchedRoutesList.length);
      for (let i = 0; i < limit; i++) {
        const rid = this.watchedRoutesList[i];
        if (this.inFlightRoutes.has(rid)) continue;
        const last = this.watchedRouteLastPolled.get(rid) || 0;
        if (now - last >= 15000) {
          this.watchedRouteLastPolled.set(rid, now);
          this.routeLastPolledAt.set(rid, now);
          this.watchedPollTimestamps.push(now);
          return { routeId: rid, isCold: false, isWatched: true };
        }
      }
    }

    // 2. Discovery reserve (~10% of polls, timetable/hourly-aware)
    const forceDiscovery = (this.totalPollCount % 10 === 0);
    // 3. Every 10th poll, check the oldest backed-off route
    const checkBackedOff = (this.totalPollCount % 10 === 5);

    // 4. Adaptive staleness-ratio priority queue: (stalenessRatio * busWeight)
    let bestRid = null;
    let bestScore = -1;
    let fallbackRid = null;
    let oldestLast = Infinity;

    for (let i = 0; i < this.activeRoutes.length; i++) {
      const rid = this.activeRoutes[i];
      if (this.inFlightRoutes.has(rid)) continue;

      const last = this.routeLastPolledAt.get(rid) || 0;
      if (last < oldestLast) {
        oldestLast = last;
        fallbackRid = rid;
      }

      const backoffUntil = this.routeBackoffUntil.get(rid) || 0;
      if (!checkBackedOff && backoffUntil > now) continue;

      const secSince = last === 0 ? 900 : Math.max(1, (now - last) / 1000);
      if (secSince < 12) continue;

      const meta = this.routeLiveMeta.get(rid);
      const liveCount = meta?.count || 0;
      const targetSec = this.getRouteTargetIntervalSec(rid, hour, now);

      if (forceDiscovery) {
        if (liveCount > 0 && secSince < 90) continue;
        if (targetSec >= 1800 && secSince < 1800) continue;
      }

      const stalenessRatio = secSince / targetSec;
      const hs = this.routeHourlyStats.get(rid)?.[hour];
      const expectedBuses = hs && hs.p > 0 ? ((hs.bSum || hs.h) / hs.p) : 0.2;
      const busWeight = liveCount > 0 ? (1 + liveCount * 0.5) : Math.max(0.15, expectedBuses * 0.5);
      const parkedMult = meta?.allParked ? 0.35 : 1.0;
      const score = stalenessRatio * busWeight * parkedMult;

      if (score > bestScore) {
        bestScore = score;
        bestRid = rid;
      }
    }

    const chosen = bestRid !== null ? bestRid : (fallbackRid !== null ? fallbackRid : this.activeRoutes[0]);
    this.routeLastPolledAt.set(chosen, now);
    this.watchedRouteLastPolled.set(chosen, now);
    return { routeId: chosen, isCold: false };
  }

  canMakeRequest() {
    const now = Date.now();
    if (this.circuitState === 'OPEN') {
      return false;
    }
    const istHour = this.getIstHour();
    const isOvernight = istHour >= 23 || istHour < 5;
    const baseCap = Math.min(this.maxReqPerSec, this.effectiveReqPerSec || this.maxReqPerSec);
    const cap = isOvernight ? Math.min(4, baseCap) : baseCap;
    // Prune slots older than 1000ms and enforce strict <= cap req/s without burst overshoot
    while (this.slotTimestamps.length > 0 && now - this.slotTimestamps[0] >= 1000) {
      this.slotTimestamps.shift();
    }
    if (this.slotTimestamps.length >= cap) {
      return false;
    }
    this.slotTimestamps.push(now);
    return true;
  }

  loadRateState() {
    try {
      if (CONFIG.RATE_STATE_FILE && fs.existsSync(CONFIG.RATE_STATE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CONFIG.RATE_STATE_FILE, 'utf8'));
        if (raw && Number.isFinite(raw.lastCleanRate) && raw.lastCleanRate >= 2 && raw.lastCleanRate <= this.maxReqPerSec) {
          this.lastCleanRate = Math.round(raw.lastCleanRate);
          this.currentRate = Math.min(12, this.lastCleanRate);
          this.effectiveReqPerSec = this.currentRate;
          if (raw.lastThrottleAt) this.lastThrottleAt = raw.lastThrottleAt;
          console.log(`[BusRadar] Loaded persisted rate state: lastCleanRate=${this.lastCleanRate} req/s, starting at currentRate=${this.currentRate} req/s.`);
        }
      }
    } catch {}
  }

  saveRateState() {
    try {
      if (CONFIG.RATE_STATE_FILE) {
        fs.promises.writeFile(CONFIG.RATE_STATE_FILE, JSON.stringify({
          lastCleanRate: this.lastCleanRate,
          currentRate: this.currentRate,
          lastThrottleAt: this.lastThrottleAt,
          updatedAt: new Date().toISOString()
        })).catch(() => {});
      }
    } catch {}
  }

  setAdaptiveRate(newRate, reason) {
    const clamped = Math.max(2, Math.min(this.maxReqPerSec, Math.round(newRate)));
    const prev = this.currentRate;
    this.currentRate = clamped;
    this.effectiveReqPerSec = clamped;
    if (prev !== clamped) {
      console.log(`[BusRadar] RATE CHANGE: ${prev} -> ${clamped} req/s (${reason})`);
    }
    this.saveRateState();
  }

  evaluateAdaptiveRate() {
    const now = Date.now();
    if (this.circuitState !== 'CLOSED') return;
    if (now < this.rateHoldUntil) return;
    if (now - this.lastRateStepAt < 20 * 60 * 1000) return;

    const live10m = this.outcomeHistory.filter(o => o.hadLiveRecently);
    const emptyShare10m = live10m.length ? (live10m.filter(o => o.isEmpty).length / live10m.length) : 0;
    if (emptyShare10m === 0 && !this.trunkEmptySinceLastStep) {
      this.lastCleanRate = this.currentRate;
      if (this.currentRate < this.maxReqPerSec) {
        this.setAdaptiveRate(Math.min(this.maxReqPerSec, this.currentRate + 2), '20m clean window (emptyShare10m=0, no trunk Data not found)');
      } else {
        this.saveRateState();
      }
    }
    this.lastRateStepAt = now;
    this.trunkEmptySinceLastStep = false;
  }

  recordCircuitOutcome(routeId, details, count) {
    const now = Date.now();
    const isEmpty = count === 0 && (details?.issuccess === false || details?.msg === 'Data not found');
    const meta = this.routeLiveMeta.get(routeId);
    const hadLiveRecently = Boolean(meta && (now - (meta.lastSeenAt || 0)) <= 300000);
    const isTrunk = Boolean(meta && meta.count >= 5);

    this.outcomeHistory.push({ ts: now, isEmpty, hadLiveRecently });
    const cutoff10m = now - 600000;
    while (this.outcomeHistory.length > 0 && this.outcomeHistory[0].ts < cutoff10m) {
      this.outcomeHistory.shift();
    }
    this.recentOutcomes.push({ isEmpty, hadLiveRecently });
    if (this.recentOutcomes.length > 100) this.recentOutcomes.shift();

    if (isTrunk) {
      if (isEmpty) {
        this.consecutiveTrunkEmpty++;
        this.trunkEmptySinceLastStep = true;
      } else {
        this.consecutiveTrunkEmpty = 0;
      }
    }

    if (this.circuitState === 'HALF_OPEN') {
      if (count > 0) {
        this.setAdaptiveRate(this.lastCleanRate, 'circuit half-open probe succeeded');
        this.circuitState = 'CLOSED';
        this.circuitBackoffIdx = 0;
        this.outageSinceTs = null;
        this.consecutiveTrunkEmpty = 0;
        this.recentOutcomes = [];
      } else {
        const stepsMs = [60000, 120000, 300000, 600000, 1200000];
        this.circuitBackoffIdx = Math.min(stepsMs.length - 1, this.circuitBackoffIdx + 1);
        const waitMs = stepsMs[this.circuitBackoffIdx];
        this.circuitState = 'OPEN';
        this.backoffUntil = now + waitMs;
        console.warn(`[BusRadar] CIRCUIT OPEN (probe empty): backing off for ${Math.round(waitMs / 60000)} min.`);
      }
      return;
    }

    const live1m = this.outcomeHistory.filter(o => (now - o.ts <= 60000) && o.hadLiveRecently);
    const emptyShare1mLive = live1m.length >= 20 ? (live1m.filter(o => o.isEmpty).length / live1m.length) : 0;

    const recentLive = this.recentOutcomes.filter(o => o.hadLiveRecently);
    const emptyLiveShare = recentLive.length >= 20 ? (recentLive.filter(o => o.isEmpty).length / recentLive.length) : 0;

    if (this.circuitState === 'CLOSED' && (emptyLiveShare > 0.5 || this.consecutiveTrunkEmpty >= 5)) {
      const stepsMs = [60000, 120000, 300000, 600000, 1200000];
      const waitMs = stepsMs[this.circuitBackoffIdx];
      this.circuitState = 'OPEN';
      this.backoffUntil = now + waitMs;
      this.lastThrottleAt = new Date(now).toISOString();
      this.rateHoldUntil = now + 3600000;
      if (this.currentRate <= this.lastCleanRate && this.lastCleanRate > 6) {
        this.lastCleanRate = Math.max(6, this.lastCleanRate - 2);
      }
      this.setAdaptiveRate(this.lastCleanRate, `circuit tripped (emptyLiveShare=${Math.round(emptyLiveShare * 100)}%, consecTrunkEmpty=${this.consecutiveTrunkEmpty}); holding for 60m`);
      if (!this.outageSinceTs) this.outageSinceTs = now;
      console.warn(`[BusRadar] CIRCUIT OPEN: emptyLiveShare=${Math.round(emptyLiveShare * 100)}%, consecTrunkEmpty=${this.consecutiveTrunkEmpty}. Pausing all polling for ${Math.round(waitMs / 60000)} min.`);
    } else if (this.circuitState === 'CLOSED' && emptyShare1mLive > 0.03 && now >= this.rateHoldUntil) {
      this.lastThrottleAt = new Date(now).toISOString();
      this.rateHoldUntil = now + 3600000;
      if (this.currentRate <= this.lastCleanRate && this.lastCleanRate > 6) {
        this.lastCleanRate = Math.max(6, this.lastCleanRate - 2);
      }
      this.setAdaptiveRate(this.lastCleanRate, `emptyShare1m=${(emptyShare1mLive * 100).toFixed(1)}% > 3%; holding for 60m`);
    }
  }

  async workerLoop(workerId) {
    while (this.isPolling) {
      if (workerId >= this.activeConcurrency) {
        await new Promise(r => setTimeout(r, 400));
        continue;
      }
      if (this.circuitState === 'OPEN') {
        if (Date.now() >= this.backoffUntil && workerId === 0) {
          this.circuitState = 'HALF_OPEN';
          console.log('[BusRadar] CIRCUIT HALF_OPEN: probing upstream with 1 request...');
        } else {
          await new Promise(r => setTimeout(r, 500));
          continue;
        }
      }
      if (this.circuitState === 'HALF_OPEN' && workerId !== 0) {
        await new Promise(r => setTimeout(r, 500));
        continue;
      }
      if (Date.now() < this.backoffUntil || !this.canMakeRequest()) {
        await new Promise(r => setTimeout(r, 120));
        continue;
      }

      const task = this.circuitState === 'HALF_OPEN'
        ? { routeId: 1066, isCold: false } // Probe known trunk route 500-D
        : this.getNextRouteToPoll(workerId);
      if (!task || !task.routeId) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }

      const { routeId, isCold } = task;
      const t0 = performance.now();
      this.inFlightRoutes.add(routeId);
      this.totalPollCount++;

      try {
        const details = await bmtc.getRouteDetails(routeId, 0, this.circuitState === 'HALF_OPEN' ? 0 : 1);
        this.funnel.polledRoutes.add(routeId);
        if (details?.issuccess === false || details?.msg === 'Data not found') {
          this.funnel.dataNotFoundRoutes.add(routeId);
        } else {
          this.funnel.successRoutes.add(routeId);
        }
        const dtMs = performance.now() - t0;
        this.latencyWindow.push(dtMs);
        if (this.latencyWindow.length > 120) this.latencyWindow.shift();
        this.pollTimestamps.push(Date.now());

        if (details?.issuccess === false || (details?.responsecode && details.responsecode !== 200)) {
          this.errorPayloadsCount++;
        }
        const upStops = details?.up?.data || [];
        const downStops = details?.down?.data || [];
        if (upStops.length || downStops.length) {
          const existingRs = routeStore.routeStops.get(routeId);
          if (!existingRs || (!existingRs.up?.[0]?.name && !existingRs.down?.[0]?.name)) {
            routeStore.indexRouteStops(routeId, upStops, downStops);
          }
        }
        const count = await this.extractBusesFromRouteDetails(routeId, details);
        this.recordPollAttempt(false);
        if (count === 0) this.emptyResponsesCount++;
        this.recordCircuitOutcome(routeId, details, count);
        const prevPolledAt = this.routeLastPolledAt.get(routeId);
        const pollNow = Date.now();
        this.routeLastPolledAt.set(routeId, pollNow);
        if (prevPolledAt && count > 0) {
          const ivSec = Math.round((pollNow - prevPolledAt) / 1000);
          if (ivSec >= 1 && ivSec <= 600) {
            this.routePollIntervals.push(ivSec);
            if (this.routePollIntervals.length > 1000) this.routePollIntervals.shift();
          }
        }
        this.recordRouteHourlyPoll(routeId, count > 0, count);
        this.lastSuccessfulPoll = pollNow;
        priorityLane.notifyMainPolled(routeId, details);

        if (count > 0) {
          this.liveRoutes.add(routeId);
          this.routeLastHitAt.set(routeId, pollNow);
          this.routeBackoffUntil.delete(routeId);
          this.routeMissCount.set(routeId, 0);
        } else {
          // Never drop/backoff a route if it still has any live bus in this.buses
          let hasLiveBus = false;
          for (const b of this.buses.values()) {
            if (b.routeParentId === routeId && (pollNow - (b.fixTs || b.lastSeen)) <= 150000) {
              hasLiveBus = true;
              break;
            }
          }
          if (!hasLiveBus) {
            this.liveRoutes.delete(routeId);
            const misses = (this.routeMissCount.get(routeId) || 0) + 1;
            this.routeMissCount.set(routeId, misses);
            const hitLastHour = (this.routeLastHitAt.get(routeId) || 0) >= pollNow - 3600000;
            if (hitLastHour) {
              // No back-off for routes active in the last 60 minutes until 5 empty replies in a row
              if (misses >= 5) {
                this.cooldown60sRoutes.add(routeId);
                this.routeBackoffUntil.set(routeId, pollNow + 60000);
              }
            } else if (details?.issuccess === false || details?.msg === 'Data not found' || misses >= 1) {
              this.routeBackoffUntil.set(routeId, pollNow + 180000);
            }
          }
        }
      } catch (err) {
        this.funnel.polledRoutes.add(routeId);
        this.funnel.failedRoutes.add(routeId);
        this.errorCount++;
        this.recentErrorCount++;
        const msg = String(err?.message || '');
        const isTransient = msg.includes('429') || msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('504') || err?.name === 'AbortError' || msg.toLowerCase().includes('timeout');
        this.recordPollAttempt(isTransient);
        if (msg.includes('429')) this.httpStatusCounts.s429++;
        if (msg.includes('403')) this.httpStatusCounts.s403++;
        if (msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('504')) this.httpStatusCounts.s5xx++;
        if (msg.includes('429')) {
          this.backoffUntil = Date.now() + 2500;
        }
        await new Promise(r => setTimeout(r, 600));
      } finally {
        this.inFlightRoutes.delete(routeId);
      }

      const jitter = 45 + Math.floor(Math.random() * 75);
      await new Promise(r => setTimeout(r, jitter));
    }
  }

  async extractBusesFromRouteDetails(routeParentId, details) {
    if (!details) return 0;
    const now = Date.now();
    let busesFoundOnRoute = 0;

    const routeInfo = routeStore.getRoute(routeParentId);
    const defaultRouteNo = routeInfo ? routeInfo.routeNo : '';

    const upRouteId = (details.up?.data?.[0]?.routeid) ? Number(details.up.data[0].routeid) : 0;
    const downRouteId = (details.down?.data?.[0]?.routeid) ? Number(details.down.data[0].routeid) : 0;
    if (upRouteId || downRouteId) {
      routePathService.registerRouteDirections(routeParentId, upRouteId, downRouteId);
    }

    const upStopsCoords = (details.up?.data || []).map(s => [parseFloat(s.centerlat), parseFloat(s.centerlong)]).filter(([lat, lng]) => !isNaN(lat) && !isNaN(lng));
    const downStopsCoords = (details.down?.data || []).map(s => [parseFloat(s.centerlat), parseFloat(s.centerlong)]).filter(([lat, lng]) => !isNaN(lat) && !isNaN(lng));
    const isPriorityRoute = priorityLane.getActiveRouteIds().includes(Number(routeParentId)) || this.watchedRoutesSet.has(routeParentId);
    const cachedPaths = routePathService.parentGeomCache.get(`v2:parent:${Number(routeParentId)}`);
    const hasCachedGeom = Boolean(cachedPaths);
    const hasDirShape = (upRouteId && routePathService.dirPathCache.has(`v2:dir:${upRouteId}`)) || (downRouteId && routePathService.dirPathCache.has(`v2:dir:${downRouteId}`));
    const shouldProject = hasCachedGeom || hasDirShape || upStopsCoords.length >= 2 || downStopsCoords.length >= 2 || isPriorityRoute;

    const processVehicles = async (list, direction = 'UP') => {
      if (!Array.isArray(list)) return;
      const targetRouteId = (direction === 'DOWN') ? downRouteId : upRouteId;
      const targetFallbackCoords = (direction === 'DOWN') ? downStopsCoords : upStopsCoords;
      let sliceStart = performance.now();

      for (const item of list) {
        if (performance.now() - sliceStart > 5) {
          await new Promise(r => setImmediate(r));
          sliceStart = performance.now();
        }
        if (direction === 'DOWN') this.funnel.rawDownSum++;
        else this.funnel.rawUpSum++;

        const id = Number(item.vehicleid || item.vehicleId);
        if (!id) {
          this.funnel.drops.noId++;
          continue;
        }
        this.funnel.rawDistinctIds.add(id);
        const rawPlate = String(item.vehiclenumber || item.busno || item.vehicle_no || item.vehicleregno || '').trim().toUpperCase();
        if (rawPlate) {
          this.funnel.rawDistinctPlates.add(rawPlate);
          let pr = this.funnel.plateRoutes.get(rawPlate);
          if (!pr) { pr = new Set(); this.funnel.plateRoutes.set(rawPlate, pr); }
          pr.add(routeParentId);
        }

        const rawLat = parseFloat(item.centerlat || item.centerLat || item.currlatitude || item.latitude);
        const rawLng = parseFloat(item.centerlong || item.centerLong || item.currlongitude || item.longitude);
        if (isNaN(rawLat) || isNaN(rawLng) || rawLat === 0 || rawLng === 0) {
          this.decisionCounts.invalidCoords++;
          this.funnel.drops.invalidCoords++;
          continue;
        }
        // Karnataka bounding box
        if (rawLat < 11.5 || rawLat > 18.5 || rawLng < 74.0 || rawLng > 78.6) {
          this.decisionCounts.invalidCoords++;
          this.funnel.drops.invalidCoords++;
          continue;
        }

        const rawTs = item.lastrefreshon || item.gpstime || item.packet_time || item.calltime || item.lastupdated || item.time || item.recorded_time;
        const existing = this.buses.get(id);

        // CPU fast-path BEFORE parseBmtcTimestamp & classifyBusType when fix & position unchanged
        if (existing && !existing.isCachedFallback && existing.routeParentId === routeParentId && rawTs && rawTs === existing.rawTs &&
            Math.abs(rawLat - existing.rawLat) < 0.00002 && Math.abs(rawLng - existing.rawLng) < 0.00002) {
          existing.lastSeen = now;
          existing.ageAtPollSec = Math.max(0, Math.round((now - existing.fixTs) / 1000));
          this.decisionCounts.fastPath++;
          busesFoundOnRoute++;
          continue;
        }

        const plate = String(item.vehiclenumber || item.busno || item.vehicle_no || item.vehicleregno || `BMTC-${id}`).trim();
        const rawHeading = parseInt(item.heading || 0, 10);
        const rawSpeed = Math.max(0, parseInt(item.speed || item.currentspeed || 0, 10));
        const serviceType = item.servicetype || item.serviceType || item.webservicetype || '';
        const serviceTypeId = item.servicetypeid || item.serviceTypeId || 0;
        const routeNo = item.routeno || defaultRouteNo;
        const typeClassification = (existing && existing.routeParentId === routeParentId && existing.serviceTypeId === Number(serviceTypeId || 0) && existing.typeCode)
          ? { code: existing.typeCode, name: existing.typeName, typeCode: existing.typeClass, subFamily: existing.subFamily, source: existing.classSource, isExpress: existing.isExpress, isAC: existing.isAC, isFeeder: existing.isFeeder, isStandard: existing.isStandard }
          : classifyBusType(serviceType, routeNo, plate, serviceTypeId);

        const nextStop = item.nextstop || item.nextStop || item.currentstop || '';
        const eta = item.eta || item.sch_arrivaltime || '';

        // Extract upstream fix timestamp (BMTC uses lastrefreshon: "DD-MM-YYYY HH:MM:SS" IST)
        let fixTs = now;
        if (rawTs) {
          const parsed = parseBmtcTimestamp(rawTs);
          if (!isNaN(parsed) && parsed > 0) {
            fixTs = parsed;
          }
        }

        // Stale-fix protection: ignore older fixTs completely, only refresh lastSeen
        if (existing && !existing.isCachedFallback && fixTs < existing.fixTs) {
          existing.lastSeen = now;
          this.decisionCounts.notNewer++;
          busesFoundOnRoute++;
          continue;
        }

        const movedFromExisting = existing ? haversineMeters(existing.rawLat, existing.rawLng, rawLat, rawLng) : 999;

        // Fast path: identical upstream fix & position -> skip 5 polyline projections + object allocation
        if (existing && !existing.isCachedFallback && existing.routeParentId === routeParentId && fixTs <= existing.fixTs && movedFromExisting < 2) {
          existing.lastSeen = now;
          existing.ageAtPollSec = Math.max(0, Math.round((now - existing.fixTs) / 1000));
          busesFoundOnRoute++;
          continue;
        }

        const stationarySince = (existing && movedFromExisting < 15) ? (existing.stationarySince || now) : now;
        const nearTerminal = targetFallbackCoords.length >= 2 && (
          haversineMeters(rawLat, rawLng, targetFallbackCoords[0][0], targetFallbackCoords[0][1]) < 250 ||
          haversineMeters(rawLat, rawLng, targetFallbackCoords[targetFallbackCoords.length - 1][0], targetFallbackCoords[targetFallbackCoords.length - 1][1]) < 250
        );

        const prevS = (existing && existing.routeParentId === routeParentId) ? existing.s : null;
        const fixHist = existing && existing.routeParentId === routeParentId && Array.isArray(existing.fixHist)
          ? existing.fixHist.slice(-2)
          : [];
        if (fixHist.length === 0 || fixTs > fixHist[fixHist.length - 1].ts) {
          fixHist.push({ lat: rawLat, lng: rawLng, ts: fixTs });
        }

        // Movement-validated per-bus direction over recent fixes (60-120s) with hysteresis & terminus turnaround
        let validatedDir = existing && existing.routeParentId === routeParentId ? existing.direction : direction;
        let dirLockedByMovement = existing && existing.routeParentId === routeParentId ? !!existing.dirLockedByMovement : false;
        let dirUnclear = false;
        if (cachedPaths?.upPath && cachedPaths?.downPath && fixHist.length >= 2 && movedFromExisting >= 10) {
          const firstF = fixHist[0];
          const lastF = fixHist[fixHist.length - 1];
          const netDispM = haversineMeters(firstF.lat, firstF.lng, lastF.lat, lastF.lng);
          const upFirst = routePathService.projectToCorridor(cachedPaths.upPath, firstF.lat, firstF.lng, null);
          const upLast = routePathService.projectToCorridor(cachedPaths.upPath, lastF.lat, lastF.lng, null);
          const dnFirst = routePathService.projectToCorridor(cachedPaths.downPath, firstF.lat, firstF.lng, null);
          const dnLast = routePathService.projectToCorridor(cachedPaths.downPath, lastF.lat, lastF.lng, null);
          const upProg = (upFirst && upLast) ? (upLast.s - upFirst.s) : 0;
          const dnProg = (dnFirst && dnLast) ? (dnLast.s - dnFirst.s) : 0;
          const upPerp = upLast ? upLast.perpDist : 999;
          const dnPerp = dnLast ? dnLast.perpDist : 999;

          const nearUpEnd = validatedDir === 'UP' && existing && existing.s >= (cachedPaths.upPath.totalDist - 350);
          const nearDnEnd = validatedDir === 'DOWN' && existing && existing.s >= (cachedPaths.downPath.totalDist - 350);

          if (nearUpEnd && dnPerp <= 60 && dnProg >= 50) {
            validatedDir = 'DOWN';
            dirLockedByMovement = true;
          } else if (nearDnEnd && upPerp <= 60 && upProg >= 50) {
            validatedDir = 'UP';
            dirLockedByMovement = true;
          } else if (fixHist.length >= 3 && netDispM >= 80) {
            if (upPerp <= 60 && upProg >= 50 && dnProg <= -20) {
              validatedDir = 'UP';
              dirLockedByMovement = true;
            } else if (dnPerp <= 60 && dnProg >= 50 && upProg <= -20) {
              validatedDir = 'DOWN';
              dirLockedByMovement = true;
            } else if (upPerp > 60 && dnPerp > 60) {
              dirUnclear = true;
            }
          } else if (upPerp > 60 && dnPerp > 60) {
            dirUnclear = true;
          }
        }

        // Project onto route polyline whenever cached or in viewer interest set (reuse if moved < 3m)
        const canReuseSnap = existing && existing.isSnapped && existing.routeParentId === routeParentId && existing.direction === validatedDir && movedFromExisting < 3;
        let projection = canReuseSnap
          ? {
              isSnapped: true,
              isVerified: existing.isVerified,
              isOffRoute: existing.isOffRoute,
              lat: existing.lat,
              lng: existing.lng,
              heading: existing.heading,
              direction: existing.direction,
              s: existing.s,
              perpDist: existing.perpDist || 0,
              lookahead: existing.lookahead || []
            }
          : (shouldProject
              ? await routePathService.projectBus({
                  routeParentId,
                  routeId: targetRouteId,
                  direction: validatedDir,
                  lat: rawLat,
                  lng: rawLng,
                  prevDist: (existing && existing.routeParentId === routeParentId && existing.direction === validatedDir) ? prevS : null,
                  rawHeading: isNaN(rawHeading) ? 0 : rawHeading,
                  fallbackCoords: targetFallbackCoords
                })
              : {
                  isSnapped: false,
                  isVerified: false,
                  isOffRoute: true,
                  lat: rawLat,
                  lng: rawLng,
                  heading: isNaN(rawHeading) ? 0 : rawHeading,
                  direction,
                  s: 0,
                  perpDist: 0,
                  lookahead: []
                });

        // Detour detection: >= 2 consecutive fixes > 60m from route polyline -> tag "Detour" and drop polyline prior;
        // automatically rejoin when a fix returns within <= 60m.
        const isOffRouteNow = !projection.isSnapped || projection.perpDist > 60;
        const isNewFix = !existing || existing.isCachedFallback || fixTs > existing.fixTs;
        const consecutiveOffRouteFixes = isOffRouteNow
          ? ((existing?.consecutiveOffRouteFixes || 0) + (isNewFix ? 1 : 0))
          : 0;
        const isDetour = consecutiveOffRouteFixes >= 2 || (Boolean(existing?.isDetour) && isOffRouteNow);
        const useRoutePrior = !isDetour && Boolean(cachedPaths);

        // Road matching against local OSM Bengaluru road graph (skip if already <=15m of route polyline)
        let roadMatch = existing?.lastRoadMatch || null;
        const alreadyOnPolyline = projection.isSnapped && projection.perpDist <= 15 && !isDetour;
        if (alreadyOnPolyline) {
          roadMatch = null;
        } else if (roadMatcher.loaded && (isNewFix || !roadMatch)) {
          const prevF = fixHist.length >= 2 ? fixHist[fixHist.length - 2] : null;
          const currF = fixHist[fixHist.length - 1];
          let priorFn = null;
          if (useRoutePrior) {
            const pPath = (validatedDir === 'DOWN' ? cachedPaths.downPath : cachedPaths.upPath) || cachedPaths.upPath;
            if (pPath) {
              priorFn = (la, ln) => routePathService.projectToCorridor(pPath, la, ln, null)?.perpDist ?? 999;
            }
          }
          roadMatch = roadMatcher.matchFixPair({
            busId: id,
            prevFix: prevF ? { lat: prevF.lat, lng: prevF.lng, ts: prevF.ts } : null,
            currFix: { lat: currF.lat, lng: currF.lng, ts: currF.ts },
            routePriorCheck: priorFn
          });
        }

        // Live fixes are the truth: prefer OSM road-matched position, else route-snapped, else raw GPS
        const finalLat = (roadMatch && roadMatch.roadDistM <= 85 && roadMatch.snapLat) ? roadMatch.snapLat : projection.lat;
        const finalLng = (roadMatch && roadMatch.roadDistM <= 85 && roadMatch.snapLng) ? roadMatch.snapLng : projection.lng;
        let matchedPath = null;
        if (roadMatch?.matched && Array.isArray(roadMatch.pathCoords) && roadMatch.pathCoords.length >= 2) {
          const pts = roadMatch.pathCoords;
          if (pts.length <= 24) {
            matchedPath = pts;
          } else {
            matchedPath = [pts[0]];
            const step = (pts.length - 1) / 22;
            for (let k = 1; k < 22; k++) matchedPath.push(pts[Math.round(k * step)]);
            matchedPath.push(pts[pts.length - 1]);
          }
        }

        // Noise rule: reject single-fix teleport (> 108 km/h = 30 m/s, or > 800 m in < 25 s),
        // but if 2 consecutive fixes agree with each other, accept as respawn
        let isRespawnJump = false;
        if (existing && !existing.isCachedFallback && fixTs > existing.fixTs) {
          const dtFixSec = (fixTs - existing.fixTs) / 1000;
          const jumpM = haversineMeters(existing.rawLat, existing.rawLng, rawLat, rawLng);
          if ((dtFixSec > 0 && jumpM / dtFixSec > 30) || (jumpM > 800 && dtFixSec < 25)) {
            const pj = existing.pendingJump;
            const pjDt = pj ? Math.max(1, (fixTs - pj.ts) / 1000) : 0;
            const pjDist = pj ? haversineMeters(pj.lat, pj.lng, rawLat, rawLng) : Infinity;
            if (pj && fixTs > pj.ts && (pjDist <= 500 || pjDist / pjDt <= 30)) {
              existing.pendingJump = null;
              isRespawnJump = true;
            } else {
              existing.pendingJump = { lat: rawLat, lng: rawLng, ts: fixTs };
              existing.lastSeen = now;
              this.funnel.drops.noiseJump++;
              continue;
            }
          } else {
            existing.pendingJump = null;
          }
        }

        // Track route changes immediately without dropping fixes
        if (existing && !existing.isCachedFallback && existing.routeParentId !== routeParentId) {
          this.multiRouteVehicles.add(id);
          this.candidateDecisions.newerFix++;
        }

        // Derive genuine speed (m/s) from consecutive fix deltas
        let speedMs = rawSpeed > 0 ? parseFloat(((rawSpeed * 1000) / 3600).toFixed(2)) : 0;
        if (rawSpeed === 0 && existing && !existing.isCachedFallback && existing.routeParentId === routeParentId && fixTs > existing.fixTs) {
          const dtFixSec = (fixTs - existing.fixTs) / 1000;
          if (dtFixSec >= 3 && dtFixSec <= 120) {
            let deltaDist = 0;
            if (projection.isSnapped && existing.isSnapped && existing.direction === projection.direction && projection.s >= existing.s) {
              deltaDist = projection.s - existing.s;
            } else {
              deltaDist = haversineMeters(existing.rawLat, existing.rawLng, rawLat, rawLng);
            }
            if (deltaDist >= 4 && deltaDist < 1800) {
              const observedMs = Math.min(22, deltaDist / dtFixSec);
              speedMs = existing.speedMs > 0
                ? parseFloat((0.6 * observedMs + 0.4 * existing.speedMs).toFixed(2))
                : parseFloat(observedMs.toFixed(2));
            } else if (deltaDist < 4 && dtFixSec >= 10) {
              speedMs = 0;
            } else {
              speedMs = existing.speedMs || 0;
            }
          } else if (existing.speedMs > 0) {
            speedMs = existing.speedMs;
          }
        } else if (rawSpeed === 0 && existing && !existing.isCachedFallback && existing.routeParentId === routeParentId && fixTs === existing.fixTs) {
          speedMs = existing.speedMs || 0;
        }

        const speed = Math.round(speedMs * 3.6);

        let unverifiedReason = null;
        if (!projection.isVerified) {
          if (projection.unverifiedReason) unverifiedReason = projection.unverifiedReason;
          else if (projection.perpDist >= 999 && !projection.isSnapped && projection.s === 0 && projection.perpDist === 999) unverifiedReason = 'missing_geometry';
          else if (now - fixTs > 90000) unverifiedReason = 'stale_fix';
          else if (projection.perpDist > 5000) unverifiedReason = 'at_depot_terminal';
          else unverifiedReason = 'distance_gt_50m';
        }
        const missingGeom = unverifiedReason === 'missing_geometry';
        if (missingGeom) dirUnclear = true;

        let resolvedNextStop = String(nextStop || '').trim();
        if (!resolvedNextStop) {
          const rs = routeStore.routeStops.get(routeParentId);
          const dirStops = (projection.direction === 'DOWN' ? rs?.down : rs?.up) || rs?.up || rs?.down;
          if (Array.isArray(dirStops) && dirStops.length > 0) {
            let bestIdx = -1;
            let bestD = Infinity;
            for (let si = 0; si < dirStops.length; si++) {
              const st = dirStops[si];
              const d = haversineMeters(projection.lat, projection.lng, st.lat, st.lng);
              if (d < bestD) {
                bestD = d;
                bestIdx = si;
              }
            }
            if (bestIdx !== -1) {
              const nextIdx = (bestD < 40 && bestIdx < dirStops.length - 1) ? bestIdx + 1 : bestIdx;
              resolvedNextStop = dirStops[nextIdx]?.name || existing?.nextStop || '';
            }
          }
        }

        const finalHeading = (speedMs >= 0.5 && roadMatch?.heading != null)
          ? roadMatch.heading
          : (speedMs < 0.5 && existing?.heading != null ? existing.heading : projection.heading);

        const busRecord = {
          id,
          plate,
          route: routeNo,
          routeParentId,
          routeId: targetRouteId,
          direction: projection.direction,
          lat: finalLat,
          lng: finalLng,
          rawLat,
          rawLng,
          heading: finalHeading,
          speed,
          speedMs,
          typeCode: typeClassification.code,
          typeName: typeClassification.name,
          typeClass: typeClassification.typeCode, // 'standard' | 'ac' | 'express' | 'feeder'
          subFamily: typeClassification.subFamily || 'std',
          classSource: typeClassification.source, // 'upstream' | 'heuristic'
          serviceType: String(serviceType || ''),
          serviceTypeId: Number(serviceTypeId || 0),
          stationarySince,
          nearTerminal,
          isExpress: typeClassification.isExpress ? 1 : 0,
          isAC: typeClassification.isAC ? 1 : 0,
          isFeeder: typeClassification.isFeeder ? 1 : 0,
          isStandard: typeClassification.isStandard ? 1 : 0,
          nextStop: resolvedNextStop,
          eta: String(eta).trim(),
          isVerified: projection.isVerified,
          unverifiedReason,
          isOffRoute: missingGeom ? false : projection.isOffRoute,
          isDetour,
          consecutiveOffRouteFixes,
          lowConfidence: Boolean(roadMatch?.lowConfidence),
          matchedPath,
          roadDistM: roadMatch?.roadDistM ?? 999,
          lastRoadMatch: roadMatch ? { matched: roadMatch.matched, lowConfidence: roadMatch.lowConfidence, roadDistM: roadMatch.roadDistM, heading: roadMatch.heading, snapLat: roadMatch.snapLat, snapLng: roadMatch.snapLng } : null,
          isSnapped: projection.isSnapped || Boolean(roadMatch?.matched),
          isRunning: item.tripposition === 1 || item.stopCoveredStatus === 1,
          tripposition: item.tripposition !== undefined ? Number(item.tripposition) : 1,
          isOnDuty: item.tripposition === undefined || item.tripposition === null ? true : Number(item.tripposition) === 1,
          ageAtPollSec: Math.max(0, Math.round((now - fixTs) / 1000)),
          s: Math.round(projection.s),
          perpDist: Math.round(projection.perpDist),
          lookahead: projection.lookahead,
          fixTs,
          rawTs: rawTs || '',
          fixHist,
          dirLockedByMovement,
          dirUnclear,
          isCachedFallback: false,
          lastSeen: now
        };

        this.buses.set(id, busRecord);
        this.decisionCounts.accepted++;
        if (isNewFix) {
          this.newFixTimestamps.push(now);
        }
        busesFoundOnRoute++;
      }
    };

    if (details.up) {
      if (details.up.mapData) await processVehicles(details.up.mapData, 'UP');
      if (details.up.data) {
        for (const stop of details.up.data) {
          if (stop.vehicleDetails) await processVehicles(stop.vehicleDetails, 'UP');
        }
      }
    }

    if (details.down) {
      if (details.down.mapData) await processVehicles(details.down.mapData, 'DOWN');
      if (details.down.data) {
        for (const stop of details.down.data) {
          if (stop.vehicleDetails) await processVehicles(stop.vehicleDetails, 'DOWN');
        }
      }
    }

    if (busesFoundOnRoute > 0) {
      this.cachedCompactResponse = null;
      let allParked = true;
      let maxAgeSec = 0;
      for (const b of this.buses.values()) {
        if (b.routeParentId === routeParentId && (now - (b.fixTs || b.lastSeen)) <= 300000) {
          if ((now - (b.stationarySince || now)) < 60000 && (b.speed || 0) >= 2) allParked = false;
          const a = Math.round((now - (b.fixTs || b.lastSeen)) / 1000);
          if (a > maxAgeSec) maxAgeSec = a;
        }
      }
      this.routeLiveMeta.set(routeParentId, { count: busesFoundOnRoute, allParked, maxAgeSec, lastSeenAt: now });
    }
    return busesFoundOnRoute;
  }

  cleanupStaleBuses() {
    const now = Date.now();
    let removed = 0;

    for (const [id, bus] of this.buses.entries()) {
      // Retain up to 1 hour (3600s) in store
      const seenAgeMs = now - (bus.lastSeen || bus.fixTs);
      if (seenAgeMs > 3600000) {
        this.buses.delete(id);
        this.droppedBusIds.add(id);
        this.funnel.cleanupDropped++;
        removed++;
      }
    }
    if (removed > 0) {
      this.cachedCompactResponse = null;
    }
  }

  getBusById(id) {
    const bus = this.buses.get(Number(id));
    if (!bus) return null;
    return {
      ...bus,
      ageSec: Math.floor((Date.now() - bus.lastSeen) / 1000)
    };
  }

  getBusesForRoute(routeParentId) {
    const pid = Number(routeParentId);
    const result = [];
    const now = Date.now();
    for (const bus of this.buses.values()) {
      if (bus.routeParentId === pid) {
        result.push({
          ...bus,
          ageSec: Math.floor((now - bus.lastSeen) / 1000)
        });
      }
    }
    return result;
  }

  /**
   * Returns top busiest routes by active bus count
   */
  getBusiestRoutes(limit = 8) {
    const counts = new Map();
    for (const b of this.buses.values()) {
      const pid = b.routeParentId;
      if (!counts.has(pid)) {
        counts.set(pid, { routeParentId: pid, routeNo: b.route, busCount: 0 });
      }
      counts.get(pid).busCount++;
    }

    return Array.from(counts.values())
      .sort((a, b) => b.busCount - a.busCount)
      .slice(0, limit);
  }

  /**
   * Generates compact wire format supporting ?since= and ?bbox=
   */
  getCompactBuses(since = null, bbox = null, selectedRoute = null) {
    const now = Date.now();
    this.lastViewerPollAt = now;
    const uptimeSec = Math.floor((now - this.bootTime) / 1000);
    const sinceTs = since ? parseInt(since, 10) : 0;
    const selRouteStr = selectedRoute ? String(selectedRoute).trim() : '';

    let minLng = -180, minLat = -90, maxLng = 180, maxLat = 90;
    let hasBbox = false;
    let marginLng = 0, marginLat = 0;
    if (bbox && typeof bbox === 'string') {
      const parts = bbox.split(',').map(Number);
      if (parts.length === 4 && !parts.some(isNaN)) {
        [minLng, minLat, maxLng, maxLat] = parts;
        hasBbox = true;
        marginLng = Math.max(0.015, (maxLng - minLng) * 0.12);
        marginLat = Math.max(0.015, (maxLat - minLat) * 0.12);
        this.recordViewerBbox(minLng, minLat, maxLng, maxLat);
      }
    }

    // Cached response check only for full-fleet (no since, no bbox, no selectedRoute)
    if (!sinceTs && !hasBbox && !selRouteStr && this.cachedCompactResponse && (now - this.cachedResponseTime < 3000)) {
      return this.cachedCompactResponse;
    }

    const busesArray = [];
    let standardCount = 0;
    let acCount = 0;
    let expressCount = 0;
    let feederCount = 0;
    let inViewCount = 0;
    let unverifiedCount = 0;
    let maxBusLastSeen = 0;
    let liveCount = 0;
    let cachedCount = 0;
    const seenPlates = new Set();

    const subCounts = { all: 0, exp: 0, ring: 0, g: 0, kbs: 0 };
    const rpSorted = this.routePollIntervals.length ? [...this.routePollIntervals].sort((a, b) => a - b) : [];
    const rp95 = rpSorted.length ? rpSorted[Math.min(rpSorted.length - 1, Math.floor(rpSorted.length * 0.95))] : 120;
    const LIVE_MAX_AGE_SEC = CONFIG.LIVE_MAX_AGE_SEC;
    const PARKED_AFTER_SEC = CONFIG.PARKED_AFTER_SEC;
    let live5mCount = 0;
    let delayedCount = 0;
    let parkedCount = 0;
    const delayedByType = { standard: 0, ac: 0, express: 0, feeder: 0 };

    // B5: build dedupedByPlate map keeping the record with the newest fixTs (then emit)
    const dedupedByPlate = new Map();
    for (const b of this.buses.values()) {
      const plateKey = String(b.plate || b.id).toUpperCase().trim();
      const prev = dedupedByPlate.get(plateKey);
      if (!prev || (b.fixTs || b.lastSeen || 0) > (prev.fixTs || prev.lastSeen || 0)) {
        dedupedByPlate.set(plateKey, b);
      }
    }

    for (const b of dedupedByPlate.values()) {
      const ageSec = Math.max(0, Math.floor((now - (b.fixTs || b.lastSeen)) / 1000));

      const isParkedAge = ageSec > PARKED_AFTER_SEC;
      const isDelayed = !isParkedAge && (ageSec > LIVE_MAX_AGE_SEC);
      const tc = b.typeClass || 'standard';

      if (isParkedAge) {
        parkedCount++;
      } else if (isDelayed) {
        delayedCount++;
        if (delayedByType[tc] !== undefined) delayedByType[tc]++;
        else delayedByType.standard++;
      } else {
        live5mCount++;
        if (tc === 'express') {
          expressCount++;
          subCounts.all++;
          const sf = b.subFamily || 'exp';
          if (subCounts[sf] !== undefined) subCounts[sf]++;
        } else if (tc === 'feeder') feederCount++;
        else if (tc === 'ac') acCount++;
        else standardCount++;
      }

      if (!isParkedAge) {
        if (b.isCachedFallback) cachedCount++;
        else liveCount++;
        if (hasBbox && b.lng >= minLng && b.lng <= maxLng && b.lat >= minLat && b.lat <= maxLat) {
          inViewCount++;
        }
      }

      if (b.isVerified === false || b.isOffRoute) unverifiedCount++;
      if (b.lastSeen > maxBusLastSeen) maxBusLastSeen = b.lastSeen;

      if (sinceTs > 0 && (b.lastSeen || 0) <= sinceTs) {
        continue;
      }

      const isSelRoute = selRouteStr && (String(b.routeParentId) === selRouteStr || String(b.route) === selRouteStr);
      if (hasBbox && !isSelRoute) {
        if (b.lng < minLng - marginLng || b.lng > maxLng + marginLng || b.lat < minLat - marginLat || b.lat > maxLat + marginLat) {
          continue;
        }
      }

      const includeMatchedPath = (ageSec <= 60 || isSelRoute) ? (b.matchedPath || null) : null;

      busesArray.push([
        b.id,
        b.plate,
        b.route,
        b.lat,
        b.lng,
        b.heading,
        b.speed,
        b.typeCode,
        b.nextStop,
        b.eta,
        ageSec,
        b.isOffRoute ? 1 : 0,
        b.lookahead || [],
        b.isExpress ? 1 : 0,
        b.routeParentId || 0,
        b.direction || 'UP',
        b.s || 0,
        b.speedMs || 0,
        b.fixTs || now,
        b.isSnapped ? 1 : 0,
        b.typeClass || 'standard',
        b.subFamily || 'std',
        b.dirUnclear ? 1 : 0,
        b.isDetour ? 1 : 0,
        b.lowConfidence ? 1 : 0,
        includeMatchedPath,
        b.roadDistM ?? 999,
        ageSec > PARKED_AFTER_SEC ? 1 : 0
      ]);
    }

    const hasLivePolls = this.lastSuccessfulPoll > 0;
    const stalenessSec = hasLivePolls ? Math.floor((now - this.lastSuccessfulPoll) / 1000) : uptimeSec;
    const cachedAgeSec = this.snapshotTimestamp > 0 ? Math.floor((now - this.snapshotTimestamp) / 1000) : stalenessSec;
    const isUsingCached = liveCount === 0 && cachedCount > 0;
    const isUpstreamOffline = this.circuitState === 'OPEN' || (hasLivePolls ? (stalenessSec > 90 && liveCount === 0) : (uptimeSec > 30 && liveCount === 0));

    let status = 'live';
    if (this.buses.size < 20 && uptimeSec < 30 && !isUsingCached) {
      status = 'warming';
    } else if (isUpstreamOffline) {
      status = 'upstream_offline';
    } else if (isUsingCached) {
      status = 'cached';
    }

    const displayTotal = live5mCount + delayedCount;
    const payload = {
      serverTs: now,
      ts: now,
      status,
      stale: status !== 'live' && status !== 'warming',
      outageSinceTs: this.outageSinceTs || (this.snapshotTimestamp > 0 ? this.snapshotTimestamp : null),
      isCached: isUsingCached,
      cachedAgeSec: (isUsingCached || isUpstreamOffline) ? cachedAgeSec : 0,
      upstreamOffline: isUpstreamOffline,
      stalenessSec,
      total: displayTotal,
      liveCount: displayTotal,
      unverifiedCount,
      inViewCount: hasBbox ? inViewCount : displayTotal,
      counts: {
        all: displayTotal,
        live: live5mCount,
        live5m: live5mCount,
        delayed: delayedCount,
        parked: parkedCount,
        stale: status !== 'live' && status !== 'warming',
        liveThresholdSec: LIVE_MAX_AGE_SEC,
        liveMaxAgeSec: CONFIG.LIVE_MAX_AGE_SEC,
        delayedMaxAgeSec: CONFIG.DELAYED_MAX_AGE_SEC,
        parkedAfterSec: CONFIG.PARKED_AFTER_SEC,
        standard: standardCount,
        ac: acCount,
        express: expressCount,
        feeder: feederCount,
        delayedByType,
        regular: standardCount + acCount + feederCount,
        subCounts
      },
      fields: [
        'id', 'plate', 'route', 'lat', 'lng', 'heading', 'speed', 'type',
        'nextStop', 'eta', 'ageSec', 'isOffRoute', 'lookahead', 'isExpress',
        'routeParentId', 'direction', 's', 'speedMs', 'fixTs', 'isSnapped', 'typeClass'
      ],
      buses: busesArray,
      dropped: Array.from(this.droppedBusIds),
      isPartial: Boolean(hasBbox || sinceTs > 0)
    };

    if (!sinceTs && !hasBbox && !selRouteStr) {
      this.cachedCompactResponse = payload;
      this.cachedResponseTime = now;
    }

    return payload;
  }

  getCompactBusesSerialized(since = null, bbox = null, selectedRoute = null) {
    const now = Date.now();
    const data = this.getCompactBuses(since, bbox, selectedRoute);
    if (!since && !bbox && !selectedRoute && this.cachedGzipBuffer && (now - this.cachedGzipTime < 3000)) {
      return { jsonBuf: this.cachedJsonBuffer, gzipBuf: this.cachedGzipBuffer };
    }
    const jsonBuf = Buffer.from(JSON.stringify(data));
    const gzipBuf = zlib.gzipSync(jsonBuf, { level: 1 });
    if (!since && !bbox && !selectedRoute) {
      this.cachedJsonBuffer = jsonBuf;
      this.cachedGzipBuffer = gzipBuf;
      this.cachedGzipTime = now;
    }
    return { jsonBuf, gzipBuf };
  }

  getWaterfallAudit() {
    const now = Date.now();
    const seenPlates = new Set();
    let dedupStore = 0;
    let validCoords = 0;
    let onDuty = 0;
    let offDuty = 0;
    const ageBuckets = { le60: 0, le90: 0, le120: 0, bt120_300: 0, gt300: 0 };
    const serviceTypes = {};
    const tripPositions = {};
    const families = { ex: 0, r500NonAc: 0, gSeries: 0, kbs: 0, mf: 0, vSeries: 0, kia: 0, acSuffix: 0, other: 0 };
    const mfBuses = [];
    const tp1Stats = [];

    for (const b of this.buses.values()) {
      const pk = String(b.plate || b.id).toUpperCase().trim();
      if (seenPlates.has(pk)) continue;
      seenPlates.add(pk);
      dedupStore++;

      if (b.lat >= 11.5 && b.lat <= 18.5 && b.lng >= 74.0 && b.lng <= 78.6) validCoords++;
      const tp = b.tripposition ?? 1;
      tripPositions[tp] = (tripPositions[tp] || 0) + 1;
      const stKey = `${b.serviceTypeId || 0}:${b.serviceType || 'unknown'}`;
      serviceTypes[stKey] = (serviceTypes[stKey] || 0) + 1;

      const ageSec = Math.max(0, Math.round((now - (b.fixTs || b.lastSeen)) / 1000));
      const statMin = b.stationarySince ? parseFloat(((now - b.stationarySince) / 60000).toFixed(1)) : 0;

      if (b.isOnDuty !== false) {
        onDuty++;
        if (ageSec <= 60) ageBuckets.le60++;
        if (ageSec <= 90) ageBuckets.le90++;
        if (ageSec <= 120) ageBuckets.le120++;
        else if (ageSec <= 300) ageBuckets.bt120_300++;
        else ageBuckets.gt300++;

        tp1Stats.push({
          ageSec,
          statMin,
          perpDist: b.perpDist ?? 0,
          nearTerminal: !!b.nearTerminal,
          speed: b.speed || 0
        });
      } else {
        offDuty++;
      }

      if (b.isOnDuty !== false && ageSec <= 120) {
        const rn = String(b.route || '').toUpperCase().trim();
        const toks = rn.split(/[\s\-_/]+/).filter(Boolean);
        const isAC = Number(b.serviceTypeId) === 73 || /^V-/i.test(rn) || /^KIA-/i.test(rn) || /-AC\b/i.test(rn);
        let matchedAny = false;
        if (toks.some(t => t.startsWith('EX'))) { families.ex++; matchedAny = true; }
        if (!isAC && /^500/i.test(rn)) { families.r500NonAc++; matchedAny = true; }
        if (/^G-/i.test(rn) || /^G\s/i.test(rn)) { families.gSeries++; matchedAny = true; }
        if (rn.includes('KBS')) { families.kbs++; matchedAny = true; }
        if (toks.some(t => t.startsWith('MF'))) {
          families.mf++;
          matchedAny = true;
          mfBuses.push({
            id: b.id, plate: b.plate, route: b.route, tp, ageAtPoll: b.ageAtPollSec ?? ageSec,
            ageSec, speed: b.speed || 0, statMin, perpDist: b.perpDist ?? 0, nearTerminal: !!b.nearTerminal
          });
        }
        if (/^V-/i.test(rn)) { families.vSeries++; matchedAny = true; }
        if (/^KIA-/i.test(rn)) { families.kia++; matchedAny = true; }
        if (/-AC\b/i.test(rn)) { families.acSuffix++; matchedAny = true; }
        if (!matchedAny) families.other++;
      }
    }

    const compact = this.getCompactBuses(null, null);
    return {
      ts: new Date(now).toISOString(),
      rawStoreSize: this.buses.size,
      dedupStore,
      validCoords,
      onDuty,
      offDuty,
      ageBuckets,
      apiBusesPayload: compact.buses.length,
      healthActiveBuses: this.getStats().activeBuses,
      serviceTypes,
      tripPositions,
      families,
      mfBuses,
      tp1Count: tp1Stats.length,
      tp1Summary: {
        ageLe90: tp1Stats.filter(x => x.ageSec <= 90).length,
        ageLe120: tp1Stats.filter(x => x.ageSec <= 120).length,
        ageGt120: tp1Stats.filter(x => x.ageSec > 120).length,
        statGt5m: tp1Stats.filter(x => x.statMin >= 5).length,
        statGt10m: tp1Stats.filter(x => x.statMin >= 10).length,
        nearTerm: tp1Stats.filter(x => x.nearTerminal).length,
        perpGt200: tp1Stats.filter(x => x.perpDist > 200).length
      }
    };
  }

  setRateLimit(rps) {
    const val = Math.max(1, Math.min(24, Number(rps) || 10));
    this.maxReqPerSec = val;
    this.effectiveReqPerSec = val;
    this.maxConcurrency = Math.max(4, Math.min(16, Math.ceil(val * 1.2)));
    this.activeConcurrency = Math.min(this.maxConcurrency, Math.max(2, Math.ceil(val * 0.8)));
    console.log(`[BusRadar] Rate limit updated -> ${val} req/s (concurrency=${this.activeConcurrency}..${this.maxConcurrency})`);
  }

  getStats() {
    const mem = process.memoryUsage();
    let verifiedBuses = 0;
    let snappedLiveCount = 0;
    let unverifiedBuses = 0;
    let expressCount = 0;
    const offenders = [];
    const unverifiedReasons = { distance_gt_50m: 0, gap_gt_100m: 0, missing_geometry: 0, at_depot_terminal: 0, stale_fix: 0, other: 0 };
    const dirUnclearReasons = { no_geometry: 0, too_far: 0, ambiguous: 0 };
    const nowStatMs = Date.now();
    for (const b of this.buses.values()) {
      const aSec = Math.max(0, Math.floor((nowStatMs - (b.fixTs || b.lastSeen)) / 1000));
      if (b.isOnDuty !== false && aSec <= 300 && b.isSnapped) snappedLiveCount++;
      if (b.dirUnclear) {
        if (b.unverifiedReason === 'missing_geometry') dirUnclearReasons.no_geometry++;
        else if ((b.perpDist || 0) > 60) dirUnclearReasons.too_far++;
        else dirUnclearReasons.ambiguous++;
      }
      if (b.isVerified === false || b.isOffRoute) {
        unverifiedBuses++;
        const r = b.unverifiedReason || 'distance_gt_50m';
        unverifiedReasons[r] = (unverifiedReasons[r] || 0) + 1;
        offenders.push({ id: b.id, plate: b.plate, route: b.route, perpDistM: b.perpDist || 999, reason: r });
      } else {
        verifiedBuses++;
      }
      if (b.isExpress) expressCount++;
    }
    offenders.sort((a, b) => b.perpDistM - a.perpDistM);

    const c = { Standard: 0, AC: 0, Express: 0, Feeder: 0 };
    const classSources = { upstream: 0, heuristic: 0 };
    const nowMs = Date.now();
    const seenPlatesHealth = new Set();
    let liveAll = 0;
    let busesFixLt20s = 0;
    let offDutyHidden = 0;
    let muted120to300 = 0;
    let staleOver300 = 0;
    const ageAtPollList = [];
    const lagSincePollList = [];

    for (const b of this.buses.values()) {
      if (b.isOnDuty === false) {
        offDutyHidden++;
        continue;
      }
      const ageSec = Math.max(0, Math.floor((nowMs - (b.fixTs || b.lastSeen)) / 1000));
      if (ageSec > 300) {
        staleOver300++;
        continue;
      }
      const pk = String(b.plate || b.id).toUpperCase().trim();
      if (seenPlatesHealth.has(pk)) continue;
      seenPlatesHealth.add(pk);

      if (ageSec > 240) {
        muted120to300++;
        continue;
      }
      liveAll++;
      if (ageSec < 20) busesFixLt20s++;
      const t = BUS_TYPES[b.typeCode] || 'Standard';
      c[t] = (c[t] || 0) + 1;
      if (b.classSource === 'upstream') classSources.upstream++;
      else classSources.heuristic++;
      if (typeof b.ageAtPollSec === 'number') ageAtPollList.push(b.ageAtPollSec);
      lagSincePollList.push(Math.max(0, Math.round((nowMs - b.lastSeen) / 1000)));
    }
    ageAtPollList.sort((a, b) => a - b);
    lagSincePollList.sort((a, b) => a - b);
    const pct = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0;

    const dtSec = Math.max(1, (nowMs - this.lastCpuSampleAt) / 1000);
    if (dtSec >= 10) {
      const diff = process.cpuUsage(this.lastCpuUsage);
      this.cpuSecPerMin = parseFloat((((diff.user + diff.system) / 1e6) / dtSec * 60).toFixed(2));
      this.lastCpuUsage = process.cpuUsage();
      this.lastCpuSampleAt = nowMs;
    }

    if (this.totalPollCount > 200 && liveAll === 0 && !this._warnedZeroLive) {
      this._warnedZeroLive = true;
      console.error(`[BusRadar] CRITICAL SELF-CHECK: pollCount=${this.totalPollCount} but activeBuses=0! emptyResponses=${this.emptyResponsesCount}, errorPayloads=${this.errorPayloadsCount}, decisions=${JSON.stringify(this.decisionCounts)}`);
    }

    // Track daily peak in peak_stats.json and warn if < 50% of yesterday's peak after 5 min
    try {
      const todayIst = new Date(nowMs + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
      if (!this._peakStats) {
        const peakFile = 'data/peak_stats.json';
        this._peakStats = fs.existsSync(peakFile) ? JSON.parse(fs.readFileSync(peakFile, 'utf8')) : { date: todayIst, todayPeak: 0, yesterdayPeak: 0 };
      }
      if (this._peakStats.date !== todayIst) {
        this._peakStats = { date: todayIst, todayPeak: liveAll, yesterdayPeak: this._peakStats.todayPeak || 0 };
        fs.promises.writeFile('data/peak_stats.json', JSON.stringify(this._peakStats)).catch(() => {});
      } else if (liveAll > (this._peakStats.todayPeak || 0)) {
        this._peakStats.todayPeak = liveAll;
        fs.promises.writeFile('data/peak_stats.json', JSON.stringify(this._peakStats)).catch(() => {});
      }
      if (process.uptime() > 300 && this._peakStats.yesterdayPeak > 0 && liveAll < 0.5 * this._peakStats.yesterdayPeak && !this._warnedLowPeak) {
        this._warnedLowPeak = true;
        console.warn(`[BusRadar] LOW COVERAGE WARNING: activeBuses=${liveAll} < 50% of yesterday's peak (${this._peakStats.yesterdayPeak})`);
      }
    } catch {}

    const latMetrics = this.getLatencyMetrics();
    const rpSorted = [...this.routePollIntervals].sort((a, b) => a - b);
    const out1m = this.outcomeHistory.filter(o => nowMs - o.ts <= 60000);
    const emptyShare1m = out1m.length ? parseFloat((out1m.filter(o => o.isEmpty).length / out1m.length).toFixed(3)) : 0;
    const emptyShare10m = this.outcomeHistory.length ? parseFloat((this.outcomeHistory.filter(o => o.isEmpty).length / this.outcomeHistory.length).toFixed(3)) : 0;
    const compact = this.getCompactBuses(null, null);
    const unifiedAll = compact.counts?.all || liveAll;
    return {
      activeBuses: unifiedAll,
      liveBuses: compact.counts?.live ?? liveAll,
      live5mBuses: compact.counts?.live5m ?? liveAll,
      delayedBuses: compact.counts?.delayed ?? 0,
      parkedBuses: compact.counts?.parked ?? 0,
      busesFixLt20s,
      circuitState: this.circuitState,
      currentRate: this.currentRate,
      lastCleanRate: this.lastCleanRate,
      effectiveReqPerSec: this.effectiveReqPerSec,
      emptyShare1m,
      emptyShare10m,
      lastThrottleAt: this.lastThrottleAt,
      emptyResponsesCount: this.emptyResponsesCount,
      errorPayloadsCount: this.errorPayloadsCount,
      decisionCounts: this.decisionCounts,
      liveRoutesCount: this.liveRoutes.size,
      activeRoutesCount: this.activeRoutes.length,
      funnel: (() => {
        const n = Date.now();
        let dupPlate2Routes = 0;
        for (const s of this.funnel.plateRoutes.values()) {
          if (s.size >= 2) dupPlate2Routes++;
        }
        const ageBuckets = { le60: 0, le120: 0, le300: 0, le1800: 0, gt1800: 0, le2m: 0, le5m: 0, le30m: 0, le2h: 0, older: 0 };
        const tpCounts = { tp1: 0, tp3: 0, other: 0 };
        let seenLast10m = 0;
        for (const b of this.buses.values()) {
          const a = Math.max(0, Math.floor((n - (b.fixTs || b.lastSeen)) / 1000));
          if (a <= 60) ageBuckets.le60++;
          else if (a <= 120) ageBuckets.le120++;
          else if (a <= 300) ageBuckets.le300++;
          else if (a <= 1800) ageBuckets.le1800++;
          else ageBuckets.gt1800++;
          if (a <= 120) ageBuckets.le2m++;
          else if (a <= 300) ageBuckets.le5m++;
          else if (a <= 1800) ageBuckets.le30m++;
          else if (a <= 7200) ageBuckets.le2h++;
          else ageBuckets.older++;
          if (b.tripposition === 1) tpCounts.tp1++;
          else if (b.tripposition === 3) tpCounts.tp3++;
          else tpCounts.other++;
          if (n - (b.lastSeen || 0) <= 600000) seenLast10m++;
        }
        return {
          routesPolled: this.funnel.polledRoutes.size,
          routesSuccess: this.funnel.successRoutes.size,
          routesDataNotFound: this.funnel.dataNotFoundRoutes.size,
          routesFailed: this.funnel.failedRoutes.size,
          rawUpSum: this.funnel.rawUpSum,
          rawDownSum: this.funnel.rawDownSum,
          rawTotalSum: this.funnel.rawUpSum + this.funnel.rawDownSum,
          distinctVehicleIds: this.funnel.rawDistinctIds.size,
          distinctPlates: this.funnel.rawDistinctPlates.size,
          dupPlate2Routes,
          ageBuckets,
          tpCounts,
          seenLast10m,
          drops: { ...this.funnel.drops },
          cleanupDropped: this.funnel.cleanupDropped
        };
      })(),
      backedOffRoutesCount: this.routeBackoffUntil.size,
      cooldown60sAffectedCount: this.cooldown60sRoutes.size,
      routePollP50Sec: pct(rpSorted, 0.5),
      routePollP90Sec: pct(rpSorted, 0.9),
      routePollP95Sec: pct(rpSorted, 0.95),
      routePollP99Sec: pct(rpSorted, 0.99),
      eventLoopDelayMs: {
        p50: Number((elMonitor.percentile(50) / 1e6).toFixed(2)),
        p99: Number((elMonitor.percentile(99) / 1e6).toFixed(2))
      },
      newFixesPerSec: (() => {
        const cut = Date.now() - 60000;
        while (this.newFixTimestamps.length && this.newFixTimestamps[0] < cut) this.newFixTimestamps.shift();
        return Number((this.newFixTimestamps.length / 60).toFixed(2));
      })(),
      apiBusesGzipBytes: (() => {
        const t = Date.now();
        if (t - this._cachedGzipAt > 5000 || !this._cachedGzipBytes) {
          this._cachedGzipBytes = zlib.gzipSync(Buffer.from(JSON.stringify(compact))).length;
          this._cachedGzipAt = t;
        }
        return this._cachedGzipBytes;
      })(),
      httpStatusCounts: this.httpStatusCounts,
      storeSize: this.buses.size,
      offDutyHidden,
      muted120to300,
      staleOver300,
      ageAtPollP50Sec: pct(ageAtPollList, 0.5),
      ageAtPollP90Sec: pct(ageAtPollList, 0.9),
      lagSincePollP50Sec: pct(lagSincePollList, 0.5),
      lagSincePollP90Sec: pct(lagSincePollList, 0.9),
      busesTracked: this.buses.size,
      busesRendered: liveAll,
      activeConcurrency: this.activeConcurrency,
      cpuSecPerMin: this.cpuSecPerMin,
      routesPolledLast3m: (() => {
        const cut = Date.now() - 180000;
        let cnt = 0;
        for (const t of this.routeLastPolledAt.values()) {
          if (t >= cut) cnt++;
        }
        return cnt;
      })(),
      coverage10m: (() => {
        const n = Date.now();
        const cut10m = n - 600000;
        const cut2h = n - 7200000;
        let routesPolled10m = 0;
        let routesWithBuses10m = 0;
        let longestGap2hActiveSec = 0;
        for (const t of this.routeLastPolledAt.values()) {
          if (t >= cut10m) routesPolled10m++;
        }
        for (const [rid, ht] of this.routeLastHitAt.entries()) {
          if (ht >= cut10m) routesWithBuses10m++;
          if (ht >= cut2h) {
            const lp = this.routeLastPolledAt.get(rid) || 0;
            const gap = lp > 0 ? Math.round((n - lp) / 1000) : 0;
            if (gap > longestGap2hActiveSec) longestGap2hActiveSec = gap;
          }
        }
        return { routesPolled10m, routesWithBuses10m, longestGap2hActiveSec };
      })(),
      polled3mRouteNos: (() => {
        const cut = Date.now() - 180000;
        const set = new Set();
        for (const [rid, t] of this.routeLastPolledAt.entries()) {
          if (t >= cut) {
            const r = routeStore.getRoute(rid);
            if (r?.routeNo) set.add(r.routeNo.toUpperCase());
          }
        }
        return Array.from(set);
      })(),
      countBreakdown: (() => {
        const nNow = Date.now();
        let raw = 0, validCoords = 0, deduped = 0, onDuty = 0;
        let ageLe120 = 0, ageLe300 = 0, ageLe600 = 0;
        let allAgeLe120 = 0, allAgeLe300 = 0, allAgeLe600 = 0;
        const seen = new Set();
        for (const b of this.buses.values()) {
          raw++;
          if (!Number.isFinite(b.lat) || !Number.isFinite(b.lng) || b.lat < 12 || b.lat > 14 || b.lng < 76.5 || b.lng > 78.5) continue;
          validCoords++;
          const pk = String(b.plate || b.id).toUpperCase().trim();
          if (seen.has(pk)) continue;
          seen.add(pk);
          deduped++;
          const a = Math.max(0, Math.floor((nNow - (b.fixTs || b.lastSeen)) / 1000));
          if (a <= 120) allAgeLe120++;
          if (a <= 300) allAgeLe300++;
          if (a <= 600) allAgeLe600++;
          if (b.isOnDuty !== false) {
            onDuty++;
            if (a <= 120) ageLe120++;
            if (a <= 300) ageLe300++;
            if (a <= 600) ageLe600++;
          }
        }
        return { raw, validCoords, deduped, onDuty, ageLe120, ageLe300, ageLe600, allAgeLe120, allAgeLe300, allAgeLe600 };
      })(),
      busesFreshLt60s: (() => {
        const cut = Date.now() - 60000;
        let cnt = 0;
        for (const b of this.buses.values()) {
          if (b.isOnDuty !== false && (b.fixTs || b.lastSeen) >= cut) cnt++;
        }
        return cnt;
      })(),
      polylineCacheSize: routePathService.dirPathCache.size,
      roadMatchStats: (() => {
        const rm = roadMatcher.getStats();
        const dists = [];
        for (const b of this.buses.values()) {
          if (b.isOnDuty !== false && Number.isFinite(b.roadDistM) && b.roadDistM < 999) dists.push(b.roadDistM);
        }
        dists.sort((a, b) => a - b);
        const roadDistP50M = dists.length ? dists[Math.floor(dists.length * 0.5)] : null;
        const roadDistP95M = dists.length ? dists[Math.floor(dists.length * 0.95)] : null;
        return { ...rm, avgMsPerMatch: Number(((rm.avgCpuUsPerMatch || 0) / 1000).toFixed(3)), roadDistP50M, roadDistP95M };
      })(),
      latencyP50Ms: latMetrics.p50,
      latencyP95Ms: latMetrics.p95,
      requestsPerSec: latMetrics.reqPerSec,
      verifiedBuses,
      unverifiedBuses,
      unverifiedReasons,
      dirUnclearReasons,
      snappedBusesCount: snappedLiveCount,
      offRouteBusesCount: unverifiedBuses,
      multiRouteVehiclesCount: this.multiRouteVehicles.size,
      candidateDecisions: this.candidateDecisions,
      worstOffenders: offenders.slice(0, 20),
      expressBusesCount: expressCount,
      regularBusesCount: this.buses.size - expressCount,
      routesPolled: this.routesPolledInSweep || this.activeRoutes.length,
      watchedRoutesCount: this.watchedRoutesList.length,
      sweepSeconds: this.lastSweepDuration,
      lastSweepAt: this.lastSweepAt,
      discoveredRoutes: routeStore.routes.size,
      busTypeCounts: c,
      classificationSources: classSources,
      pollCount: this.totalPollCount,
      errorCount: this.errorCount,
      stalenessSec: this.lastSuccessfulPoll > 0 ? Math.floor((Date.now() - this.lastSuccessfulPoll) / 1000) : Math.floor((Date.now() - this.bootTime) / 1000),
      memory: {
        rssMB: (mem.rss / 1024 / 1024).toFixed(1),
        heapUsedMB: (mem.heapUsed / 1024 / 1024).toFixed(1),
        heapTotalMB: (mem.heapTotal / 1024 / 1024).toFixed(1),
        externalMB: (mem.external / 1024 / 1024).toFixed(1),
        arrayBuffersMB: (mem.arrayBuffers / 1024 / 1024).toFixed(1)
      }
    };
  }
}

export const busRadar = new BusRadar();
