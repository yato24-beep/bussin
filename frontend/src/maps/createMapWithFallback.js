import { RadarMap } from '../radarMap.js';
import { GoogleMapAdapter } from './GoogleMapAdapter.js';

let retryTimer = null;
let retryAttempt = 0;
const RETRY_BACKOFF_MS = [60000, 300000, 900000]; // 60s, 5m, 15m, then stop
const QUOTA_DAY_KEY = 'bussin_gmaps_quota_day';

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

export function updateBasemapBadge(label, fallbackReason = '', onRetryGoogle = null, fallbackDetail = '') {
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
  const displayMsg = fallbackDetail || fallbackReason;
  el.title = displayMsg ? `Fallback reason: ${displayMsg}` : `Active basemap: ${label}`;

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

  if (displayMsg && typeof onRetryGoogle === 'function') {
    menu.innerHTML = `
      <div style="margin-bottom:6px;color:#CBD5E1;max-width:240px;">${displayMsg}</div>
      <button id="btn-retry-google" type="button" style="background:#2563EB;color:#fff;border:none;border-radius:6px;padding:4px 8px;font-size:11px;font-weight:600;cursor:pointer;">Try Google again</button>
    `;
    const btn = document.getElementById('btn-retry-google');
    if (btn) {
      btn.onclick = () => {
        menu.style.display = 'none';
        try { localStorage.removeItem(QUOTA_DAY_KEY); } catch {}
        retryAttempt = 0;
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
  const isDev = Boolean(import.meta.env?.DEV);
  let fallbackReason = '';
  let fallbackDetail = '';

  const isQuotaBlockedToday = (() => {
    try { return localStorage.getItem(QUOTA_DAY_KEY) === todayKey(); } catch { return false; }
  })();

  const scheduleAutoRetry = (reason) => {
    if (isDev) return; // Disable auto-retry loops in development
    if (/OverQuotaMapError/i.test(reason)) return; // Do not retry until next day
    const isNetworkOrTimeout = /TIMEOUT|tile_timeout|script|network|load/i.test(reason);
    if (!isNetworkOrTimeout || typeof options.onRetryGoogle !== 'function') return;
    if (retryAttempt >= RETRY_BACKOFF_MS.length) return; // Stop after 60s -> 5m -> 15m
    const delay = RETRY_BACKOFF_MS[retryAttempt++];
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      console.log(`[MapManager] Auto-retrying Google Maps after ${delay / 1000}s...`);
      options.onRetryGoogle();
    }, delay);
  };

  if (hasGoogleKey && !isQuotaBlockedToday) {
    let fallbackTriggered = false;
    const gAdapter = new GoogleMapAdapter(containerId, {
      ...options,
      onFallbackRequired: (reason, detail = '') => {
        if (fallbackTriggered) return;
        fallbackTriggered = true;
        fallbackReason = reason || 'runtime_error';
        fallbackDetail = detail || fallbackReason;
        if (/OverQuotaMapError/i.test(fallbackReason)) {
          try { localStorage.setItem(QUOTA_DAY_KEY, todayKey()); } catch {}
        }
        showBackupNotice(fallbackDetail);
        gAdapter.destroy();
        scheduleAutoRetry(fallbackReason);
        if (typeof options.onSwitchToBackup === 'function') {
          options.onSwitchToBackup(fallbackReason, fallbackDetail);
        }
      }
    });
    try {
      await gAdapter.init();
      retryAttempt = 0;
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
      fallbackDetail = fallbackReason;
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      if (typeof window !== 'undefined') {
        window.__basemapDebug = { provider: 'maplibre', reason: fallbackReason, detail: fallbackDetail, origin, ts: Date.now() };
      }
      console.warn(`[MapManager] Google Maps unavailable (reason=${fallbackReason}), falling back to MapLibre:`, err?.message || err);
      gAdapter.destroy();
      showBackupNotice(fallbackDetail);
      scheduleAutoRetry(fallbackReason);
    }
  } else if (isQuotaBlockedToday) {
    fallbackReason = 'OverQuotaMapError';
    fallbackDetail = 'Google Maps quota reached, using backup map';
    showBackupNotice(fallbackDetail);
  } else {
    fallbackReason = 'MISSING_GOOGLE_KEY';
    fallbackDetail = 'Google Maps API key not configured, using backup map';
    console.warn('[MapManager] VITE_GOOGLE_MAPS_API_KEY not set; using MapLibre fallback.');
  }

  const mlMap = new RadarMap(containerId, {
    ...options,
    onBasemapChange: (name) => updateBasemapBadge(name, fallbackReason, hasGoogleKey ? options.onRetryGoogle : null, fallbackDetail)
  });
  await mlMap.init();
  return { map: mlMap, provider: 'maplibre', fallbackReason };
}

function showBackupNotice(msg = 'using backup map') {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('backup-map-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'backup-map-notice';
    el.style.cssText = 'position:fixed;bottom:36px;left:12px;z-index:55;background:rgba(17,24,39,0.86);color:#F9FAFB;padding:4px 9px;border-radius:7px;font-size:11px;font-weight:600;pointer-events:none;max-width:300px;';
    document.body.appendChild(el);
  }
  el.textContent = msg && msg !== 'using backup map' ? msg : 'using backup map';
}
