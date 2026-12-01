import { RadarMap } from '../radarMap.js';

export function updateBasemapBadge(label, detail = '') {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('basemap-badge');
  if (!el) {
    el = document.createElement('div');
    el.id = 'basemap-badge';
    el.className = 'basemap-badge';
    document.body.appendChild(el);
  }
  el.textContent = label;
  el.title = detail || `Active basemap: ${label}`;
}

export async function createMapWithFallback(containerId, options = {}) {
  const mlMap = new RadarMap(containerId, {
    ...options,
    onBasemapChange: (name) => updateBasemapBadge(name)
  });
  await mlMap.init();
  return { map: mlMap, provider: 'carto' };
}
