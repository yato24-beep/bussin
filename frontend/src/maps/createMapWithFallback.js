import { RadarMap } from '../radarMap.js';
import { GoogleMapAdapter } from './GoogleMapAdapter.js';

let retryTimer = null;

export function updateBasemapBadge(label, fallbackReason = '', onRetryGoogle = null) {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('basemap-badge');
  if (!el) {
    el = document.createElement('button');
    el.id = 'basemap-badge';
    el.type = 'button';
    el.style.cssText = 'position:fixed;bottom:10px;left:12px;z-index:56;background:rgba(17,24,39,0.82);color:#F9FAFB;padding:4px 10px;border-radius:7px;font-size:11px;font-weight:600;border:1px solid rgba(255,255,255,0.14);cursor:pointer;';
    document.body.appendChild(el);
  }
  el.textContent = label;
  el.title = fallbackReason ? `Fallback reason: ${fallbackReason}` : `Active basemap: ${label}`;

  let menu = document.getElementById('basemap-badge-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'basemap-badge-menu';
    menu.style.cssText = 'display:none;position:fixed;bottom:36px;left:12px;z-index:57;background:rgba(17,24,39,0.94);color:#F9FAFB;padding:8px 10px;border-radius:8px;font-size:11px;border:1px solid rgba(255,255,255,0.16);box-shadow:0 6px 18px rgba(0,0,0,0.3);';
    document.body.appendChild(menu);
    el.addEventListener('click', () => {
      if (menu.innerHTML) menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
    });
  }

  if (fallbackReason && typeof onRetryGoogle === 'function') {
    menu.innerHTML = `
      <div style="margin-bottom:6px;color:#CBD5E1;max-width:220px;">Reason: ${fallbackReason}</div>
      <button id="btn-retry-google" type="button" style="background:#2563EB;color:#fff;border:none;border-radius:6px;padding:4px 8px;font-size:11px;font-weight:600;cursor:pointer;">Try Google again</button>
    `;
    const btn = document.getElementById('btn-retry-google');
    if (btn) {
      btn.onclick = () => {
        menu.style.display = 'none';
        onRetryGoogle();
      };
    }
  } else {
    menu.innerHTML = '';
    menu.style.display = 'none';
  }
}

export async function createMapWithFallback(containerId, options = {}) {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  const hasGoogleKey = Boolean(import.meta.env.VITE_GOOGLE_MAPS_API_KEY);
  let fallbackReason = '';
  let fallbackDetail = '';

  const scheduleAutoRetry = (reason) => {
    const isNetworkOrTimeout = /TIMEOUT|tile_timeout|script|network|load/i.test(reason);
    if (!isNetworkOrTimeout || typeof options.onRetryGoogle !== 'function') return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      console.log('[MapManager] Auto-retrying Google Maps after 60s...');
      options.onRetryGoogle();
    }, 60000);
  };

  if (hasGoogleKey) {
    let fallbackTriggered = false;
    const gAdapter = new GoogleMapAdapter(containerId, {
      ...options,
      onFallbackRequired: (reason, detail = '') => {
        if (fallbackTriggered) return;
        fallbackTriggered = true;
        fallbackReason = reason || 'runtime_error';
        fallbackDetail = detail;
        showBackupNotice();
        gAdapter.destroy();
        scheduleAutoRetry(fallbackReason);
        if (typeof options.onSwitchToBackup === 'function') {
          options.onSwitchToBackup(fallbackReason, fallbackDetail);
        }
      }
    });
    try {
      await gAdapter.init();
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      if (typeof window !== 'undefined') {
        window.__basemapDebug = { provider: 'google', reason: null, detail: '', origin, ts: Date.now() };
      }
      const notice = document.getElementById('backup-map-notice');
      if (notice) notice.remove();
      updateBasemapBadge('Google', '', options.onRetryGoogle);
      return { map: gAdapter, provider: 'google', fallbackReason: '' };
    } catch (err) {
      fallbackReason = err?.message || 'script_load_error';
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      if (typeof window !== 'undefined') {
        window.__basemapDebug = { provider: 'maplibre', reason: fallbackReason, detail: String(err?.message || err), origin, ts: Date.now() };
      }
      console.warn(`[MapManager] Google Maps unavailable (reason=${fallbackReason}), falling back to MapLibre:`, err?.message || err);
      gAdapter.destroy();
      showBackupNotice();
      scheduleAutoRetry(fallbackReason);
    }
  } else {
    fallbackReason = 'MISSING_GOOGLE_KEY';
    console.warn('[MapManager] VITE_GOOGLE_MAPS_API_KEY not set; using MapLibre fallback.');
  }

  const mlMap = new RadarMap(containerId, {
    ...options,
    onBasemapChange: (name) => updateBasemapBadge(name, fallbackReason, hasGoogleKey ? options.onRetryGoogle : null)
  });
  await mlMap.init();
  return { map: mlMap, provider: 'maplibre', fallbackReason };
}

function showBackupNotice() {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('backup-map-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'backup-map-notice';
    el.style.cssText = 'position:fixed;bottom:36px;left:12px;z-index:55;background:rgba(17,24,39,0.82);color:#F9FAFB;padding:4px 9px;border-radius:7px;font-size:11px;font-weight:600;pointer-events:none;';
    el.textContent = 'using backup map';
    document.body.appendChild(el);
  }
}
