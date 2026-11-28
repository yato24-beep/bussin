const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * DEG_TO_RAD);

export function getCurrentIstHm() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date());
}

/**
 * Formats an upstream timestamp ("YYYY-MM-DD HH:MM:SS" or "HH:MM") or client ETA
 * in Asia/Kolkata as "16:31 · in 7 min", or "waiting · 2–5 min" when stopped.
 */
export function formatEtaDisplayIst(rawEta, clientEta, isStopped = false) {
  if (isStopped) {
    const baseMin = clientEta?.etaSec ? Math.max(1, Math.round(clientEta.etaSec / 60)) : 2;
    return `waiting · ${baseMin}–${baseMin + 3} min`;
  }
  const str = String(rawEta || '').trim();
  const m = str.match(/(\d{2}):(\d{2})(?::\d{2})?/);
  if (m) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const istNow = getCurrentIstHm();
    const [nowH, nowM] = istNow.split(':').map(Number);
    let diffMin = (hh * 60 + mm) - (nowH * 60 + nowM);
    if (diffMin < -720) diffMin += 1440;
    const hmStr = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    if (diffMin >= 0 && diffMin <= 180) {
      return diffMin <= 1 ? `${hmStr} · arriving` : `${hmStr} · in ${diffMin} min`;
    }
    return hmStr;
  }
  if (clientEta?.etaSec) {
    const nowPlus = new Date(Date.now() + clientEta.etaSec * 1000);
    const hmStr = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(nowPlus);
    const mins = Math.max(1, Math.round(clientEta.etaSec / 60));
    return `${hmStr} · in ${mins} min`;
  }
  return 'est. 3–5 min';
}

export function haversineM(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  return Math.hypot(dx, dy);
}

/**
 * Computes next stop and per-stop ETAs from a bus's displayed position,
 * route stops array, and smoothed speed (with 15s stop dwell time).
 */
export function computeNextStopAndEta(busPos, stops = [], speedMs = 0, options = {}) {
  if (!busPos || !Array.isArray(stops) || stops.length === 0) {
    return { nextStopName: null, nextStopIdx: -1, remainingDistM: 0, etaSec: null, etaFormatted: null, etaRangeStr: null, stopEtas: [] };
  }

  // Build cumulative distance along stops if distanceOnStation is absent
  const cumStops = new Array(stops.length);
  let acc = 0;
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    if (i > 0) {
      acc += haversineM(stops[i - 1].lat, stops[i - 1].lng, s.lat, s.lng);
    }
    const distM = Number(s.distanceOnStation ?? s.distance_on_station) > 0
      ? Number(s.distanceOnStation ?? s.distance_on_station) * 1000
      : acc;
    cumStops[i] = distM;
  }

  // Find next stop:
  // 1) If matchedPath is provided, mark stops passed within ~40m of matchedPath
  let lastPassedByPath = -1;
  if (Array.isArray(busPos.matchedPath) && busPos.matchedPath.length >= 2) {
    for (let i = 0; i < stops.length; i++) {
      for (const pt of busPos.matchedPath) {
        if (haversineM(pt[0], pt[1], stops[i].lat, stops[i].lng) <= 40) {
          if (i > lastPassedByPath) lastPassedByPath = i;
          break;
        }
      }
    }
  }

  // 2) From s along route polyline when on-route, else closestIdx by haversine
  let nextIdx = -1;
  if (lastPassedByPath >= 0) {
    nextIdx = Math.min(stops.length - 1, lastPassedByPath + 1);
  } else if (Number.isFinite(busPos.s) && busPos.s > 0 && !options.isDetour) {
    for (let i = 0; i < stops.length; i++) {
      const stopS = Number.isFinite(stops[i].s) ? stops[i].s : cumStops[i];
      if (stopS > busPos.s + 15) {
        nextIdx = i;
        break;
      }
    }
    if (nextIdx === -1) nextIdx = stops.length - 1;
  }

  if (nextIdx === -1) {
    let closestIdx = 0;
    let minD = Infinity;
    for (let i = 0; i < stops.length; i++) {
      const d = haversineM(busPos.lat, busPos.lng, stops[i].lat, stops[i].lng);
      if (d < minD) {
        minD = d;
        closestIdx = i;
      }
    }

    nextIdx = closestIdx;
    if (minD < 40 && closestIdx < stops.length - 1) {
      nextIdx = closestIdx + 1;
    } else if (closestIdx < stops.length - 1) {
      const dNext = haversineM(busPos.lat, busPos.lng, stops[closestIdx + 1].lat, stops[closestIdx + 1].lng);
      const segLen = haversineM(stops[closestIdx].lat, stops[closestIdx].lng, stops[closestIdx + 1].lat, stops[closestIdx + 1].lng);
      if (segLen > 10 && dNext < segLen && minD > 20) {
        nextIdx = closestIdx + 1;
      }
    }
  }

  const nextStop = stops[nextIdx];
  const polyRemDist = (Number.isFinite(busPos.s) && busPos.s > 0 && !options.isDetour)
    ? Math.max(0, (Number.isFinite(nextStop.s) ? nextStop.s : cumStops[nextIdx]) - busPos.s)
    : Math.max(0, haversineM(busPos.lat, busPos.lng, nextStop.lat, nextStop.lng));
  const remDistM = (Number.isFinite(options.overrideNextDistM) && options.overrideNextDistM > 0)
    ? options.overrideNextDistM
    : polyRemDist;

  // Moving speed with 8 km/h (2.22 m/s) floor, fallback 5.5 m/s (~20 km/h)
  const vMs = speedMs >= 0.6 ? Math.max(2.22, Math.min(15.5, speedMs)) : 5.5;
  const DWELL_SEC = 15;

  const stopEtas = new Array(stops.length).fill(null);
  let runningDist = remDistM;
  for (let i = nextIdx; i < stops.length; i++) {
    if (i > nextIdx) {
      runningDist += haversineM(stops[i - 1].lat, stops[i - 1].lng, stops[i].lat, stops[i].lng);
    }
    const hops = i - nextIdx;
    const sec = Math.max(15, Math.round(runningDist / vMs + hops * DWELL_SEC));
    const minLo = Math.max(1, Math.floor((sec * 0.85) / 60));
    const minHi = Math.max(minLo + 1, Math.ceil((sec * 1.2) / 60));
    const rangeStr = sec < 60 ? '<1–2 min' : `${minLo}–${minHi} min`;
    const distAtStop = Math.round(runningDist);
    const distLabel = distAtStop >= 1000 ? `${(distAtStop / 1000).toFixed(1)} km` : `${distAtStop} m`;
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    stopEtas[i] = {
      sec,
      distM: distAtStop,
      label: `${rangeStr} · ${distLabel}`,
      rangeStr,
      mmss: `${mm}:${ss}`
    };
  }

  const nextEta = stopEtas[nextIdx];
  return {
    nextStopName: nextStop.name,
    nextStopIdx: nextIdx,
    remainingDistM: Math.round(remDistM),
    etaSec: nextEta?.sec ?? null,
    etaRangeStr: nextEta?.rangeStr ?? null,
    etaFormatted: nextEta ? `${nextEta.rangeStr} (${nextEta.mmss} est.)` : null,
    stopEtas
  };
}
