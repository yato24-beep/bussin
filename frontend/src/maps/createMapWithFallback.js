import { RadarMap } from '../radarMap.js';

export function updateBasemapBadge() {
  // Decorative basemap provider badge intentionally disabled; legally required MapLibre AttributionControl remains active.
  if (typeof document !== 'undefined') {
    document.getElementById('basemap-badge')?.remove();
  }
}

export async function createMapWithFallback(containerId, options = {}) {
  const mlMap = new RadarMap(containerId, {
    ...options,
    onBasemapChange: (name) => updateBasemapBadge(name)
  });
  await mlMap.init();
  return { map: mlMap, provider: 'carto' };
}
