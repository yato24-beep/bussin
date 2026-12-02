/**
 * bussin Buffered Chase Motion Engine
 *
 * - Ordered by upstream device timestamp (lastrefreshon, IST)
 * - Buffered chase interpolation per vehicleId (never restarts on unchanged 3s polls)
 * - Per-segment path rule: polyline if both fixes snap to same corridor with no gap >150m, else Catmull-Rom curve
 * - Noise rejection (>90 km/h or >500m jump) & parked deadband (<2 km/h & 3 fixes within 15m)
 * - Rate-limited heading from smoothed path (stopped buses keep last heading)
 * - 5-minute TTL (normal up to 2m, muted 2-5m); never hides buses for geometry mismatch
 */

import { api } from './api.js';

const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * (Math.PI / 180));
const MAX_SPEED_MS = 20.0; // 72 km/h hard cap (zero buses > 80 km/h)

function shortestAngleDiff(target, current) {
  return ((target - current + 540) % 360) - 180;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function catmullRomClamped(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  const lat = 0.5 * (
    (2 * p1[0]) +
    (-p0[0] + p2[0]) * t +
    (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
    (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3
  );
  const lng = 0.5 * (
    (2 * p1[1]) +
    (-p0[1] + p2[1]) * t +
    (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
    (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
  );
  // Clamp against overshoot outside the p1-p2 bounding box + small 10% chord margin
  const minLat = Math.min(p1[0], p2[0]);
  const maxLat = Math.max(p1[0], p2[0]);
  const minLng = Math.min(p1[1], p2[1]);
  const maxLng = Math.max(p1[1], p2[1]);
  const padLat = (maxLat - minLat) * 0.08 + 0.00002;
  const padLng = (maxLng - minLng) * 0.08 + 0.00002;
  return [
    Math.max(minLat - padLat, Math.min(maxLat + padLat, lat)),
    Math.max(minLng - padLng, Math.min(maxLng + padLng, lng))
  ];
}

function hasGapGt150m(corridor, s0, s1) {
  if (!corridor || !corridor.points || !corridor.cumDist) return true;
  const lo = Math.min(s0, s1);
  const hi = Math.max(s0, s1);
  const cum = corridor.cumDist;
  for (let i = 0; i < cum.length - 1; i++) {
    if (cum[i + 1] < lo) continue;
    if (cum[i] > hi) break;
    if (cum[i + 1] - cum[i] > 150) return true;
  }
  return false;
}

export function deriveShortRoute(routeNo = '') {
  const cleaned = String(routeNo || '')
    .trim()
    .replace(/\s+(UP|DOWN)$/i, '')
    .trim();
  return cleaned || '?';
}

export class BusInterpolator {
  constructor(onFrame) {
    this.busTracks = new Map();
    this.onFrame = onFrame;
    this.animId = null;
    this.isRunning = false;
    this.lastFrameTime = performance.now();

    this.filter = 'all';
    this.selectedBusId = null;
    this.selectedRouteNo = null;
    this.selectedRouteParentId = null;
    this.selectedRouteBusIds = new Set();
    this.selectedDirectionFilter = null;
    this.filter = 'all';
    this.subFilter = 'all';
    this.serverTimeOffsetMs = 0;
    this.liveMaxAgeSec = 120;
    this.delayedMaxAgeSec = 1800;
    this.parkedAfterSec = 1800;
    this.showOlderBuses = false;
    this.maxRetainSec = 43200;
    this._tabResumeFadeUntil = 0;
    this.respawnCount = 0;
    this.segGt500Polyline = 0;
    this.segGt500Curve = 0;

    this.selectedBusTrail = [];
    this.lastTrailTime = 0;
    this.routeGeoms = new Map();

    // Performance governor & viewport culling state
    this.viewBounds = null;
    const hasTouch = typeof window !== 'undefined' && ('ontouchstart' in window || navigator.maxTouchPoints > 0);
    this.isPhoneDevice = typeof window !== 'undefined' && (window.innerWidth <= 768 || (hasTouch && window.innerWidth <= 960 && window.innerHeight <= 520));
    const cores = typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 4) : 4;
    const mem = typeof navigator !== 'undefined' ? (navigator.deviceMemory || 4) : 4;
    this.minPerfLevel = this.isPhoneDevice ? 1 : 0;
    this.perfLevel = this.isPhoneDevice ? ((cores <= 4 || mem <= 2) ? 2 : 1) : 0;
    this.lastPerfChangeAt = 0;
    this.highFrameMsSince = 0;
    this.lowFrameMsSince = 0;
    this.lastStepAt = 0;
    this.lastOverlayMs = 0;
    this._telemetryIngestId = 0;
    this._perfPillEl = null;
    this._lastPerfUiAt = 0;

    this.debug = typeof window !== 'undefined' && window.location.search.includes('debug=1');
    this.lastFpsSampleTime = performance.now();
    this.frameCount = 0;
    this.fps = 60;
    this.frameTimeMs = 16.6;
    this.frameIntervals = [];
    this.fixIntervals = [];
    this.interpMs = 0;
    this.sourceUpdateMs = 0;
    this.renderedBusCount = 0;
    this.hiddenReasons = { stale: 0, filtered: 0, invalid: 0 };

    this.longTasksCount = 0;
    this.maxLongTaskMs = 0;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            this.longTasksCount++;
            if (entry.duration > this.maxLongTaskMs) {
              this.maxLongTaskMs = Math.round(entry.duration);
            }
          }
        });
        obs.observe({ entryTypes: ['longtask'] });
      } catch { }
    }

    this.geoJson = { type: 'FeatureCollection', features: [] };
    this.ticksGeoJson = { type: 'FeatureCollection', features: [] };
    this.trailGeoJson = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: [] } }]
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          this.stop();
        } else {
          this.lastFrameTime = performance.now();
          this.start();
        }
      });
    }
  }

  setFilter(filterMode) {
    const valid = ['all', 'standard', 'ac', 'express', 'feeder'];
    this.filter = valid.includes(filterMode) ? filterMode : 'all';
    if (this.filter !== 'express') this.subFilter = 'all';
  }

  setSubFilter(subFilter) {
    const valid = ['all', 'exp', 'ring', 'g', 'kbs'];
    this.subFilter = valid.includes(subFilter) ? subFilter : 'all';
  }

  setShowUnverified() {
    // Kept as no-op for backwards compatibility; all valid buses < 5 min are always shown
  }

  setSelectedBus(id, routeNo = null, routeParentId = null, routeBusIds = null, directionFilter = null) {
    const newId = id ? Number(id) : null;
    if (this.selectedBusId !== newId) {
      this.selectedBusTrail = [];
    }
    this.selectedBusId = newId;
    this.selectedRouteNo = routeNo;
    this.selectedRouteParentId = routeParentId ? Number(routeParentId) : null;
    this.selectedRouteBusIds = Array.isArray(routeBusIds) ? new Set(routeBusIds.map(Number)) : new Set();
    this.selectedDirectionFilter = (directionFilter === 'UP' || directionFilter === 'DOWN') ? directionFilter : null;
  }

  setViewBounds(west, south, east, north) {
    if (!this.viewBounds) {
      this.viewBounds = { west, south, east, north };
    } else {
      this.viewBounds.west = west;
      this.viewBounds.south = south;
      this.viewBounds.east = east;
      this.viewBounds.north = north;
    }
  }

  _updatePerfGovernor(now, workMs) {
    const canAdapt = this.isPhoneDevice || (typeof window !== 'undefined' && window.location.search.includes('perf=1'));
    if (canAdapt) {
      if (workMs > 30) {
        this.lowFrameMsSince = 0;
        if (!this.highFrameMsSince) this.highFrameMsSince = now;
        if (now - this.highFrameMsSince >= 2000 && now - this.lastPerfChangeAt >= 10000 && this.perfLevel < 3) {
          this.perfLevel++;
          this.lastPerfChangeAt = now;
          this.highFrameMsSince = 0;
        }
      } else if (workMs < 16) {
        this.highFrameMsSince = 0;
        if (!this.lowFrameMsSince) this.lowFrameMsSince = now;
        if (now - this.lowFrameMsSince >= 15000 && now - this.lastPerfChangeAt >= 10000 && this.perfLevel > this.minPerfLevel) {
          this.perfLevel--;
          this.lastPerfChangeAt = now;
          this.lowFrameMsSince = 0;
        }
      } else {
        this.highFrameMsSince = 0;
        this.lowFrameMsSince = 0;
      }
    }

    if (typeof window !== 'undefined' && typeof document !== 'undefined' && window.location.search.includes('perf=1') && now - this._lastPerfUiAt >= 500) {
      this._lastPerfUiAt = now;
      if (!this._perfPillEl) {
        let el = document.getElementById('perf-debug-pill');
        if (!el) {
          el = document.createElement('div');
          el.id = 'perf-debug-pill';
          el.style.cssText = 'position:fixed;bottom:76px;left:10px;z-index:9999;background:rgba(15,23,42,0.85);color:#e2e8f0;font:600 11px/1.3 ui-monospace,monospace;padding:4px 8px;border-radius:8px;pointer-events:none;';
          document.body.appendChild(el);
        }
        this._perfPillEl = el;
      }
      this._perfPillEl.textContent = `L${this.perfLevel} · ${this.fps || 0}fps · ${Math.round(workMs)}ms`;
    }
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.lastFrameTime = performance.now();

    const loop = (now) => {
      if (!this.isRunning) return;
      if (typeof document !== 'undefined' && document.hidden) {
        this.lastFrameTime = now;
        this.animId = requestAnimationFrame(loop);
        return;
      }

      // Cap to 30 fps on phones or when governor level >= 1
      if ((this.isPhoneDevice || this.perfLevel >= 1) && (now - this.lastStepAt) < 32.5) {
        this.animId = requestAnimationFrame(loop);
        return;
      }
      this.lastStepAt = now;

      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTime) / 1000));
      this.frameTimeMs = now - this.lastFrameTime;
      this.lastFrameTime = now;

      this.frameIntervals.push(this.frameTimeMs);
      if (this.frameIntervals.length > 120) this.frameIntervals.shift();

      this.frameCount++;
      if (now - this.lastFpsSampleTime >= 1000) {
        this.fps = Math.round((this.frameCount * 1000) / (now - this.lastFpsSampleTime));
        this.frameCount = 0;
        this.lastFpsSampleTime = now;
      }

      const tInterp0 = performance.now();
      this.step(now, dt);
      this.interpMs = performance.now() - tInterp0;
      this.renderedBusCount = this.geoJson.features.length;

      if (this.onFrame) {
        const tOv0 = performance.now();
        this.onFrame(this.geoJson, this.trailGeoJson, this.ticksGeoJson);
        this.lastOverlayMs = performance.now() - tOv0;
      }

      const workMs = this.interpMs + (this.lastOverlayMs || 0);
      this._updatePerfGovernor(now, (this.isPhoneDevice || this.perfLevel >= 1) ? workMs : Math.max(workMs, this.frameTimeMs));

      this.animId = requestAnimationFrame(loop);
    };

    this.animId = requestAnimationFrame(loop);
  }

  onTabVisible() {
    const now = performance.now();
    this.lastFrameTime = now;
    this._tabResumeFadeUntil = now + 1500;
    for (const track of this.busTracks.values()) {
      track.isRespawnFrame = true;
      track.respawnFadeAt = now;
    }
  }

  stop() {
    this.isRunning = false;
    if (this.animId) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
  }

  _buildCorridor(pts) {
    if (!Array.isArray(pts) || pts.length < 2) return null;
    const cumDist = new Float32Array(pts.length);
    for (let i = 1; i < pts.length; i++) {
      cumDist[i] = cumDist[i - 1] + haversineMeters(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    }
    return { points: pts, cumDist, totalDist: cumDist[pts.length - 1] };
  }

  setRouteGeom(routeParentId, upPoints, downPoints) {
    const pid = Number(routeParentId);
    if (!pid) return null;
    const up = this._buildCorridor(upPoints);
    const down = this._buildCorridor(downPoints);
    if (!up && !down) return null;
    if (this.routeGeoms.size >= 2500) {
      const oldest = this.routeGeoms.keys().next().value;
      this.routeGeoms.delete(oldest);
    }
    const entry = { up: up || down, down: down || up };
    this.routeGeoms.set(pid, entry);
    return entry;
  }

  ensureRouteGeom(routeParentId) {
    const pid = Number(routeParentId);
    if (!pid || this.routeGeoms.has(pid)) return this.routeGeoms.get(pid);
    if (!this._pendingGeomIds) this._pendingGeomIds = new Set();
    if (!this._inflightGeomIds) this._inflightGeomIds = new Set();
    if (this._pendingGeomIds.has(pid) || this._inflightGeomIds.has(pid)) return null;
    this._pendingGeomIds.add(pid);
    if (!this._geomBatchTimer) {
      this._geomBatchTimer = setTimeout(() => {
        this._geomBatchTimer = null;
        this._flushGeomBatch();
      }, 150);
    }
    return null;
  }

  async _flushGeomBatch() {
    if (!this._pendingGeomIds || this._pendingGeomIds.size === 0) return;
    const batch = [];
    for (const pid of this._pendingGeomIds) {
      this._pendingGeomIds.delete(pid);
      if (!this.routeGeoms.has(pid) && !this._inflightGeomIds.has(pid)) {
        this._inflightGeomIds.add(pid);
        batch.push(pid);
        if (batch.length >= 150) break;
      }
    }
    if (batch.length === 0) return;
    try {
      const data = await api.fetchRouteGeoms(batch);
      for (const [idStr, g] of Object.entries(data?.geoms || {})) {
        const rid = Number(idStr);
        if (Array.isArray(g?.up) && g.up.length >= 2) {
          this.setRouteGeom(rid, g.up, g.down || []);
        }
      }
    } catch { }
    for (const pid of batch) this._inflightGeomIds.delete(pid);
    if (this._pendingGeomIds.size > 0 && !this._geomBatchTimer) {
      this._geomBatchTimer = setTimeout(() => {
        this._geomBatchTimer = null;
        this._flushGeomBatch();
      }, 80);
    }
  }

  getServerNowMs() {
    return Date.now() + (this.serverTimeOffsetMs || 0);
  }

  updateTelemetry(busesArray, droppedIds = [], serverTs = null, isCached = false, isPartial = false) {
    const now = performance.now();
    if (serverTs && Number.isFinite(serverTs)) {
      this.serverTimeOffsetMs = serverTs - Date.now();
    }
    const srvNow = serverTs || this.getServerNowMs();
    this.isCachedMode = !!isCached;

    if (Array.isArray(droppedIds)) {
      for (const id of droppedIds) {
        this.busTracks.delete(id);
      }
    }

    if (!Array.isArray(busesArray)) return;
    if (!this.diagStats) {
      this.diagStats = { telemetryCalls: 0, rawUpdatesReceived: 0, fixesAccepted: 0, fixesUnchangedOrOlder: 0, positionsAppliedToTracks: 0, perBusErrors: 0 };
    }
    this.diagStats.telemetryCalls++;
    this.diagStats.rawUpdatesReceived += busesArray.length;
    const seenIds = new Set();
    const CHUNK_SIZE = this.isPhoneDevice ? 500 : 1200;

    if (isPartial || busesArray.length <= CHUNK_SIZE) {
      this._processTelemetrySlice(busesArray, 0, busesArray.length, now, srvNow, seenIds);
      this._pruneTelemetryTracks(now, seenIds, isPartial);
      return;
    }

    const ingestId = ++this._telemetryIngestId;
    let idx = 0;
    const stepChunk = () => {
      if (this._telemetryIngestId !== ingestId) return;
      const sliceNow = performance.now();
      const end = Math.min(idx + CHUNK_SIZE, busesArray.length);
      this._processTelemetrySlice(busesArray, idx, end, sliceNow, srvNow, seenIds);
      idx = end;
      if (idx < busesArray.length) {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(stepChunk);
        } else {
          setTimeout(stepChunk, 0);
        }
      } else {
        this._pruneTelemetryTracks(sliceNow, seenIds, isPartial);
      }
    };
    stepChunk();
  }

  _processTelemetrySlice(busesArray, startIdx, endIdx, now, srvNow, seenIds) {
    for (let i = startIdx; i < endIdx; i++) {
      try {
        const b = busesArray[i];
        if (!Array.isArray(b) || b.length < 5) continue;
        const id = b[0];
        seenIds.add(id);
        const plate = b[1];
        const route = b[2];
        const newLat = b[3];
        const newLng = b[4];
        const newHeading = b[5] || 0;
        const speedKmH = b[6] || 0;
        const typeCode = b[7];
        const nextStop = b[8] || '';
        const eta = b[9] || '';
        const isOffRoute = b[11] === 1;
        const isExpress = b[13] === 1;
        const routeParentId = b[14] || 0;
        const direction = b[15] || 'UP';
        const packetS = b[16] || 0;
        const speedMs = b[17] || (speedKmH * 1000) / 3600;
        const packetFixTs = b[18] || srvNow;
        const ageSec = b[18] ? Math.max(0, (srvNow - packetFixTs) / 1000) : (b[10] || 0);
        const isSnapped = b[19] === 1;
        const typeClass = b[20] || (isExpress ? 'express' : (typeCode === 1 ? 'ac' : 'standard'));
        const subFamily = b[21] || (typeClass === 'express' ? 'exp' : (typeClass === 'ac' ? 'ac' : (typeClass === 'feeder' ? 'mf' : 'std')));

        // Invalid coordinate guard (outside Karnataka or 0,0)
        if (!newLat || !newLng || newLat < 11.5 || newLat > 18.5 || newLng < 74.0 || newLng > 78.6) {
          continue;
        }

        let track = this.busTracks.get(id);

        if (!track) {
          track = {
            id,
            plate,
            route,
            routeParentId,
            pendingRouteId: null,
            pendingRouteCount: 0,
            direction,
            typeCode,
            typeClass,
            subFamily,
            isExpress,
            dispHist: [{ t: now, lat: newLat, lng: newLng }],
            isSnapped,
            isOffRoute,
            lat: newLat,
            lng: newLng,
            heading: newHeading,
            s: packetS,
            v: Math.min(MAX_SPEED_MS, speedMs),
            vTarget: Math.min(MAX_SPEED_MS, speedMs),
            fixTs: packetFixTs,
            lastFixReceivedTime: now,
            predStartAt: ageSec <= (this.liveMaxAgeSec || 120) ? (now - Math.min(45000, ageSec * 150)) : (now - 125000),
            firstSeenAt: now,
            segIdx: 0,
            opacity: 1.0,
            segMode: isSnapped ? 'polyline' : 'curve',
            segStartLat: newLat,
            segStartLng: newLng,
            segTargetLat: newLat,
            segTargetLng: newLng,
            segT: 1.0,
            segDuration: 15.0,
            fixHistory: [{ ts: packetFixTs, lat: newLat, lng: newLng, s: packetS, direction, speedKmH }],
            fixBuffer: [{ t: now - ageSec * 1000, ts: packetFixTs, lat: newLat, lng: newLng, s: packetS, direction, speedKmH, isSnapped }],
            isParked: false,
            isParkedAge: b[27] === 1,
            apiState: b[29] || (b[27] === 1 ? 'parked' : 'live'),
            hasRouteGeom: b[30] !== 0,
            isStopped: false,
            stoppedSince: null,
            isWaitingUpdate: false,
            lastMovingSpeedMs: speedMs > 0.5 ? Math.min(MAX_SPEED_MS, speedMs) : 0,
            maxAllowedSpeedMs: speedMs > 0.5 ? Math.min(MAX_SPEED_MS, speedMs * 1.15) : MAX_SPEED_MS,
            drSpeedMs: speedMs > 1.0 ? Math.min(MAX_SPEED_MS, speedMs) : 0,
            extrapStartAt: now,
            intervalSec: 16,
            interpFixMonoT: now - ageSec * 1000,
            renderLagSec: ageSec,
            glideFrom: null,
            glideTo: null,
            glideStartAt: now,
            glideDurMs: 16000,
            rawLat: newLat,
            rawLng: newLng,
            rawS: packetS,
            freshFixesReceived: 0,
            repeatedTimestampCount: 0,
            movedCount: 0,
            rawCoordChangedCount: 0,
            drSpeedMs: speedMs > 0.5 ? Math.min(MAX_SPEED_MS, speedMs) : 0,
            corrOffsetLat: 0,
            corrOffsetLng: 0,
            corrStartAt: now,
            nextStop,
            eta,
            ageSec
          };
          this.busTracks.set(id, track);

          if (routeParentId) {
            this.ensureRouteGeom(routeParentId);
          }
          continue;
        }

        // Preserve prior sync timestamps BEFORE mutating track metadata
        const prevFixReceivedTime = track.lastFixReceivedTime || now;
        const prevTrackAgeSec = track.ageSec || 0;

        // Update route identity immediately when a newer fix reports a route change
        let justSwitchedRoute = false;
        if (track.routeParentId !== routeParentId && packetFixTs >= track.fixTs) {
          track.routeParentId = routeParentId;
          track.route = route;
          track.pendingRouteId = null;
          track.pendingRouteCount = 0;
          justSwitchedRoute = true;
        } else if (packetFixTs >= track.fixTs) {
          track.route = route;
        }

        if (routeParentId && !this.routeGeoms.has(routeParentId)) {
          this.ensureRouteGeom(routeParentId);
        }

        track.plate = plate;
        track.typeCode = typeCode;
        track.typeClass = typeClass;
        track.subFamily = subFamily;
        track.isExpress = isExpress;
        track.nextStop = nextStop;
        track.eta = eta;
        track.ageSec = ageSec;
        track.apiState = b[29] || (b[27] === 1 ? 'parked' : 'live');
        track.isParkedAge = b[27] === 1;
        track.hasRouteGeom = b[30] !== 0;
        track.lastFixReceivedTime = now;
        if ((!track.drSpeedMs || track.drSpeedMs <= 1.0) && speedMs > 1.0 && !track.isStopped && !track.isParkedAge) {
          track.drSpeedMs = Math.min(MAX_SPEED_MS, speedMs);
        }

        // Retarget animation when a genuinely newer device timestamp arrives, or when coords changed >= 5m at same timestamp
        const rawMovedFromPrevM = haversineMeters(track.rawLat, track.rawLng, newLat, newLng);
        const sameTsCoordChanged = packetFixTs === track.fixTs && rawMovedFromPrevM >= 5;
        if (packetFixTs > track.fixTs || sameTsCoordChanged) {
          this.diagStats.fixesAccepted++;
          track.freshFixesReceived = (track.freshFixesReceived || 0) + 1;
          if (rawMovedFromPrevM > 5) {
            track.rawCoordChangedCount = (track.rawCoordChangedCount || 0) + 1;
          }
          const fixMonoT = now - ageSec * 1000;
          const dtFixSec = sameTsCoordChanged
            ? Math.max(5, (now - prevFixReceivedTime) / 1000)
            : Math.max(1, (packetFixTs - track.fixTs) / 1000);
          const jumpM = rawMovedFromPrevM;

          // Backend already runs 2-fix pendingJump confirmation; if a large jump arrives, accept & respawn cleanly instead of dropping future updates
          if ((jumpM / dtFixSec > 35) || (jumpM > 900 && dtFixSec < 25)) {
            track.lat = newLat;
            track.lng = newLng;
            track.rawLat = newLat;
            track.rawLng = newLng;
            track.s = packetS;
            track.rawS = packetS;
            track.fixTs = packetFixTs;
            track.predStartAt = now;
            track.interpFixMonoT = fixMonoT;
            track.lastFixReceivedTime = now;
            track.respawnFadeAt = now;
            track.isRespawnFrame = true;
            track.corrOffsetLat = 0;
            track.corrOffsetLng = 0;
            track.isStopped = false;
            track.isParked = false;
            track.fixBuffer = [{ t: fixMonoT, receivedAt: now, ts: packetFixTs, lat: newLat, lng: newLng, s: packetS, direction, speedKmH, isSnapped }];
            this.diagStats.positionsAppliedToTracks++;
            continue;
          }

          if (dtFixSec >= 2 && dtFixSec <= 180) {
            this.fixIntervals.push(dtFixSec);
            if (this.fixIntervals.length > 400) this.fixIntervals.shift();
          }

          track.fixHistory.push({ ts: packetFixTs, lat: newLat, lng: newLng, s: packetS, direction, speedKmH });
          if (track.fixHistory.length > 4) track.fixHistory.shift();

          if (!track.fixBuffer) track.fixBuffer = [];
          const lastBuf = track.fixBuffer[track.fixBuffer.length - 1];
          let pushedNewFix = false;
          if (!lastBuf || packetFixTs > lastBuf.ts || sameTsCoordChanged) {
            track.fixBuffer.push({ t: fixMonoT, receivedAt: now, ts: packetFixTs, lat: newLat, lng: newLng, s: packetS, direction, speedKmH, isSnapped });
            if (track.fixBuffer.length > 8) track.fixBuffer.shift();
            pushedNewFix = true;
          }

          // Stopped rule: ONLY when >= 2 NEW fixes have < 10m movement (and if implied speed < 2 km/h)
          const buf = track.fixBuffer;
          let stoppedNow = false;
          if (pushedNewFix && buf.length >= 2) {
            const prevFix = buf[buf.length - 2];
            const currFix = buf[buf.length - 1];
            const movedM = haversineMeters(prevFix.lat, prevFix.lng, currFix.lat, currFix.lng);
            const dtBufSec = sameTsCoordChanged
              ? Math.max(5, dtFixSec)
              : Math.max(1, (currFix.ts - prevFix.ts) / 1000);
            const impliedKmH = (movedM / dtBufSec) * 3.6;
            stoppedNow = movedM < 10 && (impliedKmH < 2 || (currFix.speedKmH || 0) < 2);
          } else if (!pushedNewFix) {
            stoppedNow = track.isStopped;
          }
          track.isStopped = !!stoppedNow;
          track.isParked = track.isStopped;
          if (stoppedNow) {
            if (!track.stoppedSince) track.stoppedSince = now;
          } else {
            track.stoppedSince = null;
          }

          const prevDirection = track.direction;
          const prevSnapped = track.isSnapped;
          const prevAgeSec = prevTrackAgeSec + (now - prevFixReceivedTime) / 1000;

          // Capture current displayed point BEFORE updating track metadata so segment switch has 0m jump
          const prevDisplayed = {
            lat: track.lat,
            lng: track.lng,
            s: track.s,
            monoT: track.interpFixMonoT || (lastBuf ? lastBuf.t : fixMonoT),
            direction: prevDirection,
            isSnapped: prevSnapped
          };

          track.direction = direction;
          track.isSnapped = isSnapped;
          track.isOffRoute = isOffRoute;
          track.rawLat = newLat;
          track.rawLng = newLng;
          track.rawS = packetS;
          track.fixTs = packetFixTs;
          track.lastFixReceivedTime = now;
          track.predStartAt = now;
          track.interpFixMonoT = fixMonoT;

          // Track real fix interval without artificial clamp
          if (dtFixSec >= 2 && dtFixSec <= 180) {
            track.intervalSec = dtFixSec;
          }

          // Respawn rule: gap > 1.5 km AND prior fix > 120s old -> 200ms fade respawn (excluded from continuous jump metric)
          const dispFromDisplayed = haversineMeters(track.lat, track.lng, newLat, newLng);
          if (dispFromDisplayed > 1500 && prevAgeSec > 120) {
            this.respawnCount++;
            if (!this.jumpLog) this.jumpLog = [];
            if (this.jumpLog.length < 100) {
              this.jumpLog.push({ route: track.route, plate: track.plate, stepM: Math.round(dispFromDisplayed), reason: 'respawn', isRespawn: true });
            }
            track.lat = newLat;
            track.lng = newLng;
            track.s = packetS;
            track.interpFixMonoT = fixMonoT;
            track.glideFrom = null;
            track.glideTo = null;
            track.respawnFadeAt = now;
            track.isRespawnFrame = true;
            track.segT = 1.0;
            track.v = 0;
            track.vTarget = 0;
            track.lastMovingSpeedMs = 0;
            track.maxAllowedSpeedMs = 0;
            continue;
          }

          if (track.isStopped) {
            track.v = 0;
            track.vTarget = 0;
            track.glideFrom = null;
            track.glideTo = null;
            track.segT = 1.0;
            if (dispFromDisplayed > 150) {
              track.lat = newLat;
              track.lng = newLng;
              track.s = packetS;
              track.respawnFadeAt = now;
              track.isRespawnFrame = true;
              track.stopTarget = null;
            } else if (dispFromDisplayed > 0.5) {
              track.stopTarget = {
                lat: newLat,
                lng: newLng,
                s: packetS,
                startLat: track.lat,
                startLng: track.lng,
                startS: track.s,
                startAt: now,
                durMs: Math.min(1500, Math.max(250, Math.round((dispFromDisplayed / 10) * 1000)))
              };
            } else {
              track.lat = newLat;
              track.lng = newLng;
              track.s = packetS;
              track.stopTarget = null;
            }
            continue;
          }
          track.stopTarget = null;

          // Set up per-bus real-fix glide using the REAL timestamp gap (never faster than 1.15x real speed)
          const prevFix = buf.length >= 2 ? buf[buf.length - 2] : null;
          const realGapMs = prevFix ? Math.max(1000, packetFixTs - prevFix.ts) : Math.max(1000, dtFixSec * 1000);
          const realDistM = prevFix ? haversineMeters(prevFix.lat, prevFix.lng, newLat, newLng) : 0;
          const realSpeedMs = Math.min(MAX_SPEED_MS, realDistM / (realGapMs / 1000));
          const dispDistM = haversineMeters(prevDisplayed.lat, prevDisplayed.lng, newLat, newLng);

          // If displayed icon fell far behind a nearly stationary bus, fade instead of racing
          if (dispDistM > 600 && dispDistM > realDistM * 2.2) {
            track.lat = newLat;
            track.lng = newLng;
            track.s = packetS;
            track.interpFixMonoT = fixMonoT;
            track.glideFrom = null;
            track.glideTo = null;
            track.respawnFadeAt = now;
            track.isRespawnFrame = true;
            track.segT = 1.0;
            track.v = 0;
            track.vTarget = 0;
            track.lastMovingSpeedMs = 0;
            track.maxAllowedSpeedMs = 0;
            continue;
          }

          const isDetour = b[23] === 1;
          const lowConfidence = b[24] === 1;
          const matchedPath = Array.isArray(b[25]) && b[25].length >= 2 ? b[25] : null;
          const isParkedAge = b[27] === 1;

          let trueArcM = realDistM;
          if (matchedPath) {
            let arc = 0;
            for (let k = 1; k < matchedPath.length; k++) {
              arc += haversineMeters(matchedPath[k - 1][0], matchedPath[k - 1][1], matchedPath[k][0], matchedPath[k][1]);
            }
            if (arc > 0.5) trueArcM = arc;
          } else if (prevFix && isSnapped && prevFix.isSnapped && direction === prevFix.direction && packetS > prevFix.s && (packetS - prevFix.s) <= (realDistM * 1.35 + 30)) {
            trueArcM = packetS - prevFix.s;
          }
          const trueArcSpeedMs = Math.min(MAX_SPEED_MS, trueArcM / (realGapMs / 1000));
          const maxAllowedMs = Math.max(0.5, trueArcSpeedMs * 1.15);
          const minDurForRealSpeedMs = (dispDistM / maxAllowedMs) * 1000;
          track.maxAllowedSpeedMs = Math.min(MAX_SPEED_MS, maxAllowedMs);
          if (track.v > track.maxAllowedSpeedMs) track.v = track.maxAllowedSpeedMs;
          track.isDetour = isDetour;
          track.lowConfidence = lowConfidence;
          track.isParkedAge = isParkedAge;
          track.apiState = b[29] || (isParkedAge ? 'parked' : 'live');
          track.hasRouteGeom = b[30] !== 0;
          track.lastMovingSpeedMs = trueArcSpeedMs;
          track.realSpeedMs = trueArcSpeedMs;
          track.isEstimatedSpeed = false;
          const baseSpd = trueArcSpeedMs > 0.5 ? trueArcSpeedMs : (speedMs > 0.5 ? speedMs : 0);
          track.drSpeedMs = Math.min(MAX_SPEED_MS, baseSpd, track.maxAllowedSpeedMs || MAX_SPEED_MS);
          track.vTarget = track.drSpeedMs;

          if (isParkedAge || this.isCachedMode) {
            // Parked (>30 min old) or cached mode: snap to latest fix
            track.lat = newLat;
            track.lng = newLng;
            track.s = packetS;
            track.stopTarget = null;
            track.glideFrom = null;
            track.glideTo = null;
            track.v = 0;
            track.isWaitingUpdate = true;
            continue;
          }

          const geom = this.routeGeoms.get(track.routeParentId);
          const corridor = geom ? (direction === 'DOWN' ? geom.down : geom.up) : null;
          const sameDirSnapped = !justSwitchedRoute && isSnapped && prevSnapped && prevDirection === direction;
          const overshotAhead = sameDirSnapped && packetS < track.s && (track.s - packetS) <= 150;
          if (overshotAhead) {
            // Reset s back to real GPS progress and converge smoothly to (newLat, newLng) without freezing
            track.s = packetS;
          }
          const directDistM = haversineMeters(track.lat, track.lng, newLat, newLng);
          if (directDistM > 150 || (lowConfidence && directDistM > 100)) {
            track.respawnFadeAt = now;
            track.isRespawnFrame = true;
            track.lat = newLat;
            track.lng = newLng;
            track.s = packetS;
            track.corrOffsetLat = 0;
            track.corrOffsetLng = 0;
            track.fixGlide = null;
          } else {
            track.corrOffsetLat = track.lat - newLat;
            track.corrOffsetLng = track.lng - newLng;
            track.corrStartAt = now;
            track.fixGlide = null;
          }
          this.diagStats.positionsAppliedToTracks++;
          track.isWaitingUpdate = false;

          const expectedInterval = Math.max(4, Math.min(45, dtFixSec));

          // Path rule per segment: polyline iff both fixes snap to same corridor and segment has no gap > 150m
          const canUsePolyline = !justSwitchedRoute && isSnapped && prevSnapped && prevDirection === direction &&
            corridor && corridor.points?.length >= 2 &&
            !hasGapGt150m(corridor, track.s, packetS) && packetS >= track.s;

          if (canUsePolyline) {
            track.segMode = 'polyline';
            const dist = Math.max(0, packetS - track.s);
            if (dist > 500) this.segGt500Polyline++;
            track.vTarget = Math.min(MAX_SPEED_MS, dist / expectedInterval);
            track.targetS = packetS;
          } else if (!isSnapped && dtFixSec > 60) {
            // Issue 6: no trustworthy geometry and gap > 60s -> do not glide across blocks; hold & ease at next fix
            track.lat = newLat;
            track.lng = newLng;
            track.s = packetS;
            track.respawnFadeAt = now;
            track.segT = 1.0;
            track.v = 0;
            track.vTarget = 0;
          } else {
            track.segMode = 'curve';
            track.segStartLat = track.lat;
            track.segStartLng = track.lng;
            track.segTargetLat = newLat;
            track.segTargetLng = newLng;
            track.segT = 0;
            const dist = dispFromDisplayed;
            if (dist > 500) this.segGt500Curve++;
            track.segDuration = Math.max(expectedInterval, dist / MAX_SPEED_MS);
            track.vTarget = Math.min(MAX_SPEED_MS, dist / track.segDuration);
          }
        }

        if (routeParentId && !this.routeGeoms.has(routeParentId)) {
          this.ensureRouteGeom(routeParentId);
        }
        if (packetFixTs <= track.fixTs) {
          this.diagStats.fixesUnchangedOrOlder++;
          track.repeatedTimestampCount = (track.repeatedTimestampCount || 0) + 1;
        }
      } catch {
        this.diagStats.perBusErrors++;
      }
    }
  }

  _pruneTelemetryTracks(now, seenIds, isPartial) {
    // Retain live, delayed, and parked buses up to 12 h
    const maxRetainSec = (this.maxRetainSec || 43200) + 60;
    for (const [tid, tr] of this.busTracks.entries()) {
      if (!isPartial && !seenIds.has(tid)) {
        this.busTracks.delete(tid);
        continue;
      }
      const age = (tr.ageSec || 0) + (now - (tr.lastFixReceivedTime || now)) / 1000;
      if (age > maxRetainSec) {
        this.busTracks.delete(tid);
      }
    }
  }

  computeDeadReckonPos(tr, corridor, elapsedSec, minS = null) {
    const spd = tr.drSpeedMs || 0;
    const distM = spd * Math.max(0, Math.min(120, elapsedSec));
    if (tr.isSnapped && corridor && corridor.points?.length >= 2 && Number.isFinite(tr.rawS)) {
      let targetS = tr.rawS + distM;
      if (Number.isFinite(minS)) targetS = Math.max(minS, targetS);
      targetS = Math.min(corridor.totalDist || targetS, targetS);
      const pts = corridor.points;
      const cum = corridor.cumDist;
      let seg = tr.segIdx || 0;
      if (seg >= pts.length - 1) seg = pts.length - 2;
      while (seg < pts.length - 2 && cum[seg + 1] < targetS) seg++;
      while (seg > 0 && cum[seg] > targetS) seg--;
      const pA = pts[seg];
      const pB = pts[seg + 1] || pA;
      const segLen = cum[seg + 1] - cum[seg];
      const ptT = segLen > 0 ? Math.max(0, Math.min(1, (targetS - cum[seg]) / segLen)) : 0;
      return {
        lat: pA[0] + ptT * (pB[0] - pA[0]),
        lng: pA[1] + ptT * (pB[1] - pA[1]),
        s: targetS,
        segIdx: seg,
        bearing: (pA[0] !== pB[0] || pA[1] !== pB[1])
          ? ((Math.atan2((pB[1] - pA[1]) * Math.cos(pA[0] * Math.PI / 180), pB[0] - pA[0]) * 180 / Math.PI) + 360) % 360
          : tr.heading
      };
    }
    const rad = (tr.heading || 0) * Math.PI / 180;
    return {
      lat: tr.rawLat + (distM * Math.cos(rad)) / METERS_PER_LAT,
      lng: tr.rawLng + (distM * Math.sin(rad)) / METERS_PER_LNG,
      s: tr.rawS || 0,
      segIdx: tr.segIdx || 0
    };
  }

  step(now, dt) {
    const filter = this.filter;
    this.geoJson.features.length = 0;
    this.ticksGeoJson.features.length = 0;
    const hidden = { stale: 0, filtered: 0, invalid: 0 };
    const vb = this.viewBounds;
    const srvNow = this.getServerNowMs();

    for (const [id, track] of this.busTracks.entries()) {
      const stepBeforeLat = track.lat;
      const stepBeforeLng = track.lng;
      if (!track.lat || !track.lng || track.lat < 11.5 || track.lat > 18.5 || track.lng < 74.0 || track.lng > 78.6) {
        hidden.invalid++;
        continue;
      }

      const isSelected = track.id === this.selectedBusId;
      const routeMatched = (this.selectedRouteNo && track.route === this.selectedRouteNo) ||
        (this.selectedRouteParentId && track.routeParentId === this.selectedRouteParentId);
      const dirMatched = !this.selectedDirectionFilter || (track.direction || 'UP') === this.selectedDirectionFilter;
      const isRouteMatch = this.selectedRouteBusIds.has(track.id) || (routeMatched && dirMatched);

      // Temporarily hide unrelated buses when a bus or route/direction is selected
      const hasActiveSelection = this.selectedBusId !== null || Boolean(this.selectedRouteNo || this.selectedRouteParentId || this.selectedDirectionFilter);
      if (hasActiveSelection && !isRouteMatch && !isSelected) {
        hidden.filtered++;
        continue;
      }

      // Selected route bypasses type filter so all buses of a searched route are drawn
      if (filter !== 'all' && track.typeClass !== filter && !isRouteMatch && !isSelected) {
        hidden.filtered++;
        continue;
      }
      if (filter === 'express' && this.subFilter !== 'all' && track.subFamily !== this.subFilter && !isRouteMatch && !isSelected) {
        hidden.filtered++;
        continue;
      }

      const isInView = !vb || isSelected || isRouteMatch ||
        (track.lng >= vb.west && track.lng <= vb.east && track.lat >= vb.south && track.lat <= vb.north);
      if (!isInView) {
        continue;
      }
      const trackDt = Math.min(1.0, Math.max(dt, (now - (track.lastSteppedAt || now)) / 1000));
      track.lastSteppedAt = now;

      const totalAge = track.fixTs ? Math.max(0, (srvNow - track.fixTs) / 1000) : (track.ageSec || 0);
      track.ageSec = Math.round(totalAge);

      const liveMax = this.liveMaxAgeSec || 120;
      const delayedMax = this.delayedMaxAgeSec || 1800;
      const hideMax = delayedMax;
      const isParkedBus = track.isParkedAge || totalAge > delayedMax;

      // Hysteresis: keep all live + delayed buses visible up to delayedMaxAgeSec (30 min), show again when <= liveMax
      const prevHidden = !!track.olderHidden;
      if (totalAge > hideMax) track.olderHidden = true;
      else if (totalAge <= liveMax) track.olderHidden = false;

      if (prevHidden && !track.olderHidden) {
        track.fadeInStartAt = now;
      }

      if (!this.showOlderBuses && track.olderHidden && !isSelected && !this.selectedRouteBusIds.has(track.id)) {
        hidden.stale++;
        continue;
      }

      track.isParkedDisplay = isParkedBus;
      track.isStale5m = !isParkedBus && totalAge > liveMax;
      if (this.showOlderBuses) {
        track.opacity = isParkedBus ? 0.45 : (track.isStale5m ? 0.65 : 1.0);
      } else if (totalAge > liveMax && totalAge <= hideMax) {
        // Gentle fade between liveMaxAgeSec and 10 min (600s) so depot/terminal buses don't pop on/off
        track.opacity = Math.max(0.55, 1.0 - 0.45 * ((totalAge - liveMax) / (hideMax - liveMax)));
      } else if (track.fadeInStartAt && (now - track.fadeInStartAt) < 1000) {
        track.opacity = Math.min(1.0, 0.1 + 0.9 * ((now - track.fadeInStartAt) / 1000));
      } else {
        track.opacity = 1.0;
      }

      if (now < this._tabResumeFadeUntil) {
        track.isRespawnFrame = true;
        track.respawnFadeAt = now;
      }

      if (this.isServerUnreachable || this.isCachedMode || track.isParked || track.isStopped) {
        track.v = 0;
        track.vTarget = 0;
        track.isWaitingUpdate = false;
        track.renderLagSec = track.interpFixMonoT ? Math.max(0, (now - track.interpFixMonoT) / 1000) : (track.ageSec || 0);
        if (this.isCachedMode || track.isParkedAge) {
          track.lat = track.rawLat;
          track.lng = track.rawLng;
          track.stopTarget = null;
        } else if (track.stopTarget) {
          const st = track.stopTarget;
          const su = Math.max(0, Math.min(1, (now - st.startAt) / Math.max(200, st.durMs)));
          const eased = 1 - Math.pow(1 - su, 2);
          const candLat = st.startLat + eased * (st.lat - st.startLat);
          const candLng = st.startLng + eased * (st.lng - st.startLng);
          const stepM = haversineMeters(track.lat, track.lng, candLat, candLng);
          if (stepM > 14.5 && !track.isRespawnFrame) {
            const frac = 14.5 / stepM;
            track.lat = track.lat + (candLat - track.lat) * frac;
            track.lng = track.lng + (candLng - track.lng) * frac;
          } else {
            track.lat = candLat;
            track.lng = candLng;
          }
          track.isRespawnFrame = false;
          if (su >= 1 && haversineMeters(track.lat, track.lng, st.lat, st.lng) < 1) {
            track.lat = st.lat;
            track.lng = st.lng;
            track.s = st.s;
            track.stopTarget = null;
          }
        }
      } else {
        const prevLat = track.lat;
        const prevLng = track.lng;
        const geom = this.routeGeoms.get(track.routeParentId);
        const corridor = geom ? (track.direction === 'DOWN' ? geom.down : geom.up) : null;

        let nextLat = prevLat;
        let nextLng = prevLng;
        let targetV = 0;

        // Lazy snap to loaded road corridor if initial fix wasn't pre-snapped
        if (!track.isSnapped && corridor && corridor.points?.length >= 2 && corridor.cumDist) {
          let bestIdx = 0;
          let bestD2 = Infinity;
          const pts = corridor.points;
          for (let k = 0; k < pts.length; k++) {
            const dLat = pts[k][0] - track.rawLat;
            const dLng = pts[k][1] - track.rawLng;
            const d2 = dLat * dLat + dLng * dLng;
            if (d2 < bestD2) { bestD2 = d2; bestIdx = k; }
          }
          if (bestD2 < 0.00001) { // within ~300m
            track.rawS = corridor.cumDist[bestIdx] || 0;
            track.s = track.rawS;
            track.segIdx = bestIdx;
            track.isSnapped = true;
          }
        }

        // Bounded micro dead-reckoning (strictly <= 20s & <= 250m) while actively moving
        // (both snapped on corridor and off-corridor/detour heading), otherwise converge to latest GPS point.
        const elapsedSec = track.fixTs ? Math.max(0, (srvNow - track.fixTs) / 1000) : (track.ageSec || 0);
        const predElapsedSec = track.predStartAt ? Math.max(0, (now - track.predStartAt) / 1000) : elapsedSec;
        const hasRealSpeed = Number.isFinite(track.drSpeedMs) && track.drSpeedMs > 1.0;
        const canMicroBridge = !track.isParkedAge && !track.isStopped && totalAge <= 60 && predElapsedSec <= 25 && hasRealSpeed;
        if (canMicroBridge) {
          const maxBridgeSec = track.drSpeedMs > 0 ? Math.min(20, 250 / track.drSpeedMs) : 20;
          const clampedSec = Math.min(maxBridgeSec, predElapsedSec);
          const drPos = this.computeDeadReckonPos(track, corridor, clampedSec, track.rawS);
          const distFromRaw = Number.isFinite(drPos.lat) && Number.isFinite(drPos.lng)
            ? haversineMeters(track.rawLat, track.rawLng, drPos.lat, drPos.lng)
            : Infinity;
          if (Number.isFinite(drPos.lat) && Number.isFinite(drPos.lng) && distFromRaw <= 260) {
            track.s = drPos.s;
            track.segIdx = drPos.segIdx;
            nextLat = drPos.lat;
            nextLng = drPos.lng;
            if (Number.isFinite(drPos.bearing)) track.heading = drPos.bearing;
            targetV = track.drSpeedMs;
          } else {
            nextLat = track.rawLat;
            nextLng = track.rawLng;
            targetV = 0;
          }
          track.isWaitingUpdate = false;
        } else {
          // Always converge smoothly to the genuine latest received GPS position (never freeze at prevLat/prevLng)
          nextLat = track.rawLat;
          nextLng = track.rawLng;
          track.s = track.rawS;
          targetV = 0;
          track.isWaitingUpdate = elapsedSec > 60;
        }

        // Critically-damped <=1.5s correction offset when a new fix arrives
        if (track.corrOffsetLat || track.corrOffsetLng) {
          const corrAgeSec = Math.max(0, (now - (track.corrStartAt || now)) / 1000);
          const damp = corrAgeSec >= 1.5 ? 0 : Math.exp(-corrAgeSec / 0.35);
          if (damp === 0) {
            track.corrOffsetLat = 0;
            track.corrOffsetLng = 0;
          } else {
            nextLat += track.corrOffsetLat * damp;
            nextLng += track.corrOffsetLng * damp;
          }
        }
        // True GPS fix age (never subtract dead-reckoning time to fake 0s!)
        track.renderLagSec = Math.round(elapsedSec);

        track.v = Math.max(0, Math.min(MAX_SPEED_MS, track.maxAllowedSpeedMs || MAX_SPEED_MS, targetV));
        // Frame jump guard: never jump > 15 m between consecutive continuous frames
        const stepM = haversineMeters(prevLat, prevLng, nextLat, nextLng);
        const frameSpeedCapMs = track.maxAllowedSpeedMs ? Math.min(MAX_SPEED_MS, track.maxAllowedSpeedMs) : MAX_SPEED_MS;
        const maxFrameM = Math.min(14.5, frameSpeedCapMs * Math.max(0.001, trackDt));
        if (stepM > maxFrameM && !track.isRespawnFrame) {
          if (!this.jumpLog) this.jumpLog = [];
          if (this.jumpLog.length < 100 && stepM > 14.5) {
            const reason = track.glideFrom && track.glideTo && track.glideFrom.direction !== track.glideTo.direction ? 'dirFlip' : 'snap';
            this.jumpLog.push({ route: track.route, plate: track.plate, stepM: Math.round(stepM), reason, isRespawn: false });
          }
          const frac = maxFrameM / stepM;
          track.lat = prevLat + (nextLat - prevLat) * frac;
          track.lng = prevLng + (nextLng - prevLng) * frac;
        } else {
          track.lat = nextLat;
          track.lng = nextLng;
        }
        track.isRespawnFrame = false;

        // Waiting-for-update buses must look identical to live ones
        if (track.isWaitingUpdate) {
          track.opacity = track.isStale5m ? 0.88 : 1.0;
        }

        // Heading from smoothed >=3s displayed movement; stopped buses keep last moving heading
        if (!track.dispHist) track.dispHist = [];
        const lastH = track.dispHist[track.dispHist.length - 1];
        if (!lastH || (now - lastH.t) >= 250) {
          track.dispHist.push({ t: now, lat: track.lat, lng: track.lng });
          while (track.dispHist.length > 2 && (now - track.dispHist[1].t) >= 3500) {
            track.dispHist.shift();
          }
        }
        const ref = track.dispHist[0];
        const wLatM = ref ? (track.lat - ref.lat) * METERS_PER_LAT : (track.lat - prevLat) * METERS_PER_LAT;
        const wLngM = ref ? (track.lng - ref.lng) * METERS_PER_LNG : (track.lng - prevLng) * METERS_PER_LNG;
        const wMovedM = Math.hypot(wLatM, wLngM);
        if (wMovedM > 1.5 && track.v >= 0.4) {
          const targetH = (Math.round(Math.atan2(wLngM, wLatM) * (180 / Math.PI)) + 360) % 360;
          const diff = shortestAngleDiff(targetH, track.heading);
          const maxTurn = 120 * trackDt;
          const stepH = Math.abs(diff) <= maxTurn ? diff : Math.sign(diff) * maxTurn;
          track.heading = Math.round((track.heading + stepH + 360) % 360);
        }
      }

      const suffix = (isSelected || isRouteMatch) ? '_selected' : '';
      const badgeImage = `badge_${track.typeClass}${suffix}`;
      const shortRoute = track._shortRoute || (track._shortRoute = deriveShortRoute(track.route));

      // Stable priority: selected > routeMatch > continuous visibility time > vehicleId hash (NEVER speed/position)
      const visAgeSec = Math.min(3600, Math.floor((now - track.firstSeenAt) / 1000));
      const idTie = ((track.id * 2654435761) >>> 0) / 4294967296;
      const sortKey = isSelected ? 100000 : (isRouteMatch ? 50000 : (visAgeSec + idTie));

      if (Math.abs(track.lat - stepBeforeLat) > 1e-7 || Math.abs(track.lng - stepBeforeLng) > 1e-7) {
        track.movedCount = (track.movedCount || 0) + 1;
      }

      let feat = track._feature;
      if (!feat) {
        feat = {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [track.lng, track.lat] },
          properties: {
            id: track.id,
            route: track.route,
            routeParentId: track.routeParentId,
            shortRoute,
            suffix,
            badgeImage,
            sortKey,
            serviceClass: track.typeClass,
            subFamily: track.subFamily || 'std',
            isSelected: isSelected ? 1 : 0,
            isRouteMatch: isRouteMatch ? 1 : 0,
            isDimmed: 0,
            isStale5m: track.isStale5m ? 1 : 0,
            isParkedDisplay: track.isParkedDisplay ? 1 : 0,
            hasRouteGeom: track.hasRouteGeom ? 1 : 0,
            ageMin: track.ageSec ? Math.round(track.ageSec / 60) : 0,
            opacity: track.opacity,
            isWaitingUpdate: track.isWaitingUpdate ? 1 : 0,
            heading: track.heading,
            speed: Math.round(track.v * 3.6),
            s: Math.round(track.s),
            isSnapped: track.isSnapped ? 1 : 0,
            rawLat: track.rawLat,
            rawLng: track.rawLng
          }
        };
        track._feature = feat;
      } else {
        feat.geometry.coordinates[0] = track.lng;
        feat.geometry.coordinates[1] = track.lat;
        const fp = feat.properties;
        fp.route = track.route;
        fp.routeParentId = track.routeParentId;
        fp.shortRoute = shortRoute;
        fp.suffix = suffix;
        fp.badgeImage = badgeImage;
        fp.sortKey = sortKey;
        fp.serviceClass = track.typeClass;
        fp.subFamily = track.subFamily || 'std';
        fp.isSelected = isSelected ? 1 : 0;
        fp.isRouteMatch = isRouteMatch ? 1 : 0;
        fp.isStale5m = track.isStale5m ? 1 : 0;
        fp.isParkedDisplay = track.isParkedDisplay ? 1 : 0;
        fp.hasRouteGeom = track.hasRouteGeom ? 1 : 0;
        fp.ageMin = track.ageSec ? Math.round(track.ageSec / 60) : 0;
        fp.opacity = track.opacity;
        fp.isWaitingUpdate = track.isWaitingUpdate ? 1 : 0;
        fp.heading = track.heading;
        fp.speed = Math.round(track.v * 3.6);
        fp.s = Math.round(track.s);
        fp.isSnapped = track.isSnapped ? 1 : 0;
        fp.rawLat = track.rawLat;
        fp.rawLng = track.rawLng;
      }
      this.geoJson.features.push(feat);

      if (isSelected && this.perfLevel < 3 && now - this.lastTrailTime >= 1000) {
        this.lastTrailTime = now;
        this.selectedBusTrail.push([track.lng, track.lat]);
        if (this.selectedBusTrail.length > 25) this.selectedBusTrail.shift();
        this.trailGeoJson.features[0].geometry.coordinates = this.selectedBusTrail;
      }
    }
    this.hiddenReasons = hidden;
  }

  getBus(id) {
    return this.busTracks.get(Number(id)) || null;
  }

  getFrozenBusDiagnostics(now = performance.now()) {
    const liveMax = this.liveMaxAgeSec || 120;
    let receivingFreshFixesCount = 0;
    let movingCount = 0;
    let receivingUpdatesButNotMovingCount = 0;
    let staleTimestampCount = 0;
    let repeatedTimestampTrackCount = 0;
    const frozenSample = [];

    for (const track of this.busTracks.values()) {
      const hasFresh = (track.freshFixesReceived || 0) > 0;
      const hasMoved = (track.movedCount || 0) > 0;
      if (hasFresh) receivingFreshFixesCount++;
      if (hasMoved) movingCount++;
      if ((track.repeatedTimestampCount || 0) > 0) repeatedTimestampTrackCount++;
      const age = (track.ageSec || 0);
      if (age > liveMax) staleTimestampCount++;

      const gapM = haversineMeters(track.lat, track.lng, track.rawLat, track.rawLng);
      if ((track.rawCoordChangedCount || 0) > 0 && !hasMoved && gapM > 15 && !track.isStopped && !track.isParkedAge) {
        receivingUpdatesButNotMovingCount++;
        if (frozenSample.length < 15) {
          frozenSample.push({
            id: track.id,
            plate: track.plate,
            route: track.route,
            isSnapped: track.isSnapped,
            isStopped: track.isStopped,
            gapM: Math.round(gapM),
            freshFixesReceived: track.freshFixesReceived,
            rawCoordChangedCount: track.rawCoordChangedCount,
            movedCount: track.movedCount,
          });
        }
      }
    }

    return {
      totalTracks: this.busTracks.size,
      receivingFreshFixesCount,
      movingCount,
      receivingUpdatesButNotMovingCount,
      staleTimestampCount,
      repeatedTimestampTrackCount,
      frozenSample,
    };
  }

  getDebugMetrics(lastPollBytes = 0) {
    const sorted = [...this.frameIntervals].sort((a, b) => a - b);
    const p95Frame = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.95)].toFixed(1) : this.frameTimeMs.toFixed(1);
    const maxFrame = sorted.length > 0 ? sorted[sorted.length - 1].toFixed(1) : this.frameTimeMs.toFixed(1);

    const now = performance.now();
    const ages = [];
    let snappedCount = 0;
    for (const track of this.busTracks.values()) {
      ages.push(track.ageSec + (now - track.lastFixReceivedTime) / 1000);
      if (track.isSnapped) snappedCount++;
    }
    ages.sort((a, b) => a - b);
    const p50Fix = ages.length > 0 ? ages[Math.floor(ages.length * 0.5)].toFixed(1) : '0.0';
    const p95Fix = ages.length > 0 ? ages[Math.floor(ages.length * 0.95)].toFixed(1) : '0.0';
    const sortedInt = [...this.fixIntervals].sort((a, b) => a - b);
    const medianFixInterval = sortedInt.length > 0 ? sortedInt[Math.floor(sortedInt.length * 0.5)].toFixed(1) : '15.0';

    return {
      fps: this.fps,
      p95FrameMs: p95Frame,
      maxFrameMs: maxFrame,
      longTasksCount: this.longTasksCount,
      maxLongTaskMs: this.maxLongTaskMs,
      renderedBusCount: this.geoJson.features.length,
      totalBusCount: this.busTracks.size,
      snappedBusCount: snappedCount,
      interpMs: this.interpMs.toFixed(2),
      sourceUpdateMs: (this.sourceUpdateMs || 0).toFixed(2),
      pollBytes: lastPollBytes,
      p50FixSec: p50Fix,
      p95FixSec: p95Fix,
      medianFixIntervalSec: medianFixInterval,
      respawnCount: this.respawnCount,
      segGt500Polyline: this.segGt500Polyline,
      segGt500Curve: this.segGt500Curve
    };
  }
}
