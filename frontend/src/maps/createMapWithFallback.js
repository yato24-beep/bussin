import { RadarMap } from '../radarMap.js';

export function updateBasemapBadge(label, detail = '') {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('basemap-badge');
  if (!el) {
    el = document.createElement('div');
    el.id = 'basemap-badge';
    el.style.cssText = 'position:fixed;bottom:10px;left:12px;z-index:56;background:rgba(17,24,39,0.82);color:#F9FAFB;padding:4px 10px;border-radius:7px;font-size:11px;font-weight:600;border:1px solid rgba(255,255,255,0.14);pointer-events:none;';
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
