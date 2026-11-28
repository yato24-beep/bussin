import { routeStore } from './routeStore.js';
import { busRadar } from './busRadar.js';
import { calculateFare, haversineDistance } from './fareCalculator.js';
import { bmtc } from './bmtcClient.js';

function getSiblingStops(stopId) {
  const origin = routeStore.stops.get(stopId);
  if (!origin) return [];
  const siblings = [origin];
  const originClean = origin.name.toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const s of routeStore.stops.values()) {
    if (s.id === stopId) continue;
    const sClean = s.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (sClean === originClean || (sClean.length > 5 && (sClean.includes(originClean) || originClean.includes(sClean)))) {
      siblings.push(s);
      continue;
    }
    const dist = haversineDistance(origin.lat, origin.lng, s.lat, s.lng);
    if (dist < 0.65) {
      siblings.push(s);
    }
  }
  return siblings;
}

export async function findDirectBuses(fromStopId, toStopId) {
  const fromId = Number(fromStopId);
  const toId = Number(toStopId);

  if (!fromId || !toId || fromId === toId) {
    return [];
  }

  const fromStops = getSiblingStops(fromId);
  const toStops = getSiblingStops(toId);

  if (fromStops.length === 0 || toStops.length === 0) {
    return [];
  }

  const fromIds = new Set(fromStops.map(s => s.id));
  const toIds = new Set(toStops.map(s => s.id));

  // Find candidate route IDs that serve any fromId and any toId
  const candidateSet = new Set();
  for (const fs of fromStops) {
    for (const rId of fs.routes) {
      for (const ts of toStops) {
        if (ts.routes.has(rId)) {
          candidateSet.add(rId);
        }
      }
    }
  }

  // Prioritize candidates: first those with live buses, then those with cached route stops
  const sortedCandidates = Array.from(candidateSet).sort((a, b) => {
    const aLive = busRadar.getBusesForRoute(a).length;
    const bLive = busRadar.getBusesForRoute(b).length;
    if (bLive !== aLive) return bLive - aLive;
    const aCached = routeStore.routeStops.has(a) ? 1 : 0;
    const bCached = routeStore.routeStops.has(b) ? 1 : 0;
    return bCached - aCached;
  }).slice(0, 10); // Limit to top 10 candidates for blazing fast response

  // Pre-calculate fare once for the pair
  const baseFarePromise = calculateFare({
    fromStationId: fromId,
    toStationId: toId,
    busType: 'Standard',
    distanceKm: 10
  });

  // Evaluate candidate routes in parallel
  const matchPromises = sortedCandidates.map(async (rId) => {
    let rStops = routeStore.routeStops.get(rId);
    if (!rStops) {
      try {
        const details = await bmtc.getRouteDetails(rId, 0);
        const upStops = details?.up?.data || [];
        const downStops = details?.down?.data || [];
        routeStore.indexRouteStops(rId, upStops, downStops);
        rStops = routeStore.routeStops.get(rId);
      } catch {
        return null;
      }
    }

    if (!rStops) return null;

    const routeInfo = routeStore.getRoute(rId);
    const routeNo = routeInfo ? routeInfo.routeNo : String(rId);

    const checkDir = (stopsList, dirName) => {
      if (!Array.isArray(stopsList)) return null;
      let idxFrom = -1;
      let matchedFromId = null;
      let idxTo = -1;
      let matchedToId = null;

      for (let i = 0; i < stopsList.length; i++) {
        const sid = Number(stopsList[i].stationid || stopsList[i].stationId);
        if (fromIds.has(sid) && idxFrom === -1) {
          idxFrom = i;
          matchedFromId = sid;
        }
        if (toIds.has(sid) && idxFrom !== -1 && i > idxFrom) {
          idxTo = i;
          matchedToId = sid;
          break;
        }
      }

      if (idxFrom !== -1 && idxTo !== -1 && idxFrom < idxTo) {
        return {
          dir: dirName,
          fromIndex: idxFrom,
          toIndex: idxTo,
          matchedFromId,
          matchedToId,
          stops: stopsList.slice(idxFrom, idxTo + 1)
        };
      }
      return null;
    };

    const match = checkDir(rStops.up, 'UP') || checkDir(rStops.down, 'DOWN');
    if (!match) return null;

    let totalDist = 0;
    for (let i = 0; i < match.stops.length - 1; i++) {
      const s1 = match.stops[i];
      const s2 = match.stops[i + 1];
      const d = haversineDistance(
        parseFloat(s1.centerlat || s1.latitude),
        parseFloat(s1.centerlong || s1.longitude),
        parseFloat(s2.centerlat || s2.latitude),
        parseFloat(s2.centerlong || s2.longitude)
      );
      totalDist += isNaN(d) ? 0.8 : d;
    }

    const stopCount = match.stops.length;
    const baseFare = await baseFarePromise;
    const estimatedDurationMin = Math.round(totalDist * 2.8 + (stopCount * 0.75));
    const activeBuses = busRadar.getBusesForRoute(rId);

    return {
      routeId: rId,
      routeNo,
      routeName: routeInfo ? routeInfo.routeName : '',
      direction: match.dir,
      stopCount,
      distanceKm: parseFloat(totalDist.toFixed(1)),
      estimatedFare: baseFare.fare,
      fareLabel: baseFare.label,
      fareTooltip: baseFare.tooltip || 'Official Tariff',
      isOfficialFare: baseFare.isOfficial,
      estimatedDurationMin,
      activeBusesCount: activeBuses.length,
      liveBuses: activeBuses.slice(0, 4).map(b => ({
        id: b.id,
        plate: b.plate,
        type: b.typeName,
        speed: b.speed,
        heading: b.heading,
        nextStop: b.nextStop,
        eta: b.eta,
        ageSec: b.ageSec
      }))
    };
  });

  const resolved = await Promise.all(matchPromises);
  const matches = resolved.filter(Boolean);

  matches.sort((a, b) => {
    if (b.activeBusesCount !== a.activeBusesCount) {
      return b.activeBusesCount - a.activeBusesCount;
    }
    return a.stopCount - b.stopCount;
  });

  return matches;
}
