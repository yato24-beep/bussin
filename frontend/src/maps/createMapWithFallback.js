import { RadarMap } from '../radarMap.js';
import { GoogleMapAdapter } from './GoogleMapAdapter.js';

export function updateBasemapBadge(label) {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('basemap-badge');
  if (!el) {
    el = document.createElement('div');
    el.id = 'basemap-badge';
    el.style.cssText = 'position:fixed;bottom:10px;left:12px;z-index:55;background:rgba(17,24,39,0.78);color:#F9FAFB;padding:3px 9px;border-radius:7px;font-size:11px;font-weight:600;pointer-events:none;border:1px solid rgba(255,255,255,0.12);';
    document.body.appendChild(el);
  }
  el.textContent = label;
}

export async function createMapWithFallback(containerId, options = {}) {
  const forceFallback = typeof sessionStorage !== 'undefined' && sessionStorage.getItem('bussin_map_fallback') === '1';
  const hasGoogleKey = Boolean(import.meta.env.VITE_GOOGLE_MAPS_API_KEY);

  if (!forceFallback && hasGoogleKey) {
    let fallbackTriggered = false;
    const gAdapter = new GoogleMapAdapter(containerId, {
      ...options,
      onFallbackRequired: (reason) => {
        if (fallbackTriggered) return;
        fallbackTriggered = true;
        try { sessionStorage.setItem('bussin_map_fallback', '1'); } catch {}
        showBackupNotice();
        gAdapter.destroy();
        if (typeof options.onSwitchToBackup === 'function') {
          options.onSwitchToBackup(reason);
        }
      }
    });
    try {
      await gAdapter.init();
      updateBasemapBadge('Google');
      return { map: gAdapter, provider: 'google' };
    } catch (err) {
      console.warn('[MapManager] Google Maps unavailable, falling back to MapLibre:', err?.message || err);
      try { sessionStorage.setItem('bussin_map_fallback', '1'); } catch {}
      gAdapter.destroy();
      showBackupNotice();
    }
  } else if (!hasGoogleKey) {
    console.warn('[MapManager] VITE_GOOGLE_MAPS_API_KEY not set; using MapLibre fallback.');
  }

  const mlMap = new RadarMap(containerId, { ...options, onBasemapChange: (name) => updateBasemapBadge(name) });
  await mlMap.init();
  return { map: mlMap, provider: 'maplibre' };
}

function showBackupNotice() {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('backup-map-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'backup-map-notice';
    el.style.cssText = 'position:fixed;bottom:34px;left:12px;z-index:55;background:rgba(17,24,39,0.82);color:#F9FAFB;padding:4px 9px;border-radius:7px;font-size:11px;font-weight:600;pointer-events:none;';
    el.textContent = 'using backup map';
    document.body.appendChild(el);
  }
}
