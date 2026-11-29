import { routeStore } from './routeStore.js';
import { gtfsLookup } from './gtfsLookup.js';
import { busRadar } from './busRadar.js';
import { bmtc } from './bmtcClient.js';
import { distanceMeters } from './routePathService.js';

function normStopName(s = '') {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function hmToMin(hm) {
  const m = String(hm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function minToHm(totalMin) {
  const m = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

export function getCurrentIstMin() {
  const hm = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date());
  return hmToMin(hm) ?? 0;
}

class JourneyPlanner {
  constructor() {
    this.built = false;
    this.routeToStops = new Map(); // pid -> Set<stopId>
    this.transfers = new Map(); // stopId -> [{ toId, walkM, walkMin }]
    this.lastStopsCount = 0;
    this.stationTimetableCache = new Map(); // `${from}:${to}:${hour}` -> { ts, data }
    this.fareRoutesCache = new Map(); // `${from}:${to}` -> { ts, data }
  }

  async getStationTimetableCached(fromId, toId, hour) {
    const key = `${fromId}:${toId}:${hour}`;
    const now = Date.now();
    const hit = this.stationTimetableCache.get(key);
    if (hit && now - hit.ts < 6 * 3600 * 1000) return hit.data;
    try {
      const todayIst = new Date(now + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
      const res = await bmtc.post('GetTimetableByStation_v4', {
        fromStationId: Number(fromId),
        toStationId: Number(toId),
        p_startdate: `${todayIst} ${String(hour).padStart(2, '0')}:00`,
        p_enddate: `${todayIst} 23:59`,
        p_isshortesttime: 2,
        p_routeid: '',
        p_date: `${todayIst} ${String(hour).padStart(2, '0')}:00`
      }, 6000, 0);
      const list = Array.isArray(res?.data) ? res.data : [];
      this.stationTimetableCache.set(key, { ts: now, data: list });
      return list;
    } catch {
      return [];
    }
  }

  async getFareRoutesCached(fromId, toId) {
    const key = `${fromId}:${toId}`;
    const now = Date.now();
    const hit = this.fareRoutesCache.get(key);
    if (hit && now - hit.ts < 6 * 3600 * 1000) return hit.data;
    try {
      const list = await bmtc.getFareRoutes(fromId, toId);
      this.fareRoutesCache.set(key, { ts: now, data: Array.isArray(list) ? list : [] });
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  ensureIndex() {
    const curStops = routeStore.stops.size;
    if (this.built && curStops === this.lastStopsCount) return;
    this.lastStopsCount = curStops;
    this.routeToStops.clear();
    this.transfers.clear();

    const stopsArr = Array.from(routeStore.stops.values());
    for (const s of stopsArr) {
      for (const pid of (s.routes || [])) {
        if (!this.routeToStops.has(pid)) this.routeToStops.set(pid, new Set());
        this.routeToStops.get(pid).add(s.id);
      }
    }

    // Spatial grid (0.003 deg ~ 330m) for <=300m transfer graph + same-name stops
    const grid = new Map();
    const byName = new Map();
    for (const s of stopsArr) {
      const gx = Math.floor(s.lng / 0.003);
      const gy = Math.floor(s.lat / 0.003);
      const gk = `${gx},${gy}`;
      if (!grid.has(gk)) grid.set(gk, []);
      grid.get(gk).push(s);
      const nk = normStopName(s.name);
      if (nk.length >= 4) {
        if (!byName.has(nk)) byName.set(nk, []);
        byName.get(nk).push(s);
      }
    }

    for (const s of stopsArr) {
      const links = new Map();
      const gx = Math.floor(s.lng / 0.003);
      const gy = Math.floor(s.lat / 0.003);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const cell = grid.get(`${gx + dx},${gy + dy}`);
          if (!cell) continue;
          for (const other of cell) {
            if (other.id === s.id) continue;
            const d = distanceMeters(s.lat, s.lng, other.lat, other.lng);
            if (d <= 300) {
              links.set(other.id, { toId: other.id, walkM: Math.round(d), walkMin: Math.max(1, Math.ceil(d / 70)) });
            }
          }
        }
      }
      const sameName = byName.get(normStopName(s.name)) || [];
      for (const other of sameName) {
        if (other.id === s.id || links.has(other.id)) continue;
        const d = distanceMeters(s.lat, s.lng, other.lat, other.lng);
        if (d <= 600) {
          links.set(other.id, { toId: other.id, walkM: Math.round(d), walkMin: Math.max(1, Math.ceil(d / 70)) });
        }
      }
      if (links.size > 0) this.transfers.set(s.id, Array.from(links.values()));
    }

    this.built = true;
  }

  getNextDepartureAndWait(pid, routeNo, afterMin) {
    const liveCount = busRadar.getBusesForRoute(pid).filter(b => b.isOnDuty !== false).length;
    if (liveCount > 0) {
      const waitMin = Math.min(15, Math.max(2, Math.round(45 / liveCount)));
      return { depMin: afterMin + waitMin, waitMin, source: 'live' };
    }
    const deps = gtfsLookup.getScheduledDepartures(routeNo);
    if (Array.isArray(deps) && deps.length > 0) {
      for (const d of deps) {
        const m = hmToMin(d);
        if (m !== null && m >= afterMin && (m - afterMin) <= 45) {
          return { depMin: m, waitMin: m - afterMin, source: 'timetable' };
        }
      }
    }
    const defaultWait = 10;
    return { depMin: afterMin + defaultWait, waitMin: defaultWait, source: 'estimated' };
  }

  getCategorySpeedMPerMin(routeNo = '') {
    const rn = String(routeNo || '').toUpperCase();
    // Measured from live fleet: ac=21.6 km/h, express=18.8 km/h, feeder=14.7 km/h, standard=15.7 km/h
    if (rn.startsWith('V-') || rn.startsWith('KIA-')) return (21.6 * 1000) / 60;
    if (rn.includes('EXP') || /^500/.test(rn) || /^G-/.test(rn) || rn.includes('KBS')) return (18.8 * 1000) / 60;
    if (rn.startsWith('MF')) return (14.7 * 1000) / 60;
    return (15.7 * 1000) / 60;
  }

  estimateLeg(pid, routeNo, boardStop, alightStop) {
    const speedMPerMin = this.getCategorySpeedMPerMin(routeNo);
    const rStops = routeStore.routeStops.get(pid);
    if (rStops) {
      for (const [dir, list] of [['UP', rStops.up], ['DOWN', rStops.down]]) {
        if (!Array.isArray(list)) continue;
        const i0 = list.findIndex(x => Number(x.stationid || x.stationId) === boardStop.id);
        const i1 = list.findIndex(x => Number(x.stationid || x.stationId) === alightStop.id);
        if (i0 !== -1 && i1 !== -1 && i0 < i1) {
          let distM = 0;
          for (let i = i0; i < i1; i++) {
            distM += distanceMeters(
              parseFloat(list[i].centerlat || list[i].latitude),
              parseFloat(list[i].centerlong || list[i].longitude),
              parseFloat(list[i + 1].centerlat || list[i + 1].latitude),
              parseFloat(list[i + 1].centerlong || list[i + 1].longitude)
            );
          }
          const hops = i1 - i0;
          return {
            valid: true,
            dir,
            stopsCount: hops,
            distKm: Number((distM / 1000).toFixed(1)),
            rideMin: Math.max(2, Math.round(distM / speedMPerMin + hops * 0.25))
          };
        }
      }
    }
    const straightM = distanceMeters(boardStop.lat, boardStop.lng, alightStop.lat, alightStop.lng);
    const estM = straightM * 1.25;
    const hops = Math.max(2, Math.round(estM / 600));
    return {
      valid: true,
      dir: 'UP',
      stopsCount: hops,
      distKm: Number((estM / 1000).toFixed(1)),
      rideMin: Math.max(3, Math.round(estM / speedMPerMin + hops * 0.25))
    };
  }

  async plan(fromStopId, toStopId, depTimeStr = null) {
    this.ensureIndex();
    const fromId = Number(fromStopId);
    const toId = Number(toStopId);
    if (!fromId || !toId) return { error: 'Origin and destination stop IDs are required.', options: [] };
    if (fromId === toId) return { error: 'Origin and destination are the same stop.', options: [] };

    const fromStop = routeStore.stops.get(fromId);
    const toStop = routeStore.stops.get(toId);
    if (!fromStop || !toStop) return { error: 'Selected stop not found.', options: [] };

    const startMin = (depTimeStr && hmToMin(depTimeStr) !== null) ? hmToMin(depTimeStr) : getCurrentIstMin();

    const targetStops = new Map([[toId, 0]]);
    for (const tr of (this.transfers.get(toId) || [])) targetStops.set(tr.toId, tr.walkM);

    const best = new Map();
    const seedStops = new Map([[fromId, 0]]);
    for (const tr of (this.transfers.get(fromId) || [])) seedStops.set(tr.toId, tr.walkM);

    let frontier = new Map();
    for (const [sid, wM] of seedStops.entries()) {
      const wMin = wM > 0 ? Math.max(1, Math.ceil(wM / 70)) : 0;
      const state = { arrMin: startMin + wMin, legs: [], walkM: wM };
      best.set(sid, state);
      frontier.set(sid, state);
    }

    const solutions = [];
    const seenRouteSigs = new Set();

    for (let round = 0; round < 3; round++) {
      // Collect candidate routes from frontier stops, prioritizing routes with live buses / high stop count
      const routesToBoard = new Map(); // pid -> { boardStop, boardState }
      for (const [sid, st] of frontier.entries()) {
        const stopObj = routeStore.stops.get(sid);
        if (!stopObj) continue;
        for (const pid of (stopObj.routes || [])) {
          if (st.legs.some(l => l.routeId === pid)) continue;
          const prev = routesToBoard.get(pid);
          if (!prev || st.arrMin < prev.boardState.arrMin) {
            routesToBoard.set(pid, { boardStop: stopObj, boardState: st });
          }
        }
      }

      const nextFrontier = new Map();
      // Cap scanned routes per round for <50ms latency (prioritize routes near target or with live buses)
      const routeEntries = Array.from(routesToBoard.entries())
        .sort((a, b) => {
          const aHasTarget = Array.from(targetStops.keys()).some(tid => this.routeToStops.get(a[0])?.has(tid)) ? 1 : 0;
          const bHasTarget = Array.from(targetStops.keys()).some(tid => this.routeToStops.get(b[0])?.has(tid)) ? 1 : 0;
          if (bHasTarget !== aHasTarget) return bHasTarget - aHasTarget;
          return (this.routeToStops.get(b[0])?.size || 0) - (this.routeToStops.get(a[0])?.size || 0);
        })
        .slice(0, 120);

      for (const [pid, { boardStop, boardState }] of routeEntries) {
        const rInfo = routeStore.getRoute(pid);
        const routeNo = rInfo?.routeNo || String(pid);
        const { depMin, waitMin, source } = this.getNextDepartureAndWait(pid, routeNo, boardState.arrMin);
        const stopSet = this.routeToStops.get(pid);
        if (!stopSet) continue;

        for (const sid of stopSet) {
          if (sid === boardStop.id) continue;
          const alightStop = routeStore.stops.get(sid);
          if (!alightStop) continue;

          // Only expand stops that move closer to destination or are major hubs (>=15 routes) or targetStops
          const isTarget = targetStops.has(sid);
          if (!isTarget && round >= 2) continue;
          if (!isTarget && alightStop.routes.size < 15) continue;

          const legEst = this.estimateLeg(pid, routeNo, boardStop, alightStop);
          const arrMin = depMin + legEst.rideMin;
          const leg = {
            routeId: pid,
            routeNo,
            direction: legEst.dir,
            boardStopId: boardStop.id,
            boardStopName: boardStop.name,
            alightStopId: sid,
            alightStopName: alightStop.name,
            stopsCount: legEst.stopsCount,
            distKm: legEst.distKm,
            waitMin,
            rideMin: legEst.rideMin,
            depTime: minToHm(depMin),
            arrTime: minToHm(arrMin),
            depMin,
            arrMin,
            scheduleType: source,
            walkM: boardState.legs.length === 0 ? boardState.walkM : 0
          };

          const newLegs = [...boardState.legs, leg];
          if (isTarget) {
            const endWalkM = targetStops.get(sid);
            const endWalkMin = endWalkM > 0 ? Math.max(1, Math.ceil(endWalkM / 70)) : 0;
            const finalArr = arrMin + endWalkMin;
            const sig = newLegs.map(l => l.routeNo).join('->');
            if (!seenRouteSigs.has(sig)) {
              seenRouteSigs.add(sig);
              solutions.push({
                transfers: newLegs.length - 1,
                totalMin: Math.max(1, finalArr - startMin),
                arrMin: finalArr,
                arrTime: minToHm(finalArr),
                walkM: boardState.walkM + endWalkM,
                legs: newLegs
              });
            }
          }

          const existing = best.get(sid);
          if (!existing || arrMin < existing.arrMin) {
            const newState = { arrMin, legs: newLegs, walkM: boardState.walkM };
            best.set(sid, newState);
            nextFrontier.set(sid, newState);
          }
        }
      }

      if (round < 2) {
        const expanded = new Map(nextFrontier);
        for (const [sid, st] of nextFrontier.entries()) {
          for (const tr of (this.transfers.get(sid) || [])) {
            const arrAfterWalk = st.arrMin + tr.walkMin;
            const cur = best.get(tr.toId);
            if (!cur || arrAfterWalk < cur.arrMin) {
              const wState = { arrMin: arrAfterWalk, legs: st.legs, walkM: st.walkM + tr.walkM };
              best.set(tr.toId, wState);
              expanded.set(tr.toId, wState);
            }
          }
        }
        frontier = expanded;
      }
      if (solutions.length >= 25) break;
    }

    solutions.sort((a, b) => a.arrMin - b.arrMin || a.transfers - b.transfers || a.walkM - b.walkM);
    const top = solutions.slice(0, 5);

    const hour = Math.floor(startMin / 60) % 24;
    for (const opt of top) {
      for (const leg of opt.legs) {
        if (leg.type !== 'ride') continue;
        const [ttList, fareList] = await Promise.all([
          this.getStationTimetableCached(leg.fromStopId, leg.toStopId, hour),
          this.getFareRoutesCached(leg.fromStopId, leg.toStopId)
        ]);
        const rNoNorm = String(leg.routeNo || '').toUpperCase().replace(/\s+(UP|DOWN)$/i, '').trim();
        const ttHit = ttList.find(t => String(t.routeno || '').toUpperCase().replace(/\s+(UP|DOWN)$/i, '').trim() === rNoNorm);
        if (ttHit) {
          const secs = Number(ttHit.apptimesecs);
          if (secs > 60) leg.durationMin = Math.max(2, Math.round(secs / 60));
          if (Number(ttHit.distance) > 0) leg.distanceKm = Number(Number(ttHit.distance).toFixed(1));
          if (leg.scheduleType !== 'live') leg.scheduleType = 'timetable';
        }
        const fHit = fareList.find(f => String(f.routeno || '').toUpperCase().replace(/\s+(UP|DOWN)$/i, '').trim() === rNoNorm);
        if (fHit && Number(fHit.todistance) > 0 && !ttHit) {
          leg.distanceKm = Number(Math.max(0.5, Number(fHit.todistance) - Number(fHit.fromdistance || 0)).toFixed(1));
        }
      }
      const leg0 = opt.legs[0];
      if (!leg0) continue;
      const liveBuses = busRadar.getBusesForRoute(leg0.routeId)
        .filter(b => b.isOnDuty !== false && b.direction === leg0.direction)
        .sort((a, b) => a.ageSec - b.ageSec);
      if (liveBuses.length > 0) {
        const b0 = liveBuses[0];
        leg0.liveBus = { id: b0.id, plate: b0.plate, eta: b0.eta || null, speed: b0.speed || 0 };
        leg0.scheduleType = 'live';
      }
    }

    return { fromStopId: fromId, toStopId: toId, depTime: minToHm(startMin), options: top };
  }
}

export const journeyPlanner = new JourneyPlanner();
