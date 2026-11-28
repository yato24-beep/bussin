/**
 * Single shared counting function over the live bus tracks list.
 * - Live = valid Karnataka coords, deduplicated by plate/id, fix age <= 120s.
 * - Muted = 120s < fix age <= 300s (drawn muted, NOT counted in total or chips).
 * - Hidden = fix age > 300s or invalid coords.
 */
export function computeFleetCounts(tracksIterable, activeFilter = 'all', bounds = null, now = performance.now(), activeSubFilter = 'all') {
  const counts = { all: 0, standard: 0, ac: 0, express: 0, feeder: 0 };
  const subCounts = { all: 0, exp: 0, ring: 0, g: 0, kbs: 0 };
  let filteredLiveTotal = 0;
  let inViewLiveCount = 0;
  const seenPlates = new Set();

  let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;

  const hasBounds = !!(bounds && typeof bounds.getWest === 'function');
  const west = hasBounds ? bounds.getWest() : -180;
  const east = hasBounds ? bounds.getEast() : 180;
  const south = hasBounds ? bounds.getSouth() : -90;
  const north = hasBounds ? bounds.getNorth() : 90;

  for (const track of tracksIterable) {
    if (!track.lat || !track.lng || track.lat < 11.5 || track.lat > 18.5 || track.lng < 74.0 || track.lng > 78.6) {
      continue;
    }
    const totalAge = (track.ageSec || 0) + Math.max(0, (now - (track.lastFixReceivedTime || now)) / 1000);
    // Unified live threshold = 150s; 150-300s shown dimmed, excluded from live count
    if (totalAge > 150) continue;

    const pk = String(track.plate || track.id).toUpperCase().trim();
    if (seenPlates.has(pk)) continue;
    seenPlates.add(pk);

    const tc = track.typeClass || 'standard';
    if (counts[tc] !== undefined) counts[tc]++;
    else counts.standard++;
    counts.all++;

    if (tc === 'express') {
      subCounts.all++;
      const sf = track.subFamily || 'exp';
      if (subCounts[sf] !== undefined) subCounts[sf]++;
    }

    const matchesMain = activeFilter === 'all' || tc === activeFilter;
    const matchesSub = activeFilter !== 'express' || activeSubFilter === 'all' || (track.subFamily || 'exp') === activeSubFilter;

    if (matchesMain && matchesSub) {
      filteredLiveTotal++;
      if (track.lng < minLng) minLng = track.lng;
      if (track.lng > maxLng) maxLng = track.lng;
      if (track.lat < minLat) minLat = track.lat;
      if (track.lat > maxLat) maxLat = track.lat;

      if (!hasBounds || (track.lng >= west && track.lng <= east && track.lat >= south && track.lat <= north)) {
        inViewLiveCount++;
      }
    }
  }

  const filteredBounds = isFinite(minLng) ? [[minLng, minLat], [maxLng, maxLat]] : null;
  return { counts, subCounts, filteredLiveTotal, inViewLiveCount, mutedCount: 0, filteredBounds };
}
