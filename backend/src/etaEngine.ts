import { busState, STATE_PARKED } from './busState.js';
import { geometryStore } from './geometryStore.js';
import { getIstHour } from './sources/tokenBucket.js';

export interface EtaPrediction {
  etaSec: number;
  etaMin: number;
  source: 'reported' | 'predicted' | 'scheduled';
}

const lastEtaByBusStop = new Map<string, number>();

/**
 * Computes monotone smoothed ETA from bus to stop using:
 * - BMTC reported ETA string when present and plausible
 * - Otherwise remaining along-route distance integrated over learned segment speed profile
 *   blended with current observed speed + stop dwell (15s per intermediate stop)
 */
export function computeMonotoneEta(
  busSlot: number,
  targetStopS: number,
  intermediateStops = 1,
  reportedEtaStr = ''
): EtaPrediction | null {
  const busS = busState.s[busSlot];
  if (!Number.isFinite(targetStopS) || targetStopS <= busS) return null;

  const busId = busState.ids[busSlot];
  const routeId = busState.routeParentId[busSlot];
  const remM = Math.max(0, targetStopS - busS);

  // Check reported BMTC ETA if numeric minutes
  let reportedSec: number | null = null;
  if (reportedEtaStr) {
    const m = String(reportedEtaStr).match(/(\d+)\s*min/i);
    if (m) reportedSec = parseInt(m[1], 10) * 60;
  }

  const profileSpeed = busState.getRouteHourSpeed(routeId, getIstHour());
  const curObs = busState.obsSpeedMs[busSlot];
  const blendedSpeed = curObs > 1.0 ? (curObs * 0.55 + profileSpeed * 0.45) : profileSpeed;
  const dwellSec = Math.max(0, intermediateStops) * 15;
  const rawPredSec = Math.max(15, Math.round(remM / Math.max(1.5, blendedSpeed) + dwellSec));

  const key = `${busId}:${Math.round(targetStopS)}`;
  const prevSec = lastEtaByBusStop.get(key);
  let finalSec = reportedSec !== null ? reportedSec : rawPredSec;
  if (prevSec !== undefined && Math.abs(finalSec - prevSec) > 120 && remM < 1500) {
    // Monotone smoothing to avoid jumping ETAs
    finalSec = Math.round(prevSec * 0.6 + finalSec * 0.4);
  }
  finalSec = Math.max(0, finalSec);
  lastEtaByBusStop.set(key, finalSec);
  if (lastEtaByBusStop.size > 5000) {
    lastEtaByBusStop.delete(lastEtaByBusStop.keys().next().value!);
  }

  return {
    etaSec: finalSec,
    etaMin: Math.max(1, Math.round(finalSec / 60)),
    source: reportedSec !== null ? 'reported' : 'predicted'
  };
}

export function getStopArrivals(stopId: number) {
  const arrivals: any[] = [];
  const slots = busState.getDeduplicatedSlots();
  for (const slot of slots) {
    if (busState.state[slot] === STATE_PARKED) continue;
    const rid = busState.routeParentId[slot];
    const dir = busState.direction[slot] === 1 ? 'DOWN' : 'UP';
    const stops = geometryStore.getStopsWithS(rid, dir);
    if (!stops.length) continue;
    const idx = stops.findIndex(st => st.id === stopId);
    if (idx < 0) continue;
    const target = stops[idx];
    const busS = busState.s[slot];
    if (target.s <= busS) continue; // Bus already passed this stop
    const interStops = stops.filter(st => st.s > busS && st.s < target.s).length;
    const eta = computeMonotoneEta(slot, target.s, interStops, busState.etas[slot]);
    if (!eta) continue;
    arrivals.push({
      vehicleId: busState.ids[slot],
      plate: busState.plates[slot],
      routeId: rid,
      routeNo: busState.routeNos[slot],
      direction: dir,
      remainingM: Math.round(target.s - busS),
      etaSec: eta.etaSec,
      etaMin: eta.etaMin,
      etaSource: eta.source,
      speedKmh: Math.round(busState.obsSpeedMs[slot] * 3.6),
      fixTs: busState.fixTs[slot]
    });
  }
  arrivals.sort((a, b) => a.etaSec - b.etaSec);
  return arrivals;
}

export function getBusUpcomingStops(busId: number) {
  const slot = busState.idToSlot.get(busId);
  if (slot === undefined) return [];
  const rid = busState.routeParentId[slot];
  const dir = busState.direction[slot] === 1 ? 'DOWN' : 'UP';
  const stops = geometryStore.getStopsWithS(rid, dir);
  const busS = busState.s[slot];
  const upcoming: any[] = [];
  let inter = 0;
  for (const st of stops) {
    if (st.s <= busS) continue;
    const eta = computeMonotoneEta(slot, st.s, inter++, busState.etas[slot]);
    if (!eta) continue;
    upcoming.push({
      stopId: st.id,
      stopName: st.name,
      lat: st.lat,
      lng: st.lng,
      remainingM: Math.round(st.s - busS),
      etaSec: eta.etaSec,
      etaMin: eta.etaMin,
      etaSource: eta.source
    });
    if (upcoming.length >= 12) break;
  }
  return upcoming;
}
