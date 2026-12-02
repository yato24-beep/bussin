import '@fontsource/plus-jakarta-sans/400.css';
import '@fontsource/plus-jakarta-sans/500.css';
import '@fontsource/plus-jakarta-sans/600.css';
import '@fontsource/plus-jakarta-sans/700.css';
import 'maplibre-gl/dist/maplibre-gl.css';

import { api } from './api.js';
import { RadarMap } from './radarMap.js';
import { createMapWithFallback, updateBasemapBadge } from './maps/createMapWithFallback.js';
import { ICONS } from './icons.js';
import { BRAND } from '../config.js';
import { computeFleetCounts } from './fleetCounts.js';
import { computeNextStopAndEta, formatEtaDisplayIst, getCurrentIstHm, haversineM } from './stopEta.js';
import { computeCardSpeedDisplay, formatPositionUpdatedText } from './cardHonesty.js';
import { tr } from './i18n.js';
import {
  escapeHtml,
  normalizeRouteToken,
  extractRoutePrefix,
  countLiveBusesByRoute,
  findMatchingLiveBuses,
  isExpressQuery,
  expandExpressSearchQueries,
  rankAndFilterRouteResults,
  getRouteServiceLabel,
} from './searchHelpers.js';

const RECENT_SEARCHES_KEY = 'bussin_recent_searches';
const FILTER_KEY = 'bussin_filter';

function headingToCompass(deg) {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const idx = Math.round(((deg % 360) + 360) % 360 / 22.5) % 16;
  return dirs[idx];
}

function formatAge(sec, lang = 'en') {
  if (sec < 5) return tr(lang, 'justNow');
  if (sec < 60) return tr(lang, 'secAgo', { s: sec });
  const m = Math.floor(sec / 60);
  if (m < 60) return tr(lang, 'minAgoShort', { m });
  return tr(lang, 'hourAgoShort', { h: Math.floor(m / 60) });
}

class BussinApp {
  constructor() {
    this.map = null;
    this.currentBuses = [];
    this.theme = (typeof window !== 'undefined' && localStorage.getItem('bussin_theme')) ||
      (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    this.lang = (typeof window !== 'undefined' && localStorage.getItem('bussin_lang')) || 'en';
    this.activeFilter = this.loadSavedFilter();
    this.currentTab = 'routes'; // 'routes' | 'directions' | 'bus'
    this.drawerOpen = false;

    this.selectedRoute = null;
    this.routeDirection = 'UP';
    this.selectedBus = null;
    this.isFollowingBus = false;
    this.showUnverified = true;
    this.unverifiedCount = 0;

    this.pollTimer = null;
    this.pollFailureCount = 0;
    this.errorState = null;
    this.clockIntervalId = null;
    this.lastUpdateTime = Date.now();
    this.radarStatus = 'warming'; // 'warming' | 'live' | 'cached' | 'upstream_offline'
    this.showOlderBuses = false;
    this.cachedAgeSec = 0;
    this.inViewCount = 0;
    this.totalBusCount = 0;

    this.searchDebounceTimer = null;
    this.searchScope = 'all'; // 'all' | 'routes' | 'stops' | 'buses'
    this.recentSearches = this.loadRecentSearches();
    this.debugMode = typeof window !== 'undefined' && window.location.search.includes('debug=1');
  }

  async init() {
    if (typeof document !== 'undefined') {
      document.title = 'bussin';
    }
    document.documentElement.setAttribute('data-theme', this.theme);
    try {
      document.fonts.load('16px "Bricolage Grotesque"');
      document.fonts.load('14px "Instrument Sans"');
      document.fonts.load('14px "Barlow Semi Condensed"');
    } catch { }

    this.renderShell();
    await this.initMap();
    this.bindEvents();
    this.renderDrawerContent();

    // Consume early snapshot pre-fetch started in index.html for instant frame-1 rendering
    if (typeof window !== 'undefined' && window.__PREFETCH_BUSES__) {
      try {
        const prefetched = await window.__PREFETCH_BUSES__;
        window.__PREFETCH_BUSES__ = null;
        if (prefetched && Array.isArray(prefetched.buses)) {
          this.currentBuses = prefetched.buses;
          this.lastBackendCounts = prefetched.counts || null;
          this.lastUpdateTime = Date.now();
          this.radarStatus = prefetched.status || (prefetched.isCached ? 'cached' : 'live');
          this.cachedAgeSec = prefetched.cachedAgeSec || 0;
          this.map.updateBuses(prefetched.buses, this.activeFilter, prefetched.dropped || [], prefetched.serverTs || Date.now(), this.radarStatus === 'cached', false);
          this.syncUnifiedCounts(true);
          try {
            performance.mark('bussin_first_buses_drawn');
            window.__perfLoadMs = Math.round(performance.now());
          } catch { }
        }
      } catch { }
    }

    this.startPolling();
    this.startStatusClock();
    if (this.debugMode) {
      api.getDebugInfo().then(d => {
        const el = document.getElementById('dbg-chalo-banner');
        if (el && d && d.chaloConfigured === false) el.style.display = 'inline-block';
      });
    }
  }

  loadSavedFilter() {
    // Always restore 'all' on a new session unless explicitly pinned
    try {
      if (localStorage.getItem('bussin_filter_pinned') === '1') {
        const pinned = localStorage.getItem(FILTER_KEY);
        const valid = ['all', 'standard', 'ac', 'express', 'feeder'];
        if (valid.includes(pinned)) return pinned;
      }
      const sess = sessionStorage.getItem('bussin_filter_session');
      const valid = ['all', 'standard', 'ac', 'express', 'feeder'];
      return valid.includes(sess) ? sess : 'all';
    } catch {
      return 'all';
    }
  }

  saveFilter(filter) {
    const valid = ['all', 'standard', 'ac', 'express', 'feeder'];
    this.activeFilter = valid.includes(filter) ? filter : 'all';
    try { sessionStorage.setItem('bussin_filter_session', this.activeFilter); } catch { }
    this.updateFilterNotice();
  }

  loadRecentSearches() {
    try {
      const data = localStorage.getItem(RECENT_SEARCHES_KEY);
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  saveRecentSearch(item) {
    try {
      const filtered = this.recentSearches.filter(s => !(s.type === item.type && s.id === item.id));
      filtered.unshift(item);
      this.recentSearches = filtered.slice(0, 5);
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(this.recentSearches));
    } catch { }
  }

  t(en, kn) {
    return this.lang === 'kn' ? kn : en;
  }

  tr(key, vars = {}) {
    return tr(this.lang, key, vars);
  }

  getFriendlyErrorMsg(code) {
    const key = code && String(code).startsWith('http_') ? `err_${code}` : `err_${code || 'network_error'}`;
    const msg = this.tr(key);
    return msg === key ? this.tr('err_network_error') : msg;
  }

  renderShell() {
    const appEl = document.getElementById('app');
    appEl.innerHTML = `
      <div id="map-container"></div>

      <!-- Left Icon Rail -->
      <nav class="left-rail" id="left-rail" aria-label="${this.tr('navPrimary')}">
        <div class="rail-logo" id="rail-logo" title="${this.tr('logoTitle')}" aria-label="${this.tr('logoAria')}"><span class="rail-logo-text">bussin</span></div>
        <div class="rail-divider"></div>
        <button class="rail-btn" id="rail-routes" title="${this.tr('routesSearchTitle')}" aria-label="${this.tr('routesSearchTitle')}">${ICONS.search}</button>
        <button class="rail-btn" id="rail-directions" title="${this.tr('directionsTitle')}" aria-label="${this.tr('directionsTitle')}">${ICONS.directions}</button>
        <button class="rail-btn" id="rail-locate" title="${this.tr('locateTitle')}" aria-label="${this.tr('locateTitle')}">${ICONS.crosshair}</button>
        <div class="rail-divider"></div>
        <button class="rail-btn" id="rail-theme" title="${this.tr('themeTitle')}" aria-label="${this.tr('themeTitle')}">
          <span id="theme-icon">${this.theme === 'dark' ? ICONS.sun : ICONS.moon}</span>
        </button>
        <button class="rail-btn" id="rail-lang" title="${this.tr('langTitle')}" aria-label="${this.tr('langTitle')}">
          ${this.lang === 'kn' ? 'ಕ' : 'EN'}
        </button>
      </nav>

      <!-- Top-Center Status Pill + Filter Row + Route Banner -->
      <div class="top-center-stack">
        <div class="status-pill">
          <span class="status-brand">${BRAND.name}</span>
          <span class="status-dot" id="status-dot"></span>
          <span id="status-summary" class="tabular-nums">
            <span class="status-count" id="bus-count">0</span>
            <span id="status-label">${this.tr('busesWarmingUp')}</span>
            <span id="in-view-wrap" style="display:none;">(<span id="in-view-count">0</span> <span id="in-view-label">${this.tr('inView')}</span>)</span>
            &middot; <span id="update-timer">${this.tr('connecting')}</span>
          </span>
          <button class="status-refresh-btn" id="btn-manual-refresh" title="${this.tr('refreshNow')}" aria-label="${this.tr('refreshNow')}">${ICONS.refresh}</button>
        </div>

        <div class="filter-row" id="main-filter-row" role="tablist" aria-label="${this.tr('catAria')}">
          <button class="filter-chip ${this.activeFilter === 'all' ? 'active' : ''}" data-filter="all" title="${this.tr('allTitle')}">
            <span class="chip-icon">${ICONS.chipAll}</span>
            <span>${this.tr('all')}</span>
            <span class="filter-count tabular-nums" id="count-all">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'standard' ? 'active' : ''}" data-filter="standard" title="${this.tr('standardTitle')}">
            <span class="chip-icon">${ICONS.chipStandard}</span>
            <span>${this.tr('standard')}</span>
            <span class="filter-count tabular-nums" id="count-standard">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'ac' ? 'active' : ''}" data-filter="ac" title="${this.tr('acTitle')}">
            <span class="chip-icon">${ICONS.chipAc}</span>
            <span>${this.tr('ac')}</span>
            <span class="filter-count tabular-nums" id="count-ac">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'express' ? 'active' : ''}" data-filter="express" title="${this.tr('expressTitle')}">
            <span class="chip-icon">${ICONS.chipExpress}</span>
            <span>${this.tr('express')}</span>
            <span class="filter-count tabular-nums" id="count-express">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'feeder' ? 'active' : ''}" data-filter="feeder" title="${this.tr('feederTitle')}">
            <span class="chip-icon">${ICONS.chipFeeder}</span>
            <span>${this.tr('feeder')}</span>
            <span class="filter-count tabular-nums" id="count-feeder">0</span>
          </button>
        </div>

        <div class="filter-row" id="express-sub-row" style="display:${this.activeFilter === 'express' ? 'flex' : 'none'}; margin-top:4px; gap:6px;" role="tablist">
          <button class="filter-chip sub-filter-chip active" data-subfilter="all" style="font-size:11px; padding:3px 9px;"><span class="sub-chip-label">${this.tr('subAll')}</span> <span class="filter-count tabular-nums" id="subcount-all">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="exp" style="font-size:11px; padding:3px 9px;"><span class="sub-chip-label">${this.tr('subExp')}</span> <span class="filter-count tabular-nums" id="subcount-exp">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="ring" style="font-size:11px; padding:3px 9px;"><span class="sub-chip-label">${this.tr('subRing')}</span> <span class="filter-count tabular-nums" id="subcount-ring">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="g" style="font-size:11px; padding:3px 9px;"><span class="sub-chip-label">${this.tr('subG')}</span> <span class="filter-count tabular-nums" id="subcount-g">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="kbs" style="font-size:11px; padding:3px 9px;"><span class="sub-chip-label">${this.tr('subKbs')}</span> <span class="filter-count tabular-nums" id="subcount-kbs">0</span></button>
        </div>

        <div class="filter-notice" id="filter-notice" style="display:none;">
          <span id="filter-notice-text"></span>
          <button class="route-banner-clear" id="btn-filter-zoom-out" style="display:none;">${this.tr('zoomOutAction')}</button>
          <button class="route-banner-clear" id="btn-filter-show-all">${this.tr('showAllAction')}</button>
        </div>

        <div class="route-banner" id="route-banner" style="display:none;">
          <span id="route-banner-text">${this.tr('showingRoute')} <strong id="banner-route-no"></strong></span>
          <button class="route-banner-clear" id="btn-banner-clear">${ICONS.close} ${this.tr('showAllBuses')}</button>
        </div>
      </div>

      <!-- Collapsible Left Drawer (Mobile Bottom Sheet) -->
      <aside class="drawer-panel" id="drawer-panel" aria-hidden="true">
        <div class="drawer-header">
          <div class="drawer-tabs">
            <button class="drawer-tab-btn ${this.currentTab === 'routes' ? 'active' : ''}" data-tab="routes">${ICONS.route} <span class="drawer-tab-label">${this.tr('tabRoutes')}</span></button>
            <button class="drawer-tab-btn ${this.currentTab === 'directions' ? 'active' : ''}" data-tab="directions">${ICONS.directions} <span class="drawer-tab-label">${this.tr('tabDirections')}</span></button>
            <button class="drawer-tab-btn ${this.currentTab === 'fare' ? 'active' : ''}" data-tab="fare"><span class="drawer-tab-label">${this.tr('tabFare')}</span></button>
          </div>
          <button class="drawer-close-btn" id="btn-close-drawer" title="${this.tr('close')}" aria-label="${this.tr('close')}">${ICONS.close}</button>
        </div>
        <div class="drawer-body" id="drawer-body"></div>
      </aside>

      <!-- Bottom-Right Zoom Controls -->
      <div class="zoom-controls">
        <button class="zoom-btn" id="btn-zoom-in" title="${this.tr('zoomIn')}" aria-label="${this.tr('zoomIn')}">${ICONS.plus}</button>
        <button class="zoom-btn" id="btn-zoom-out" title="${this.tr('zoomOut')}" aria-label="${this.tr('zoomOut')}">${ICONS.minus}</button>
      </div>

      <!-- Bottom-Left Subtle Disclaimer -->
      <div class="disclaimer-card" id="disclaimer-card">
        ${this.tr('disclaimer')}
      </div>

      ${this.debugMode ? `
        <div class="debug-overlay-badge" id="debug-overlay">
          <span><span class="debug-val" id="dbg-fps">60</span> fps</span>
          <span>&bull;</span>
          <span>p95: <span class="debug-val" id="dbg-p95">16.6ms</span> (max <span class="debug-val" id="dbg-max">16.6ms</span>)</span>
          <span>&bull;</span>
          <span>long tasks: <span class="debug-val" id="dbg-longtask">0</span> (<span class="debug-val" id="dbg-longmax">0ms</span>)</span>
          <span>&bull;</span>
          <span><span class="debug-val" id="dbg-rendered">0</span> buses</span>
          <span>&bull;</span>
          <span>view/drawn/clust/hid: <span class="debug-val" id="dbg-declutter">0/0/0/0</span></span>
          <span>&bull;</span>
          <span>interp: <span class="debug-val" id="dbg-interp">0ms</span></span>
          <span>&bull;</span>
          <span>setData: <span class="debug-val" id="dbg-setdata">0ms</span></span>
          <span>&bull;</span>
          <span>poll: <span class="debug-val" id="dbg-pollbytes">0KB</span></span>
          <span>&bull;</span>
          <span>last fix age p50/p95: <span class="debug-val" id="dbg-fixp50">0s</span> / <span class="debug-val" id="dbg-fixp95">0s</span></span>
          <span id="dbg-chalo-banner" style="display:none;margin-left:8px;padding:1px 6px;border-radius:4px;background:#78350F;color:#FDE68A;font-size:10px;font-weight:700;">BMTC-only (CHALO_* missing)</span>
          <button id="dbg-export-csv" style="margin-left:8px;padding:2px 8px;border-radius:4px;border:1px solid #555;background:#222;color:#fff;font-size:11px;cursor:pointer;">Export Viewport CSV</button>
        </div>
      ` : ''}
    `;
  }

  async initMap() {
    const mapOpts = {
      theme: this.theme,
      onBusClick: (bus) => this.showBusTelemetry(bus),
      onStopClick: (stop) => this.handleStopClick(stop),
      onFollowBreak: () => {
        this.isFollowingBus = false;
        const btn = document.getElementById('btn-bus-follow');
        if (btn) btn.innerText = this.tr('followBus');
      }
    };
    const { map, provider } = await createMapWithFallback('map-container', mapOpts);
    this.map = map;
    if (typeof window !== 'undefined') {
      window.radarMap = this.map;
      window.mapProvider = provider;
    }
    this.reportViewportToBackend();
    this.map?.map?.on('moveend', () => {
      this.reportViewportToBackend();
      this.prefetchInViewRoutes();
    });
    if (!this._viewportTimer) {
      this._viewportTimer = setInterval(() => {
        if (typeof document === 'undefined' || !document.hidden) {
          this.reportViewportToBackend();
          this.prefetchInViewRoutes();
        }
      }, 8000);
    }
  }

  reportViewportToBackend(immediate = false) {
    if (!this.map?.map) return;
    clearTimeout(this._viewportDebounce);
    const send = () => {
      if (!this.map?.map) return;
      const b = this.map.map.getBounds();
      if (!b) return;
      const bbox = `${b.getWest().toFixed(4)},${b.getSouth().toFixed(4)},${b.getEast().toFixed(4)},${b.getNorth().toFixed(4)}`;
      const selId = this.selectedBus?.id || null;
      api.reportViewport(bbox, selId);
    };
    if (immediate) send();
    else this._viewportDebounce = setTimeout(send, 250);
  }

  openDrawer(tab = 'routes') {
    this.currentTab = tab;
    this.drawerOpen = true;
    const drawer = document.getElementById('drawer-panel');
    if (drawer) {
      drawer.classList.add('open');
      drawer.setAttribute('aria-hidden', 'false');
    }
    document.querySelectorAll('.drawer-tab-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.tab === (tab === 'bus' ? 'routes' : tab));
    });
    document.getElementById('rail-routes')?.classList.toggle('active', tab === 'routes');
    document.getElementById('rail-directions')?.classList.toggle('active', tab === 'directions');
    this.renderDrawerContent();
  }

  closeDrawer() {
    this.drawerOpen = false;
    const drawer = document.getElementById('drawer-panel');
    if (drawer) {
      drawer.classList.remove('open');
      drawer.setAttribute('aria-hidden', 'true');
    }
    document.getElementById('rail-routes')?.classList.remove('active');
    document.getElementById('rail-directions')?.classList.remove('active');
  }

  bindEvents() {
    document.getElementById('rail-logo').addEventListener('click', () => {
      this.map.recenter();
    });

    document.getElementById('rail-routes').addEventListener('click', () => {
      if (this.drawerOpen && this.currentTab === 'routes') this.closeDrawer();
      else this.openDrawer('routes');
    });

    document.getElementById('rail-directions').addEventListener('click', () => {
      if (this.drawerOpen && this.currentTab === 'directions') this.closeDrawer();
      else this.openDrawer('directions');
    });

    document.getElementById('rail-locate').addEventListener('click', () => {
      if (!navigator.geolocation) {
        this.showToast('Location is not supported on this browser');
        return;
      }
      const onPos = (pos) => {
        const { longitude, latitude } = pos.coords;
        if (this.map?.map && Number.isFinite(latitude) && Number.isFinite(longitude)) {
          this.map.showUserLocation(longitude, latitude);
          this.map.map.flyTo({ center: [longitude, latitude], zoom: 15, duration: 800 });
        }
      };
      const onErr = (err) => {
        if (err && err.code === 1) {
          this.showToast('Location permission denied — allow location in browser settings');
          return;
        }
        // Fallback to network/coarse location if high-accuracy GPS timed out indoors
        navigator.geolocation.getCurrentPosition(
          onPos,
          () => this.showToast('Unable to get your current location'),
          { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
        );
      };
      navigator.geolocation.getCurrentPosition(
        onPos,
        onErr,
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }
      );
    });

    document.getElementById('rail-theme').addEventListener('click', () => this.toggleTheme());

    document.getElementById('rail-lang').addEventListener('click', () => {
      this.lang = this.lang === 'en' ? 'kn' : 'en';
      try { localStorage.setItem('bussin_lang', this.lang); } catch { }
      this.applyLanguage();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (this.selectedRoute || this.selectedBus) {
          this.clearRouteSelection();
          this.closeDrawer();
        }
      }
    });

    document.getElementById('btn-close-drawer').addEventListener('click', () => this.closeDrawer());

    document.querySelectorAll('.drawer-tab-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        this.openDrawer(e.currentTarget.dataset.tab);
      });
    });

    document.querySelectorAll('.filter-chip:not(.sub-filter-chip)').forEach(chip => {
      chip.addEventListener('click', (e) => {
        document.querySelectorAll('.filter-chip:not(.sub-filter-chip)').forEach(c => c.classList.remove('active'));
        e.currentTarget.classList.add('active');
        this.saveFilter(e.currentTarget.dataset.filter);
        if (this.activeFilter !== 'express') {
          this.activeSubFilter = 'all';
          this.map?.interpolator?.setSubFilter('all');
        }
        if (this.map) {
          this.map.activeFilter = this.activeFilter;
          this.map.interpolator?.setFilter(this.activeFilter);
        }
        this.syncUnifiedCounts(true);
      });
    });

    document.querySelectorAll('.sub-filter-chip').forEach(chip => {
      chip.addEventListener('click', (e) => {
        document.querySelectorAll('.sub-filter-chip').forEach(c => c.classList.remove('active'));
        e.currentTarget.classList.add('active');
        this.activeSubFilter = e.currentTarget.dataset.subfilter || 'all';
        this.map?.interpolator?.setSubFilter(this.activeSubFilter);
        this.syncUnifiedCounts(true);
      });
    });

    document.getElementById('btn-manual-refresh').addEventListener('click', () => {
      api.lastETag = null;
      this.reportViewportToBackend();
      this.fetchAndRenderBuses(true);
    });

    const zoomOutFilterBtn = document.getElementById('btn-filter-zoom-out');
    if (zoomOutFilterBtn) {
      zoomOutFilterBtn.addEventListener('click', () => {
        if (this.lastFilteredBounds && this.map?.map) {
          this.map.map.fitBounds(this.lastFilteredBounds, { padding: 84, duration: 700, maxZoom: 13 });
        }
      });
    }

    document.getElementById('btn-filter-show-all').addEventListener('click', () => {
      document.querySelectorAll('.filter-chip').forEach(c => c.classList.toggle('active', c.dataset.filter === 'all'));
      this.saveFilter('all');
      this.map.updateBuses(this.currentBuses, 'all', [], null, this.radarStatus === 'cached');
      this.syncUnifiedCounts(false);
    });

    const exportCsvBtn = document.getElementById('dbg-export-csv');
    if (exportCsvBtn) {
      exportCsvBtn.addEventListener('click', () => this.exportViewportCsv());
    }

    document.getElementById('btn-banner-clear').addEventListener('click', () => {
      this.clearRouteSelection();
    });

    document.getElementById('btn-zoom-in').addEventListener('click', () => this.map.zoomIn());
    document.getElementById('btn-zoom-out').addEventListener('click', () => this.map.zoomOut());

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.stopPolling();
      } else {
        this.map?.interpolator?.onTabVisible?.();
        this.stopPolling();
        this.startPolling();
      }
    });
  }

  applyLanguage() {
    if (typeof document === 'undefined') return;
    document.documentElement.lang = this.lang === 'kn' ? 'kn' : 'en';
    const setAttr = (id, attr, val) => { const el = document.getElementById(id); if (el) el.setAttribute(attr, val); };
    const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };

    const langBtn = document.getElementById('rail-lang');
    if (langBtn) langBtn.textContent = this.lang === 'kn' ? 'ಕ' : 'EN';
    setAttr('left-rail', 'aria-label', this.tr('navPrimary'));
    setAttr('rail-logo', 'title', this.tr('logoTitle'));
    setAttr('rail-logo', 'aria-label', this.tr('logoAria'));
    setAttr('rail-routes', 'title', this.tr('routesSearchTitle'));
    setAttr('rail-routes', 'aria-label', this.tr('routesSearchTitle'));
    setAttr('rail-directions', 'title', this.tr('directionsTitle'));
    setAttr('rail-directions', 'aria-label', this.tr('directionsTitle'));
    setAttr('rail-locate', 'title', this.tr('locateTitle'));
    setAttr('rail-locate', 'aria-label', this.tr('locateTitle'));
    setAttr('rail-theme', 'title', this.tr('themeTitle'));
    setAttr('rail-theme', 'aria-label', this.tr('themeTitle'));
    setAttr('rail-lang', 'title', this.tr('langTitle'));
    setAttr('rail-lang', 'aria-label', this.tr('langTitle'));
    setAttr('btn-manual-refresh', 'title', this.tr('refreshNow'));
    setAttr('btn-manual-refresh', 'aria-label', this.tr('refreshNow'));
    setAttr('main-filter-row', 'aria-label', this.tr('catAria'));
    setTxt('in-view-label', this.tr('inView'));
    setTxt('btn-filter-zoom-out', this.tr('zoomOutAction'));
    setTxt('btn-filter-show-all', this.tr('showAllAction'));
    setAttr('btn-close-drawer', 'title', this.tr('close'));
    setAttr('btn-close-drawer', 'aria-label', this.tr('close'));
    setAttr('btn-zoom-in', 'title', this.tr('zoomIn'));
    setAttr('btn-zoom-in', 'aria-label', this.tr('zoomIn'));
    setAttr('btn-zoom-out', 'title', this.tr('zoomOut'));
    setAttr('btn-zoom-out', 'aria-label', this.tr('zoomOut'));
    setTxt('disclaimer-card', this.tr('disclaimer'));

    const bannerClear = document.getElementById('btn-banner-clear');
    if (bannerClear) bannerClear.innerHTML = `${ICONS.close} ${this.tr('showAllBuses')}`;

    const filterLabels = {
      all: [this.tr('all'), this.tr('allTitle')],
      standard: [this.tr('standard'), this.tr('standardTitle')],
      ac: [this.tr('ac'), this.tr('acTitle')],
      express: [this.tr('express'), this.tr('expressTitle')],
      feeder: [this.tr('feeder'), this.tr('feederTitle')],
    };
    document.querySelectorAll('#main-filter-row .filter-chip[data-filter]').forEach(chip => {
      const f = chip.dataset.filter;
      const spans = chip.querySelectorAll('span');
      if (filterLabels[f]) {
        if (spans[1]) spans[1].textContent = filterLabels[f][0];
        chip.setAttribute('title', filterLabels[f][1]);
      }
    });

    const subLabels = { all: this.tr('subAll'), exp: this.tr('subExp'), ring: this.tr('subRing'), g: this.tr('subG'), kbs: this.tr('subKbs') };
    document.querySelectorAll('.sub-filter-chip').forEach(chip => {
      const lbl = chip.querySelector('.sub-chip-label');
      if (lbl && subLabels[chip.dataset.subfilter]) lbl.textContent = subLabels[chip.dataset.subfilter];
    });

    document.querySelectorAll('.drawer-tab-btn').forEach(btn => {
      const lbl = btn.querySelector('.drawer-tab-label');
      if (!lbl) return;
      if (btn.dataset.tab === 'directions') lbl.textContent = this.tr('tabDirections');
      else if (btn.dataset.tab === 'fare') lbl.textContent = this.tr('tabFare');
      else lbl.textContent = this.tr('tabRoutes');
    });

    if (this.selectedRoute) {
      const bText = document.getElementById('route-banner-text');
      if (bText) {
        const liveCount = this.selectedRoute.liveBuses?.length || 0;
        const missingNote = (!this.selectedRoute.points || this.selectedRoute.points.length < 2) ? ` ${this.tr('geometryUnavailable')}` : '';
        bText.innerHTML = `${this.tr('showingRoute')} <strong>${this.selectedRoute.routeNo}</strong> &middot; ${this.tr('busesLiveCount', { count: liveCount })}${missingNote}`;
      }
    }

    if (this.map) this.map.setLanguage(this.lang);
    this.updateFilterNotice();
    this.updateStatusDisplay();
    if (this.drawerOpen || this.currentTab) this.renderDrawerContent();
  }

  toggleTheme() {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', this.theme);
    try { localStorage.setItem('bussin_theme', this.theme); } catch { }
    const icon = document.getElementById('theme-icon');
    if (icon) icon.innerHTML = this.theme === 'dark' ? ICONS.sun : ICONS.moon;
    if (this.map) this.map.setTheme(this.theme);
  }

  clearRouteSelection() {
    this.selectedRoute = null;
    this.map.clearRoutePath();
    this.map.selectBus(null);
    const banner = document.getElementById('route-banner');
    if (banner) banner.style.display = 'none';
    if (this.drawerOpen) this.renderDrawerContent();
  }

  renderDrawerContent() {
    const body = document.getElementById('drawer-body');
    if (!body) return;
    if (this.currentTab === 'cluster' && this.selectedCluster) {
      this.renderClusterCard(body);
    } else if (this.currentTab === 'stop' && this.selectedStop) {
      this.renderStopCard(body);
    } else if (this.currentTab === 'bus' && this.selectedBus) {
      this.renderBusCard(body);
    } else if (this.currentTab === 'directions') {
      this.renderDirectionsView(body);
    } else if (this.currentTab === 'fare') {
      this.renderFareView(body);
    } else {
      this.renderRoutesView(body);
    }
  }

  renderRoutesView(container) {
    const prevSearchEl = document.getElementById('drawer-search-input');
    const prevQuery = prevSearchEl ? prevSearchEl.value : '';
    const scope = this.searchScope || 'all';
    let html = `
      <div class="search-box" id="drawer-search-box">
        <div class="search-input-wrap">
          ${ICONS.search}
          <input type="text" id="drawer-search-input" class="search-input" placeholder="${this.tr('searchPlaceholder')}" value="${prevQuery.replace(/"/g, '&quot;')}" autocomplete="off" />
          <button type="button" class="search-clear-btn ${prevQuery ? 'visible' : ''}" id="drawer-search-clear" title="${this.tr('clearSearch')}" aria-label="${this.tr('clearSearch')}">${ICONS.close}</button>
        </div>
        <div class="search-options-row" role="tablist">
          <button type="button" class="filter-chip search-opt-chip ${scope === 'all' ? 'active' : ''}" data-scope="all">${this.tr('searchScopeAll')}</button>
          <button type="button" class="filter-chip search-opt-chip ${scope === 'routes' ? 'active' : ''}" data-scope="routes">${this.tr('searchScopeRoutes')}</button>
          <button type="button" class="filter-chip search-opt-chip ${scope === 'stops' ? 'active' : ''}" data-scope="stops">${this.tr('searchScopeStops')}</button>
          <button type="button" class="filter-chip search-opt-chip ${scope === 'buses' ? 'active' : ''}" data-scope="buses">${this.tr('searchScopeBuses')}</button>
        </div>
        <div class="autocomplete-list" id="drawer-autocomplete" role="listbox"></div>
      </div>
    `;

    if (this.selectedRoute) {
      const r = this.selectedRoute;
      const upStops = r.upStops || [];
      const downStops = r.downStops || [];
      const upDest = upStops[upStops.length - 1]?.name || r.destination || this.tr('terminus');
      const downDest = downStops[downStops.length - 1]?.name || r.origin || this.tr('originFallback');
      const upCount = (r.liveBuses || []).filter(b => (b.direction || 'UP') === 'UP').length;
      const downCount = (r.liveBuses || []).filter(b => b.direction === 'DOWN').length;
      const stops = this.routeDirection === 'DOWN' && downStops.length ? downStops : upStops;
      const activeDest = this.routeDirection === 'DOWN' ? downDest : upDest;
      const activeDirCount = this.routeDirection === 'DOWN' ? downCount : upCount;
      html += `
        <div style="margin-bottom:12px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="route-badge">${r.routeNo}</span>
            <span style="font-size:13px; font-weight:600; color:var(--text-primary);">${this.tr('towards', { dest: activeDest })}</span>
          </div>
          <div style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap;">
            <button class="filter-chip ${this.routeDirection === 'UP' ? 'active' : ''}" id="btn-dir-up" style="font-size:11px; padding:4px 10px;">
              ${this.tr('towards', { dest: upDest })} <span class="filter-count tabular-nums">${upCount}</span>
            </button>
            ${downStops.length > 0 ? `
              <button class="filter-chip ${this.routeDirection === 'DOWN' ? 'active' : ''}" id="btn-dir-down" style="font-size:11px; padding:4px 10px;">
                ${this.tr('towards', { dest: downDest })} <span class="filter-count tabular-nums">${downCount}</span>
              </button>
            ` : ''}
          </div>
        </div>
        <div class="bus-stats-grid">
          <div class="bus-stat-box">
            <div class="bus-stat-label">${this.tr('liveTowards', { dest: activeDest })}</div>
            <div class="bus-stat-val tabular-nums">${activeDirCount}</div>
          </div>
          <div class="bus-stat-box">
            <div class="bus-stat-label">${this.tr('stopsLabel')}</div>
            <div class="bus-stat-val tabular-nums">${stops.length}</div>
          </div>
        </div>
        ${(() => {
          const dirBuses = (r.liveBuses || []).filter(b => (b.direction || 'UP') === this.routeDirection);
          if (dirBuses.length === 0) return `<div style="padding:8px 10px; margin-bottom:10px; border-radius:8px; background:var(--bg-surface-muted); font-size:12px; color:var(--text-secondary);">${this.tr('noLiveBusPositionsBanner')}</div>`;
          return `
            <div class="section-label">${this.tr('liveTowards', { dest: activeDest })} (${dirBuses.length})</div>
            <div style="margin-bottom:12px;">
              ${dirBuses.map(b => `
                <div class="card-item dir-live-bus-item" data-bus-id="${b.id}" data-lat="${b.lat}" data-lng="${b.lng}" style="padding:8px 12px; display:flex; justify-content:space-between; align-items:center; cursor:pointer;">
                  <div>
                    <div style="font-size:13px; font-weight:700; color:var(--text-primary);" class="tabular-nums">${escapeHtml(b.plate || String(b.id))}</div>
                    <div style="font-size:11px; color:var(--text-muted);">${escapeHtml(b.route || r.routeNo)} &middot; ${b.speed > 0 ? `${b.speed} km/h` : this.tr('stoppedZero')}</div>
                  </div>
                  <span class="tabular-nums" style="font-size:11px; font-weight:600; color:${b.ageSec <= 120 ? 'var(--speed-healthy)' : 'var(--status-cached)'};">${formatAge(b.ageSec || 0, this.lang)}</span>
                </div>
              `).join('')}
            </div>
          `;
        })()}
        <div class="section-label">${this.tr('stopsTowards', { dest: activeDest })}</div>
        <div>
          ${stops.map(s => `
            <div class="card-item" data-stop-lat="${s.lat}" data-stop-lng="${s.lng}" style="padding:8px 12px; display:flex; justify-content:space-between;">
              <span style="font-size:13px; font-weight:500;">${s.name}</span>
              ${s.eta ? `<span class="tabular-nums" style="font-size:12px; color:var(--text-muted);">${formatEtaDisplayIst(s.eta, null, false)}</span>` : ''}
            </div>
          `).join('')}
        </div>
      `;
    } else {
      const counts = new Map();
      const seenLivePlates = new Set();
      let liveTotalInRoutes = 0;
      const liveMaxAge = this.lastBackendCounts?.liveMaxAgeSec || this.lastBackendCounts?.liveThresholdSec || 120;
      for (const b of this.currentBuses) {
        const ageSec = b[10] || 0;
        if (ageSec > liveMaxAge) continue;
        const pk = String(b[1] || b[0]).toUpperCase().trim();
        if (seenLivePlates.has(pk)) continue;
        seenLivePlates.add(pk);
        liveTotalInRoutes++;
        const pid = b[14] || 0;
        const key = pid || `r:${b[2]}`;
        if (!counts.has(key)) counts.set(key, { routeParentId: pid, routeNo: b[2], count: 0, typeClass: b[20] || 'standard' });
        counts.get(key).count++;
      }
      const popular = Array.from(counts.values()).sort((a, b) => b.count - a.count).slice(0, 8);

      const validRecent = (this.recentSearches || []).filter(s => s && s.id && s.title).slice(0, 5);
      if (validRecent.length > 0) {
        html += `
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
            <div class="section-label" style="margin-bottom:0;">${this.tr('recent')}</div>
            <button type="button" class="route-banner-clear" id="btn-clear-recent" style="font-size:11px;">${this.tr('clearRecent')}</button>
          </div>
        `;
        html += validRecent.map((s, idx) => `
          <div class="card-item recent-item" data-recent-idx="${idx}" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <div style="min-width:0; flex:1;">
              <div style="font-weight:600; word-break:break-word;">${s.title}</div>
              <div style="font-size:12px; color:var(--text-muted); word-break:break-word;">${s.subtitle || ''}</div>
            </div>
            <button type="button" class="recent-del-btn" data-recent-idx="${idx}" aria-label="Remove recent search" title="Remove" style="flex:0 0 auto; width:28px; height:28px; border:none; background:transparent; color:var(--text-muted); font-size:16px; line-height:1; border-radius:999px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center;">&times;</button>
          </div>
        `).join('');
      }

      html += `<div class="section-label" style="margin-top:12px;">${this.tr('activeRoutesHeader', { routes: counts.size, buses: liveTotalInRoutes.toLocaleString() })}</div>`;
      html += popular.map(r => `
        <div class="card-item popular-route-item" data-route-id="${r.routeParentId}" style="display:flex; justify-content:space-between; align-items:center;">
          <span class="route-badge ${r.typeClass}">${r.routeNo}</span>
          <span class="tabular-nums" style="font-size:12px; color:var(--text-secondary);">${this.tr('busCountLabel', { count: r.count })}</span>
        </div>
      `).join('');
    }

    container.innerHTML = html;

    const searchBox = document.getElementById('drawer-search-box');
    const searchInput = document.getElementById('drawer-search-input');
    const clearBtn = document.getElementById('drawer-search-clear');
    const dd = document.getElementById('drawer-autocomplete');

    const closeDd = () => {
      if (dd) dd.style.display = 'none';
      if (searchBox) searchBox.classList.remove('ac-open');
    };

    if (clearBtn && searchInput) {
      clearBtn.addEventListener('click', () => {
        searchInput.value = '';
        clearBtn.classList.remove('visible');
        closeDd();
        searchInput.focus();
      });
    }

    container.querySelectorAll('.search-opt-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        this.searchScope = btn.dataset.scope || 'all';
        container.querySelectorAll('.search-opt-chip').forEach(b => b.classList.toggle('active', b === btn));
        const val = searchInput?.value?.trim() || '';
        if (val.length >= 1) this.performSearch(val);
      });
    });

    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        if (clearBtn) clearBtn.classList.toggle('visible', val.length > 0);
        clearTimeout(this.searchDebounceTimer);
        if (val.length >= 1) {
          this.searchDebounceTimer = setTimeout(() => this.performSearch(val), 180);
        } else {
          closeDd();
        }
      });

      searchInput.addEventListener('keydown', (e) => {
        if (!dd || dd.style.display === 'none') return;
        const items = Array.from(dd.querySelectorAll('.ac-item'));
        if (!items.length) {
          if (e.key === 'Escape') { closeDd(); e.stopPropagation(); }
          return;
        }
        let idx = items.findIndex(el => el.classList.contains('active'));
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          idx = (idx + 1) % items.length;
          items.forEach((el, i) => el.classList.toggle('active', i === idx));
          items[idx].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          idx = idx <= 0 ? items.length - 1 : idx - 1;
          items.forEach((el, i) => el.classList.toggle('active', i === idx));
          items[idx].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const target = items[idx >= 0 ? idx : 0];
          if (target) target.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeDd();
        }
      });

      if (this._searchOutsideHandler) {
        document.removeEventListener('mousedown', this._searchOutsideHandler);
      }
      this._searchOutsideHandler = (ev) => {
        const box = document.getElementById('drawer-search-box');
        if (box && !box.contains(ev.target)) closeDd();
      };
      document.addEventListener('mousedown', this._searchOutsideHandler);
    }

    document.getElementById('btn-clear-recent')?.addEventListener('click', () => {
      this.recentSearches = [];
      try { localStorage.removeItem(RECENT_SEARCHES_KEY); } catch { }
      this.renderDrawerContent();
    });

    container.querySelectorAll('.recent-del-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.recentIdx);
        if (Number.isFinite(idx) && idx >= 0 && idx < (this.recentSearches || []).length) {
          this.recentSearches.splice(idx, 1);
          try { localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(this.recentSearches)); } catch { }
          this.renderDrawerContent();
        }
      });
    });

    container.querySelectorAll('.recent-item').forEach(el => {
      el.addEventListener('click', () => {
        const item = (this.recentSearches || [])[Number(el.dataset.recentIdx)];
        if (!item) return;
        if (item.type === 'route') {
          this.selectRouteById(item.id);
        } else if (item.type === 'stop') {
          if (!isNaN(item.lat) && !isNaN(item.lng) && this.map?.map) {
            this.map.map.flyTo({ center: [item.lng, item.lat], zoom: 16, duration: 700 });
          }
          this.handleStopClick({ stopid: Number(item.id), name: item.title, lat: item.lat, lng: item.lng });
        } else if (item.type === 'bus') {
          const meta = this.map?.activeBusMetadata?.get(Number(item.id));
          if (meta) {
            this.map.selectBus(Number(item.id));
            this.showBusTelemetry(meta);
          }
        }
      });
    });

    const setDir = (dir) => {
      this.routeDirection = dir;
      if (this.selectedRoute) {
        const stops = dir === 'DOWN' && this.selectedRoute.downStops?.length ? this.selectedRoute.downStops : this.selectedRoute.upStops;
        const pts = dir === 'DOWN' && this.selectedRoute.downPoints?.length ? this.selectedRoute.downPoints : this.selectedRoute.points;
        const dirBuses = (this.selectedRoute.liveBuses || []).filter(b => (b.direction || 'UP') === dir);
        this.map.selectRoute(this.selectedRoute.routeNo, Number(this.selectedRoute.routeId), dirBuses.map(b => b.id), dir);
        this.map.showRoutePath(this.selectedRoute.routeNo, pts, stops, '#2F5FD0', dirBuses);
      }
      this.renderDrawerContent();
    };
    document.getElementById('btn-dir-up')?.addEventListener('click', () => setDir('UP'));
    document.getElementById('btn-dir-down')?.addEventListener('click', () => setDir('DOWN'));

    container.querySelectorAll('.dir-live-bus-item').forEach(el => {
      el.addEventListener('click', () => {
        const bid = Number(el.dataset.busId);
        const lat = parseFloat(el.dataset.lat);
        const lng = parseFloat(el.dataset.lng);
        const meta = this.map?.activeBusMetadata?.get(bid);
        if (meta) {
          this.map.selectBus(bid);
          this.showBusTelemetry(meta);
        }
        if (!isNaN(lat) && !isNaN(lng) && this.map?.map) {
          this.map.map.flyTo({ center: [lng, lat], zoom: Math.max(15, this.map.map.getZoom()), duration: 600 });
        }
      });
    });

    container.querySelectorAll('.popular-route-item').forEach(el => {
      el.addEventListener('click', () => this.selectRouteById(el.dataset.routeId));
    });

    container.querySelectorAll('[data-stop-lat]').forEach(el => {
      el.addEventListener('click', () => {
        const lat = parseFloat(el.dataset.stopLat);
        const lng = parseFloat(el.dataset.stopLng);
        if (!isNaN(lat) && !isNaN(lng) && this.map?.map) {
          this.map.map.flyTo({ center: [lng, lat], zoom: 16, duration: 700 });
        }
      });
    });

    container.querySelectorAll('.overlap-bus-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const oid = Number(btn.dataset.busId);
        const meta = this.map?.activeBusMetadata?.get(oid);
        if (meta) {
          this.map.selectBus(oid);
          this.showBusTelemetry(meta);
        }
      });
    });

    if (this.currentTab === 'bus' && this.selectedBus) {
      const busCardEl = document.getElementById('bus-card-root');
      if (busCardEl && !busCardEl.dataset.overlapBound) {
        busCardEl.dataset.overlapBound = '1';
      }
    }

    container.querySelectorAll('.recent-item').forEach(el => {
      el.addEventListener('click', () => {
        if (el.dataset.type === 'route') this.selectRouteById(el.dataset.id);
      });
    });
  }

  async renderBusCard(container, skipFetch = false) {
    const bus = this.selectedBus;
    if (!bus) return;
    const tc = bus.typeClass || 'standard';
    const typeLabel = tc === 'express' ? 'Express' : (tc === 'ac' ? 'Vajra / Vayu Vajra (AC)' : (tc === 'feeder' ? 'Metro Feeder' : 'Ordinary (Standard)'));
    const typeIcon = tc === 'express' ? ICONS.chipExpress : (tc === 'ac' ? ICONS.chipAc : (tc === 'feeder' ? ICONS.chipFeeder : ICONS.busSide));

    const computeCardState = (busData = null, routeData = null, isLoading = false) => {
      const b = this.selectedBus || bus;
      const origin = busData?.origin || routeData?.origin || 'Bengaluru';
      const dest = busData?.destination || routeData?.destination || b.route || 'Terminus';
      const routeStops = (b.direction === 'DOWN' && routeData?.downStops?.length) ? routeData.downStops : (routeData?.upStops || []);
      const stops = routeStops.length ? routeStops : (busData?.stops?.length ? busData.stops : (busData?.upcomingStops || []));
      const otherDir = b.direction === 'DOWN' ? 'UP' : 'DOWN';
      const otherStops = otherDir === 'DOWN' ? (routeData?.downStops || []) : (routeData?.upStops || []);
      const otherDest = otherStops[otherStops.length - 1]?.name || '';
      const dirDest = stops[stops.length - 1]?.name || dest;
      const liveOnRoute = busData?.routeBusesCount || routeData?.liveBuses?.length || 1;
      const dirBuses = routeData?.liveBuses ? routeData.liveBuses.filter(x => (x.direction || 'UP') === (b.direction || 'UP')).length : liveOnRoute;
      const track = this.map?.interpolator?.busTracks?.get(b.id);
      const busPos = track
        ? { lat: track.lat, lng: track.lng, s: track.s, matchedPath: b.matchedPath }
        : { lat: b.lat, lng: b.lng, s: b.s, matchedPath: b.matchedPath };
      const srvNow = Date.now() + (this.map?.interpolator?.serverTimeOffsetMs || 0);
      const fixTsMs = Math.max(b.fixTs || 0, track ? (track.fixTs || 0) : 0);
      const fixAgeSec = fixTsMs ? Math.max(0, Math.round((srvNow - fixTsMs) / 1000)) : Math.max(0, Math.round(b.ageSec || 0));
      const renderLagSec = fixAgeSec;
      const hasRouteGeom = track ? track.hasRouteGeom !== false : (b.hasRouteGeom !== false);

      // Speed strictly from two latest REAL fixes (or upstream speed), NEVER from interpolator; unavailable if age > 90s
      let realSpeedKmH = null;
      let isEstimatedSpeed = false;
      const buf = track?.fixBuffer || [];
      if (track?.isStopped) {
        realSpeedKmH = 0;
      } else if (Number.isFinite(track?.realSpeedMs) && buf.length >= 2) {
        realSpeedKmH = Math.round(track.realSpeedMs * 3.6);
      } else if (buf.length >= 2) {
        const f0 = buf[buf.length - 2];
        const f1 = buf[buf.length - 1];
        const dtFix = (f1.ts - f0.ts) / 1000;
        if (dtFix >= 1 && dtFix <= 300) {
          realSpeedKmH = Math.round((haversineM(f0.lat, f0.lng, f1.lat, f1.lng) / dtFix) * 3.6);
        }
      }
      if (realSpeedKmH === null && Number.isFinite(b.speed) && b.speed > 0 && buf.length >= 1) {
        realSpeedKmH = Math.round(b.speed);
      }
      if (realSpeedKmH === null && track && !track.isStopped) {
        const activeV = track.v > 0.3 ? track.v : (track.drSpeedMs > 0.3 ? track.drSpeedMs : (track.lastMovingSpeedMs > 0.3 ? track.lastMovingSpeedMs : 0));
        if (activeV > 0.3) {
          realSpeedKmH = Math.round(activeV * 3.6);
          isEstimatedSpeed = true;
        }
      }
      const speedUnavailable = fixAgeSec > (this.lastBackendCounts?.delayedMaxAgeSec || 900) || realSpeedKmH === null;
      const speedKmh = speedUnavailable ? 0 : realSpeedKmH;
      const vMs = speedUnavailable ? 0 : (speedKmh / 3.6);
      const speedState = speedKmh >= 15 ? 'in transit' : (speedKmh >= 3 ? 'slow' : 'stopped');
      const compass = headingToCompass(track?.heading ?? b.heading ?? 0);
      const liveMaxAge = this.lastBackendCounts?.liveMaxAgeSec || this.lastBackendCounts?.liveThresholdSec || 120;
      const isDelayed = fixAgeSec > liveMaxAge;
      const isStaleGps = fixAgeSec > liveMaxAge;
      const isStopped = !isStaleGps && (track?.isStopped || false);
      const isWaiting = !isStaleGps && !isStopped && (Boolean(track?.isWaitingUpdate) || fixAgeSec > 120);
      const stoppedSec = track?.stoppedSince ? Math.max(0, Math.round((performance.now() - track.stoppedSince) / 1000)) : 0;
      const stoppedDurStr = stoppedSec >= 60 ? `${Math.round(stoppedSec / 60)}m` : `${stoppedSec}s`;

      // Use cached matched road distance when detouring
      const isDetour = Boolean(b.isDetour);
      const detourKey = `${b.id}:${b.fixTs || 0}`;
      const overrideNextDistM = (isDetour && this._detourRoadDistCache?.key === detourKey) ? this._detourRoadDistCache.distM : null;
      const clientEta = computeNextStopAndEta(busPos, stops, vMs > 0 ? vMs : 4.5, { isDetour, overrideNextDistM });
      if (isDetour && stops[clientEta.nextStopIdx] && this._detourRoadDistCache?.key !== detourKey && !this._detourRoadDistInFlight) {
        this._detourRoadDistInFlight = true;
        const ns = stops[clientEta.nextStopIdx];
        api.getRoadDistance(busPos.lat, busPos.lng, ns.lat, ns.lng)
          .then(d => {
            if (d && Number.isFinite(d.distanceM)) {
              this._detourRoadDistCache = { key: detourKey, distM: d.distanceM };
            }
          })
          .finally(() => { this._detourRoadDistInFlight = false; });
      }

      const nearStop = stops.find(s => haversineM(busPos.lat, busPos.lng, s.lat, s.lng) <= 60);
      const stopStateLabel = nearStop ? this.tr('stoppedAtStop', { stop: nearStop.name }) : this.tr('stoppedZero');
      const isTripDone = stops.length > 1 && clientEta.nextStopIdx === stops.length - 1 && clientEta.remainingDistM < 60;
      const nextStopName = isTripDone
        ? this.tr('atTerminus')
        : (b.dirUnclear && !isDetour
          ? this.tr('nextStopUnclear')
          : (clientEta.nextStopName || b.nextStop || busData?.trip?.nextstop || (stops[0]?.name) || (isLoading ? this.tr('loadingNextStop') : this.tr('nextStopUnavailable'))));
      const rawEta = b.eta || busData?.trip?.eta || '';
      const baseEtaDisplay = isTripDone ? this.tr('completed') : (clientEta.etaRangeStr ? `${clientEta.etaRangeStr}` : formatEtaDisplayIst(rawEta, clientEta, isStopped));
      const departures = routeData?.departures || [];
      const schedNote = (!isTripDone && departures.length > 0 && departures[0]?.time) ? this.tr('schedPrefix', { time: departures[0].time }) : '';
      const etaDisplay = isDetour
        ? `${baseEtaDisplay}${schedNote}${this.tr('detourEtaNote')}`
        : `${baseEtaDisplay}${schedNote}`;
      return {
        b, origin, stops, otherDir, otherStops, otherDest, dirDest, dirBuses, hasRouteGeom,
        realSpeedKmH, speedKmh, isEstimatedSpeed, speedUnavailable, speedState, compass, fixAgeSec, renderLagSec, isDelayed, isStaleGps, isStopped, isWaiting,
        stopStateLabel, clientEta, isTripDone, nextStopName, etaDisplay, departures
      };
    };

    const setText = (id, val) => {
      const el = document.getElementById(id);
      if (!el) return;
      const next = String(val);
      if (el.firstChild && el.firstChild.nodeType === 3 && el.childNodes.length === 1) {
        if (el.firstChild.nodeValue !== next) el.firstChild.nodeValue = next;
      } else if (el.textContent !== next) {
        el.textContent = next;
      }
    };

    const patchCard = (busData = null, routeData = null, isLoading = false) => {
      const st = computeCardState(busData, routeData, isLoading);
      const prefixKey = `${st.b.id}:${st.b.routeParentId || 0}:${st.b.direction || 'UP'}:`;
      const skeletonKey = `${prefixKey}${st.stops.length}:${st.departures.length}:${this.lang}`;
      const sameBusAndDir = this._busCardSkeletonKey && this._busCardSkeletonKey.startsWith(prefixKey) && document.getElementById('bus-card-root');
      if ((!sameBusAndDir || (routeData && this._busCardSkeletonKey !== skeletonKey)) || !document.getElementById('bus-card-root')) {
        buildSkeleton(st, routeData, skeletonKey);
      }

      setText('bus-card-towards', (st.b.dirUnclear && !st.b.isDetour) ? this.tr('directionUnclear') : `${this.tr('towards', { dest: st.dirDest })}${st.b.isDetour ? this.tr('detourTag') : ''}`);
      setText('bus-card-origin', this.tr('fromOrigin', { origin: st.origin }));
      const noGeomFlag = st.hasRouteGeom === false ? this.tr('noRouteLine') : '';
      setText('bus-card-stops-live', this.tr('stopsLiveTowards', { stops: st.stops.length || '--', live: st.dirBuses, dest: st.dirDest, noGeom: noGeomFlag }));
      setText('bus-card-next-stop', st.nextStopName);
      setText('bus-card-next-eta', st.etaDisplay);
      setText('bus-card-heading', `${Math.round(this.map?.interpolator?.busTracks?.get(st.b.id)?.heading ?? st.b.heading ?? 0)}° ${st.compass}`);
      setText('btn-bus-follow', this.isFollowingBus ? this.tr('stopFollowing') : this.tr('followBus'));
      const cardDisp = computeCardSpeedDisplay({
        fixAgeSec: st.fixAgeSec,
        realSpeedKmH: st.realSpeedKmH,
        isStopped: st.isStopped,
        speedState: st.speedState,
        isEstimatedSpeed: st.isEstimatedSpeed,
        stopStateLabel: st.stopStateLabel,
        lang: this.lang,
      });
      setText('bus-card-updated-age', cardDisp.updatedText);

      const speedEl = document.getElementById('bus-card-live-speed');
      if (speedEl) {
        if (speedEl.style.color !== cardDisp.color) speedEl.style.color = cardDisp.color;
        if (speedEl.dataset.speedKey !== cardDisp.speedKey) {
          speedEl.dataset.speedKey = cardDisp.speedKey;
          setText('bus-card-speed-main', cardDisp.mainText);
          setText('bus-card-speed-sub', cardDisp.subText);
          const mainEl = document.getElementById('bus-card-speed-main');
          if (mainEl && mainEl.style.fontSize !== cardDisp.mainFontSize) {
            mainEl.style.fontSize = cardDisp.mainFontSize;
          }
        }
      }

      container.querySelectorAll('.overlap-bus-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const oid = Number(btn.dataset.busId);
          const meta = this.map?.activeBusMetadata?.get(oid);
          if (meta) {
            this.map.selectBus(oid);
            this.showBusTelemetry(meta);
          }
        });
      });

      const tl = document.getElementById('bus-stop-timeline');
      if (tl && st.stops.length > 0) {
        for (let idx = 0; idx < st.stops.length; idx++) {
          const s = st.stops[idx];
          const isApproaching = !st.isTripDone && idx === st.clientEta.nextStopIdx;
          const isPassed = st.isTripDone || (st.clientEta.nextStopIdx >= 0 && idx < st.clientEta.nextStopIdx);
          const stopEtaText = isPassed ? this.tr('passed') : (s.eta ? formatEtaDisplayIst(s.eta, null, false) : (st.clientEta.stopEtas[idx]?.label || ''));
          const row = document.getElementById(`bus-stop-row-${idx}`);
          if (row) {
            const wantCls = `stop-tl-item${isApproaching ? ' approaching' : ''}`;
            if (row.className !== wantCls) row.className = wantCls;
            const wantOp = isPassed ? '0.6' : '';
            if (row.style.opacity !== wantOp) row.style.opacity = wantOp;
          }
          const nameEl = document.getElementById(`bus-stop-name-${idx}`);
          if (nameEl) {
            const wantFw = isApproaching ? '700' : '500';
            if (nameEl.style.fontWeight !== wantFw) nameEl.style.fontWeight = wantFw;
          }
          const pillEl = document.getElementById(`bus-stop-pill-${idx}`);
          if (pillEl) {
            const wantDisp = isApproaching ? '' : 'none';
            if (pillEl.style.display !== wantDisp) pillEl.style.display = wantDisp;
            if (isApproaching) {
              const wantTxt = this.tr('approachingNext', { plate: st.b.plate || st.b.id });
              if (pillEl.textContent !== wantTxt) pillEl.textContent = wantTxt;
            }
          }
          const etaEl = document.getElementById(`bus-stop-eta-${idx}`);
          if (etaEl) {
            if (etaEl.textContent !== stopEtaText) etaEl.textContent = stopEtaText;
            const wantClr = isPassed ? 'var(--speed-healthy)' : 'var(--text-muted)';
            if (etaEl.style.color !== wantClr) etaEl.style.color = wantClr;
          }
        }

        if (!this._userScrolledTimeline && this._lastAutoScrollStopIdx !== st.clientEta.nextStopIdx) {
          const appEl = tl.querySelector('.approaching');
          if (appEl) {
            this._programmaticScroll = true;
            appEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
            setTimeout(() => { this._programmaticScroll = false; }, 350);
          }
          this._lastAutoScrollStopIdx = st.clientEta.nextStopIdx;
        }
      }
    };

    const buildSkeleton = (st, routeData, skeletonKey) => {
      const prevTl = document.getElementById('bus-stop-timeline');
      const prevScroll = prevTl ? prevTl.scrollTop : (this._lastScrolledBusId === st.b.id ? this._savedTimelineScroll : null);
      const prevFocusId = document.activeElement?.id || null;
      const nowHm = getCurrentIstHm();
      let nextMarked = false;

      if (this._lastScrolledBusId !== st.b.id) {
        this._lastScrolledBusId = st.b.id;
        this._userScrolledTimeline = false;
        this._savedTimelineScroll = null;
        this._lastAutoScrollStopIdx = null;
      }
      this._busCardSkeletonKey = skeletonKey;

      const overlapList = Array.isArray(st.b.overlappingBuses) && st.b.overlappingBuses.length > 0
        ? `<div id="bus-card-overlapping" style="margin-bottom:10px; padding:8px 10px; border-radius:10px; background:var(--surface-elevated); border:1px solid var(--border-subtle);">
             <div class="meta-label-caps" style="margin-bottom:6px;">${this.tr('alsoAtSpot', { count: st.b.overlappingBuses.length })}</div>
             <div style="display:flex; flex-wrap:wrap; gap:6px;">
               ${st.b.overlappingBuses.slice(0, 6).map(ob => `<button class="filter-chip overlap-bus-btn" data-bus-id="${ob.id}" style="font-size:11px; padding:3px 8px;">${ob.route || 'BMTC'}</button>`).join('')}
             </div>
           </div>`
        : '';

      container.innerHTML = `
        <div id="bus-card-root">
          ${overlapList}
          <div style="margin-bottom:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px;">
              <span class="route-badge ${tc}">${st.b.route || 'BMTC'}</span>
              <span id="bus-card-towards" style="font-weight:700; font-size:16px; color:var(--text-primary);"></span>
            </div>
            <div id="bus-card-origin" style="font-size:12px; color:var(--text-secondary);"></div>
            <div id="bus-card-stops-live" style="font-size:12px; color:var(--text-muted); margin-top:2px;" class="tabular-nums"></div>
          </div>

          <div class="next-stop-tile">
            <div class="meta-label-caps">${this.tr('nextBusStop')}</div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <div id="bus-card-next-stop" style="font-weight:700; font-size:14px; color:var(--text-primary);"></div>
              <div id="bus-card-next-eta" class="tabular-nums" style="font-weight:700; font-size:13px; color:var(--cat-standard); white-space:nowrap;"></div>
            </div>
          </div>

          <div class="bus-stats-grid">
            <div class="bus-stat-box">
              <div class="meta-label-caps">${this.tr('liveSpeed')}</div>
              <div id="bus-card-live-speed" class="bus-stat-val tabular-nums"><span id="bus-card-speed-main"></span><span id="bus-card-speed-sub" style="font-size:11px; font-weight:500; color:var(--text-muted);"></span></div>
              <div style="font-size:10px; color:var(--text-muted); margin-top:2px;" id="bus-card-updated-age"></div>
            </div>
            <div class="bus-stat-box">
              <div class="meta-label-caps">${this.tr('heading')}</div>
              <div id="bus-card-heading" class="bus-stat-val tabular-nums"></div>
            </div>
          </div>

          <div class="bus-stats-grid">
            <div class="bus-stat-box">
              <div class="meta-label-caps">${this.tr('busType')}</div>
              <div style="display:flex; align-items:center; gap:6px; font-size:12px; font-weight:600; color:var(--text-primary);">
                ${typeIcon} <span>${typeLabel}</span>
              </div>
            </div>
            <div class="bus-stat-box">
              <div class="meta-label-caps">${this.tr('vehicleId')}</div>
              <div style="font-size:13px; font-weight:700; color:var(--text-primary);" class="tabular-nums">${st.b.plate || st.b.id}</div>
            </div>
          </div>

          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:${st.otherStops.length > 0 && st.otherDest ? '8px' : '16px'};">
            <button class="btn-primary" id="btn-bus-follow">${this.isFollowingBus ? this.tr('stopFollowing') : this.tr('followBus')}</button>
            <button class="btn-secondary" id="btn-bus-show-all">${this.tr('showAllBuses')}</button>
          </div>
          ${st.otherStops.length > 0 && st.otherDest ? `
            <button class="btn-secondary" id="btn-bus-opposite-buses" style="margin-bottom:16px;">${this.tr('oppositeDirectionBuses', { dest: st.otherDest })}</button>
          ` : ''}

          ${st.departures.length > 0 ? `
            <div class="meta-label-caps">${this.tr('todaysDepartures')} ${routeData?.departuresSource && routeData.departuresSource !== 'upstream' ? `(${routeData.departuresSource})` : ''}</div>
            <div class="departures-scroll tabular-nums">
              ${st.departures.slice(0, 16).map(t => {
        let isNext = false;
        if (!nextMarked && t >= nowHm) { isNext = true; nextMarked = true; }
        return `<span class="dep-chip ${isNext ? 'next' : ''}">${t}${isNext ? this.tr('nextDepTag') : ''}</span>`;
      }).join('')}
            </div>
          ` : ''}

          ${st.stops.length > 0 ? `
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <div class="meta-label-caps" style="margin:0;">${this.tr('fullStopTimeline', { count: st.stops.length })}</div>
              ${st.otherStops.length > 0 && st.otherDest ? `<button class="route-banner-clear" id="btn-bus-other-dir" style="font-size:11px;">${this.tr('towards', { dest: st.otherDest })}</button>` : ''}
            </div>
            <div class="stop-timeline" id="bus-stop-timeline">
              ${st.stops.map((s, idx) => `
                <div class="stop-tl-item" id="bus-stop-row-${idx}">
                  <div>
                    <div id="bus-stop-name-${idx}" style="font-weight:500; color:var(--text-primary);">${s.name}</div>
                    <div id="bus-stop-pill-${idx}" class="approaching-pill" style="display:none;"></div>
                  </div>
                  <div id="bus-stop-eta-${idx}" class="tabular-nums" style="font-size:12px; color:var(--text-muted); white-space:nowrap;"></div>
                </div>
              `).join('')}
            </div>
          ` : ''}
        </div>
      `;

      container.querySelectorAll('.overlap-bus-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const oid = Number(btn.dataset.busId);
          const meta = this.map?.activeBusMetadata?.get(oid);
          if (meta) {
            this.map.selectBus(oid);
            this.showBusTelemetry(meta);
          }
        });
      });

      const tl = document.getElementById('bus-stop-timeline');
      if (tl) {
        if (typeof prevScroll === 'number') {
          tl.scrollTop = prevScroll;
        } else {
          const appEl = tl.querySelector('.approaching');
          if (appEl) appEl.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
        tl.addEventListener('scroll', () => {
          this._savedTimelineScroll = tl.scrollTop;
          if (!this._programmaticScroll) this._userScrolledTimeline = true;
        }, { passive: true });
      }

      document.getElementById('btn-bus-other-dir')?.addEventListener('click', () => {
        this.routeDirection = st.otherDir;
        if (st.b.routeParentId) this.selectRouteById(st.b.routeParentId, st.otherDir);
      });

      document.getElementById('btn-bus-opposite-buses')?.addEventListener('click', () => {
        this.isFollowingBus = false;
        this.map.setFollowingBus(false);
        this.map.selectBus(null);
        this.routeDirection = st.otherDir;
        if (st.b.routeParentId) this.selectRouteById(st.b.routeParentId, st.otherDir);
      });

      document.getElementById('btn-bus-follow')?.addEventListener('click', () => {
        this.isFollowingBus = !this.isFollowingBus;
        this.map.setFollowingBus(this.isFollowingBus);
        setText('btn-bus-follow', this.isFollowingBus ? this.tr('stopFollowing') : this.tr('followBus'));
        this.reportViewportToBackend(true);
      });

      document.getElementById('btn-bus-show-all')?.addEventListener('click', () => {
        this.isFollowingBus = false;
        this.map.setFollowingBus(false);
        this.clearRouteSelection();
        this.closeDrawer();
      });

      if (prevFocusId) {
        document.getElementById(prevFocusId)?.focus?.({ preventScroll: true });
      }
    };

    if (!this._routeDetailsCache) this._routeDetailsCache = new Map();
    const cachedRouteData = (this._selectedBusRouteData && this._selectedBusRouteDataParentId === bus.routeParentId)
      ? this._selectedBusRouteData
      : (this._routeDetailsCache?.get(bus.routeParentId) || null);
    const cachedBusData = (this._selectedBusDetails && this._selectedBusDetails.id === bus.id)
      ? this._selectedBusDetails.data
      : null;

    patchCard(cachedBusData, cachedRouteData, !cachedRouteData);
    if (skipFetch && cachedRouteData) return;

    try {
      const fetchRouteWithRetry = async (rp) => {
        if (!rp) return null;
        const first = await api.getRouteDetails(rp).catch(() => null);
        if (first && (first.upStops?.length || first.downStops?.length)) return first;
        return api.getRouteDetails(rp).catch(() => first);
      };
      let resolvedBusData = cachedBusData;
      let resolvedRouteData = cachedRouteData;

      const routePromise = (cachedRouteData ? Promise.resolve(cachedRouteData) : fetchRouteWithRetry(bus.routeParentId))
        .then(routeData => {
          if (!routeData) return null;
          resolvedRouteData = routeData;
          this._selectedBusRouteData = routeData;
          this._selectedBusRouteDataParentId = bus.routeParentId;
          if (!this._routeDetailsCache) this._routeDetailsCache = new Map();
          if (this._routeDetailsCache.size >= 200) {
            this._routeDetailsCache.delete(this._routeDetailsCache.keys().next().value);
          }
          this._routeDetailsCache.set(bus.routeParentId, routeData);
          if (this.selectedBus?.id === bus.id && this.currentTab === 'bus') {
            if (Array.isArray(routeData.liveBuses) && this.map) {
              const maxVis = this.lastBackendCounts?.delayedMaxAgeSec || 1800;
              const usable = routeData.liveBuses.filter(x => x.lat && x.lng && (x.ageSec || 0) <= maxVis);
              const busDir = bus.direction || 'UP';
              const dirBusIds = usable
                .filter(x => (x.direction || 'UP') === busDir)
                .map(x => x.id);
              if (usable.length > 0 && this.map.interpolator) {
                const tc = bus.typeClass || 'standard';
                const compact = usable.map(x => [
                  x.id, x.plate || `BMTC-${x.id}`, x.route || routeData.routeNo || bus.route, x.lat, x.lng,
                  x.heading || 0, x.speed || 0, x.typeCode || 0, x.nextStop || '', x.eta || '',
                  x.ageSec || 0, x.isOffRoute ? 1 : 0, [], x.isExpress ? 1 : 0,
                  Number(bus.routeParentId || routeData.routeId || 0), x.direction || 'UP',
                  x.s || 0, x.speedMs || 0, x.fixTs || Date.now(), x.isSnapped ? 1 : 0, x.typeClass || tc
                ]);
                this.map.interpolator.updateTelemetry(compact, [], Date.now(), false, true);
              }
              this.map.selectRoute(routeData.routeNo || bus.route, bus.routeParentId || routeData.routeId, dirBusIds, busDir);
              const dirPts = (busDir === 'DOWN' && Array.isArray(routeData.downPoints) && routeData.downPoints.length >= 2)
                ? routeData.downPoints
                : (routeData.points || []);
              const dirStops = (busDir === 'DOWN' && Array.isArray(routeData.downStops) && routeData.downStops.length >= 2)
                ? routeData.downStops
                : (routeData.upStops || []);
              if (dirPts.length >= 2) {
                const catColor = bus.typeClass === 'express' ? '#EA580C' : (bus.typeClass === 'ac' ? '#15803D' : (bus.typeClass === 'feeder' ? '#7C3AED' : '#2563EB'));
                this.map.showRoutePath(routeData.routeNo || bus.route, dirPts, dirStops, catColor);
              }
            }
            patchCard(resolvedBusData, resolvedRouteData, false);
          }
          return routeData;
        })
        .catch(() => null);

      const busPromise = api.getBusDetails(bus.id)
        .then(busData => {
          if (!busData) return null;
          resolvedBusData = busData;
          this._selectedBusDetails = { id: bus.id, data: busData };
          if (this.selectedBus?.id === bus.id && this.currentTab === 'bus') {
            const hasRouteLine = Array.isArray(resolvedRouteData?.points) && resolvedRouteData.points.length >= 2;
            if (!hasRouteLine && (busData?.points?.length >= 2 || busData?.stops?.length >= 2)) {
              const fallbackPts = (busData.points && busData.points.length >= 2)
                ? busData.points
                : busData.stops.map(s => [s.lat, s.lng]).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
              if (fallbackPts.length >= 2) {
                const catColor = bus.typeClass === 'express' ? '#EA580C' : (bus.typeClass === 'ac' ? '#15803D' : (bus.typeClass === 'feeder' ? '#7C3AED' : '#2563EB'));
                this.map.showRoutePath(bus.route || busData.routeNo, fallbackPts, busData.stops || [], catColor);
              }
            }
            patchCard(resolvedBusData, resolvedRouteData, false);
          }
          return busData;
        })
        .catch(() => null);

      await Promise.all([routePromise, busPromise]);
    } catch { }
  }

  renderDirectionsView(container) {
    container.innerHTML = `
      <div class="section-label">${this.tr('planJourneyTitle')}</div>
      <div id="dir-form-wrap" style="display:flex; flex-direction:column; gap:8px; margin-bottom:12px;">
        <div class="search-box dir-field" id="dir-from-field">
          <div class="search-input-wrap">
            <input type="text" id="dir-from-input" class="search-input" placeholder="${this.tr('fromStopPlaceholder')}" autocomplete="off" />
            <button type="button" class="search-clear-btn" id="dir-from-clear" title="${this.tr('clearSearch')}" aria-label="${this.tr('clearSearch')}">${ICONS.close}</button>
          </div>
          <input type="hidden" id="dir-from-id" />
          <div class="autocomplete-list dir-ac-list" id="dir-from-ac" role="listbox"></div>
        </div>
        <div style="display:flex; justify-content:flex-start; align-items:center;">
          <button type="button" class="drawer-close-btn" id="btn-swap-stops" title="${this.tr('swapStops')}" aria-label="${this.tr('swapStops')}">${ICONS.swap}</button>
        </div>
        <div class="search-box dir-field" id="dir-to-field">
          <div class="search-input-wrap">
            <input type="text" id="dir-to-input" class="search-input" placeholder="${this.tr('toStopPlaceholder')}" autocomplete="off" />
            <button type="button" class="search-clear-btn" id="dir-to-clear" title="${this.tr('clearSearch')}" aria-label="${this.tr('clearSearch')}">${ICONS.close}</button>
          </div>
          <input type="hidden" id="dir-to-id" />
          <div class="autocomplete-list dir-ac-list" id="dir-to-ac" role="listbox"></div>
        </div>
        <button type="button" class="btn-primary" id="btn-find-directions">${this.tr('findJourneyOptions')}</button>
      </div>
      <div id="directions-results"></div>
    `;

    const closeAc = (fieldId, acId) => {
      const f = document.getElementById(fieldId);
      const a = document.getElementById(acId);
      if (a) a.style.display = 'none';
      if (f) f.classList.remove('ac-open');
    };

    const bindStopAc = (fieldId, inputId, hiddenId, acId, clearId) => {
      const field = document.getElementById(fieldId);
      const inp = document.getElementById(inputId);
      const hid = document.getElementById(hiddenId);
      const ac = document.getElementById(acId);
      const clr = document.getElementById(clearId);
      let timer = null;
      let reqSeq = 0;

      const selectStopItem = (item) => {
        inp.value = item.dataset.name;
        hid.value = item.dataset.id;
        if (clr) clr.classList.add('visible');
        closeAc(fieldId, acId);
      };

      if (clr) {
        clr.addEventListener('click', () => {
          inp.value = '';
          hid.value = '';
          clr.classList.remove('visible');
          closeAc(fieldId, acId);
          inp.focus();
        });
      }

      inp.addEventListener('input', () => {
        hid.value = '';
        const val = inp.value.trim();
        if (clr) clr.classList.toggle('visible', val.length > 0);
        clearTimeout(timer);
        if (!val) {
          closeAc(fieldId, acId);
          return;
        }
        const mySeq = ++reqSeq;
        timer = setTimeout(async () => {
          const stops = await api.searchStops(val);
          if (mySeq !== reqSeq || inp.value.trim() !== val) return;
          if (api.lastSearchError) {
            ac.innerHTML = `<div style="padding:10px 12px; font-size:12px; color:var(--text-muted);">${this.tr('stopSearchError')}</div>`;
            field.classList.add('ac-open');
            ac.style.display = 'block';
            return;
          }
          if (!stops.length) {
            ac.innerHTML = `<div style="padding:10px 12px; font-size:12px; color:var(--text-muted);">${this.tr('noMatchingStops')}</div>`;
            field.classList.add('ac-open');
            ac.style.display = 'block';
            return;
          }
          ac.innerHTML = stops.slice(0, 10).map(s => `
            <div class="ac-item" role="option" data-id="${s.id}" data-name="${s.name}">
              <span class="ac-item-name">${s.name}</span>
              <span class="ac-item-hint">${s.hint || this.tr('bmtcStop')}</span>
            </div>
          `).join('');
          field.classList.add('ac-open');
          ac.style.display = 'block';
          ac.querySelectorAll('.ac-item').forEach(item => {
            item.addEventListener('mousedown', (ev) => ev.preventDefault());
            item.addEventListener('click', () => selectStopItem(item));
          });
        }, 150);
      });

      inp.addEventListener('keydown', (e) => {
        const isOpen = ac && ac.style.display !== 'none';
        const items = isOpen ? Array.from(ac.querySelectorAll('.ac-item')) : [];
        if (e.key === 'ArrowDown' && items.length) {
          e.preventDefault();
          let idx = items.findIndex(el => el.classList.contains('active'));
          idx = (idx + 1) % items.length;
          items.forEach((el, i) => el.classList.toggle('active', i === idx));
          items[idx].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp' && items.length) {
          e.preventDefault();
          let idx = items.findIndex(el => el.classList.contains('active'));
          idx = idx <= 0 ? items.length - 1 : idx - 1;
          items.forEach((el, i) => el.classList.toggle('active', i === idx));
          items[idx].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter') {
          if (isOpen && items.length) {
            e.preventDefault();
            const target = items.find(el => el.classList.contains('active')) || items[0];
            if (target) selectStopItem(target);
          } else if (document.getElementById('dir-from-id')?.value && document.getElementById('dir-to-id')?.value) {
            e.preventDefault();
            document.getElementById('btn-find-directions')?.click();
          }
        } else if (e.key === 'Escape' && isOpen) {
          e.preventDefault();
          e.stopPropagation();
          closeAc(fieldId, acId);
        }
      });
    };

    bindStopAc('dir-from-field', 'dir-from-input', 'dir-from-id', 'dir-from-ac', 'dir-from-clear');
    bindStopAc('dir-to-field', 'dir-to-input', 'dir-to-id', 'dir-to-ac', 'dir-to-clear');

    if (this._dirOutsideHandler) {
      document.removeEventListener('mousedown', this._dirOutsideHandler);
    }
    this._dirOutsideHandler = (ev) => {
      const ff = document.getElementById('dir-from-field');
      const tf = document.getElementById('dir-to-field');
      if (ff && !ff.contains(ev.target)) closeAc('dir-from-field', 'dir-from-ac');
      if (tf && !tf.contains(ev.target)) closeAc('dir-to-field', 'dir-to-ac');
    };
    document.addEventListener('mousedown', this._dirOutsideHandler);

    document.getElementById('btn-swap-stops').addEventListener('click', () => {
      const fIn = document.getElementById('dir-from-input');
      const tIn = document.getElementById('dir-to-input');
      const fId = document.getElementById('dir-from-id');
      const tId = document.getElementById('dir-to-id');
      const fClr = document.getElementById('dir-from-clear');
      const tClr = document.getElementById('dir-to-clear');
      [fIn.value, tIn.value] = [tIn.value, fIn.value];
      [fId.value, tId.value] = [tId.value, fId.value];
      if (fClr) fClr.classList.toggle('visible', fIn.value.trim().length > 0);
      if (tClr) tClr.classList.toggle('visible', tIn.value.trim().length > 0);
      closeAc('dir-from-field', 'dir-from-ac');
      closeAc('dir-to-field', 'dir-to-ac');
    });

    const planBtn = document.getElementById('btn-find-directions');
    planBtn.addEventListener('click', async () => {
      closeAc('dir-from-field', 'dir-from-ac');
      closeAc('dir-to-field', 'dir-to-ac');
      const fIn = document.getElementById('dir-from-input');
      const tIn = document.getElementById('dir-to-input');
      const fVal = fIn.value.trim();
      const tVal = tIn.value.trim();
      const fId = document.getElementById('dir-from-id');
      const tId = document.getElementById('dir-to-id');
      const depTime = '';
      const results = document.getElementById('directions-results');

      if (!fVal || !tVal) {
        results.innerHTML = `<div style="color:var(--status-cached); font-size:13px;">${this.tr('enterBothStops')}</div>`;
        return;
      }

      planBtn.disabled = true;
      planBtn.style.opacity = '0.65';
      results.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">${this.tr('planningJourney')}</div>`;

      try {
        const resolveStop = async (val, inputEl, hiddenEl) => {
          if (hiddenEl.value) return;
          const stops = await api.searchStops(val);
          if (stops.length) {
            const exact = stops.find(s => String(s.name || '').trim().toLowerCase() === val.toLowerCase()) || stops[0];
            hiddenEl.value = exact.id;
            inputEl.value = exact.name;
          }
        };
        await Promise.all([
          resolveStop(fVal, fIn, fId),
          resolveStop(tVal, tIn, tId),
        ]);

        if (!fId.value || !tId.value) {
          results.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">${this.tr('stopsNotFoundDropdown')}</div>`;
          return;
        }
        if (String(fId.value) === String(tId.value)) {
          results.innerHTML = `<div style="color:var(--status-cached); font-size:13px;">${this.tr('sameOriginDest')}</div>`;
          return;
        }

        const res = await api.getDirections(fId.value, tId.value, depTime);
        if (res.errorCode || res.error) {
          const msg = res.errorCode ? this.getFriendlyErrorMsg(res.errorCode) : this.tr('err_http_400');
          results.innerHTML = `<div style="color:var(--status-offline); font-size:13px;">${escapeHtml(msg)} <button type="button" class="route-banner-clear" id="btn-retry-dir" style="margin-left:6px;">${this.tr('retryBtn')}</button></div>`;
          document.getElementById('btn-retry-dir')?.addEventListener('click', () => planBtn.click());
          return;
        }

        if (Array.isArray(res.options) && res.options.length > 0) {
          results.innerHTML = res.options.map((opt, oi) => {
            const transferText = opt.transfers === 0
              ? this.tr('directLabel')
              : (opt.transfers === 1 ? this.tr('transferSingular') : this.tr('transferPlural', { n: opt.transfers }));
            const headerTitle = Number.isFinite(opt.totalMin)
              ? this.tr('optionNMin', { n: oi + 1, min: opt.totalMin })
              : `${this.tr('optionLabel', { n: oi + 1 })} &middot; ${this.tr('stopsAwayLabel', { n: opt.totalStops })}`;
            const headerMeta = `${transferText}${opt.totalDistKm ? ` &middot; ${opt.totalDistKm} km` : ''}`;
            return `
            <div class="card-item" style="margin-bottom:10px;">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; gap:8px;">
                <span style="font-weight:700; font-size:14px;">${headerTitle}</span>
                <span style="font-size:12px; color:var(--text-secondary);">${headerMeta}</span>
              </div>
              ${opt.legs.map((leg, li) => `
                ${li > 0 ? `<div style="font-size:11px; color:var(--text-muted); margin:4px 0 2px 4px;">${this.tr('interchangeBadge')}: ${escapeHtml(leg.boardStopName)}</div>` : ''}
                <div class="dir-leg-row" data-route-id="${leg.routeId}" data-dir="${leg.direction}" style="padding:6px 8px; margin-top:4px; border-radius:8px; background:var(--surface-base); cursor:pointer;">
                  <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                    <span class="route-badge">${escapeHtml(leg.routeNo)}</span>
                    <span class="tabular-nums" style="font-size:11px; color:var(--text-muted); font-weight:600;">
                      ${escapeHtml(leg.direction)} &middot; ${escapeHtml(leg.serviceCategory === 'express' ? 'Express' : (leg.serviceCategory === 'ac' ? 'AC' : 'Standard'))}
                    </span>
                  </div>
                  <div style="font-size:12px; color:var(--text-primary); margin-top:3px;">${escapeHtml(leg.boardStopName)} &rarr; ${escapeHtml(leg.alightStopName)}</div>
                  <div style="font-size:11px; color:var(--text-muted);">${this.tr('stopsAwayLabel', { n: leg.stopsCount })} &middot; ${leg.distKm} km</div>
                </div>
              `).join('')}
            </div>
          `;
          }).join('');
          results.querySelectorAll('.dir-leg-row').forEach(row => {
            row.addEventListener('click', () => {
              this.routeDirection = row.dataset.dir || 'UP';
              this.selectRouteById(row.dataset.routeId);
            });
          });
          return;
        }

        const directList = Array.isArray(res.directRoutes) && res.directRoutes.length > 0
          ? res.directRoutes
          : (Array.isArray(res.routes) ? res.routes : []);

        if (directList.length === 0) {
          results.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">${this.tr('noBusRoutesFound')}</div>`;
          return;
        }

        const fromName = fIn.value.trim();
        const toName = tIn.value.trim();
        const fareInfo = await api.getFare(fId.value, tId.value, directList[0]?.routeNo || '');
        const liveByRouteId = new Map();
        const liveMax = this.lastBackendCounts?.liveMaxAgeSec || 120;
        for (const b of this.currentBuses) {
          if ((b[10] || 0) <= liveMax && b[14]) {
            liveByRouteId.set(Number(b[14]), (liveByRouteId.get(Number(b[14])) || 0) + 1);
          }
        }

        results.innerHTML = `<div style="font-size:11px; color:var(--text-muted); margin-bottom:6px;">${this.tr('directRoutesSummary', { count: directList.length })}</div>` +
          directList.map(r => {
            const liveN = r.activeBusesCount ?? (liveByRouteId.get(Number(r.routeId)) || 0);
            const stopsVal = r.stopsAway ?? r.stopCount ?? '--';
            const distKm = r.distanceKm ?? fareInfo?.distanceKm;
            const fare = r.estimatedFare ?? fareInfo?.estimatedFareInr;
            return `
              <div class="card-item dir-route-card" data-route-id="${r.routeId}">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:4px;">
                  <span class="route-badge">${r.routeNo || 'BMTC'}</span>
                  <span class="tabular-nums" style="font-size:12px; font-weight:700; color:var(--text-primary);">
                    ${fare ? `≈ ₹${fare}` : this.tr('directLabel')}
                  </span>
                </div>
                <div style="font-size:12px; color:var(--text-primary); margin-bottom:2px; word-break:break-word;">${this.tr('boardingAlighting', { from: fromName, to: toName })}</div>
                <div style="font-size:11.5px; color:var(--text-secondary);">
                  ${this.tr('directLabel')} &middot; ${this.tr('stopsAwayLabel', { n: stopsVal })}${distKm ? ` &middot; ${distKm} km` : ''}${liveN > 0 ? ` &middot; <span style="color:var(--speed-healthy); font-weight:600;">${this.tr('busesLiveCount', { count: liveN })}</span>` : ''}
                </div>
              </div>
            `;
          }).join('');

        results.querySelectorAll('.dir-route-card').forEach(c => {
          c.addEventListener('click', () => this.selectRouteById(c.dataset.routeId));
        });
      } catch {
        results.innerHTML = `<div style="color:var(--status-offline); font-size:13px;">${this.tr('journeyError')}</div>`;
      } finally {
        planBtn.disabled = false;
        planBtn.style.opacity = '';
      }
    });
  }

  async renderFareView(container) {
    container.innerHTML = `
      <div class="section-label">${this.tr('fareCalcTitle')}</div>
      <div id="fare-form-wrap" style="display:flex; flex-direction:column; gap:8px; margin-bottom:12px;">
        <div class="search-box dir-field" id="fare-from-field">
          <div class="search-input-wrap">
            <input type="text" id="fare-from-input" class="search-input" placeholder="${this.tr('fromStopPlaceholder')}" autocomplete="off" />
            <button type="button" class="search-clear-btn" id="fare-from-clear" title="${this.tr('clearSearch')}" aria-label="${this.tr('clearSearch')}">${ICONS.close}</button>
          </div>
          <input type="hidden" id="fare-from-id" />
          <div class="autocomplete-list dir-ac-list" id="fare-from-ac" role="listbox"></div>
        </div>
        <div class="search-box dir-field" id="fare-to-field">
          <div class="search-input-wrap">
            <input type="text" id="fare-to-input" class="search-input" placeholder="${this.tr('toStopPlaceholder')}" autocomplete="off" />
            <button type="button" class="search-clear-btn" id="fare-to-clear" title="${this.tr('clearSearch')}" aria-label="${this.tr('clearSearch')}">${ICONS.close}</button>
          </div>
          <input type="hidden" id="fare-to-id" />
          <div class="autocomplete-list dir-ac-list" id="fare-to-ac" role="listbox"></div>
        </div>
        <div style="display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--text-secondary);">
          <label for="fare-service-select">${this.tr('fareServiceLabel')}</label>
          <select id="fare-service-select" style="padding:8px 10px; border:1px solid var(--border-subtle); border-radius:8px; background:var(--bg-input); color:var(--text-primary); font-size:13px;">
            <option value="">${this.tr('fareOrdinary')}</option>
            <option value="V-">${this.tr('fareAc')}</option>
          </select>
        </div>
        <button type="button" class="btn-primary" id="btn-calc-fare">${this.tr('calculateFare')}</button>
      </div>
      <div id="fare-results"></div>
    `;

    const closeAc = (fieldId, acId) => {
      const f = document.getElementById(fieldId);
      const a = document.getElementById(acId);
      if (a) a.style.display = 'none';
      if (f) f.classList.remove('ac-open');
    };

    const bindStop = (fieldId, inputId, hiddenId, acId, clearId) => {
      const field = document.getElementById(fieldId);
      const inp = document.getElementById(inputId);
      const hid = document.getElementById(hiddenId);
      const ac = document.getElementById(acId);
      const clr = document.getElementById(clearId);
      let timer = null;
      let seq = 0;

      const pick = (item) => {
        inp.value = item.dataset.name;
        hid.value = item.dataset.id;
        if (clr) clr.classList.add('visible');
        closeAc(fieldId, acId);
      };

      if (clr) {
        clr.addEventListener('click', () => {
          inp.value = '';
          hid.value = '';
          clr.classList.remove('visible');
          closeAc(fieldId, acId);
          inp.focus();
        });
      }

      inp.addEventListener('input', () => {
        hid.value = '';
        const val = inp.value.trim();
        if (clr) clr.classList.toggle('visible', val.length > 0);
        clearTimeout(timer);
        if (!val) { closeAc(fieldId, acId); return; }
        const mySeq = ++seq;
        timer = setTimeout(async () => {
          const stops = await api.searchStops(val);
          if (mySeq !== seq || inp.value.trim() !== val) return;
          if (!stops.length) {
            ac.innerHTML = `<div style="padding:10px 12px; font-size:12px; color:var(--text-muted);">${this.tr('noMatchingStops')}</div>`;
            field.classList.add('ac-open');
            ac.style.display = 'block';
            return;
          }
          ac.innerHTML = stops.slice(0, 8).map(s => `
            <div class="ac-item" role="option" data-id="${s.id}" data-name="${s.name}">
              <span class="ac-item-name">${s.name}</span>
              <span class="ac-item-hint">${s.hint || this.tr('bmtcStop')}</span>
            </div>
          `).join('');
          field.classList.add('ac-open');
          ac.style.display = 'block';
          ac.querySelectorAll('.ac-item').forEach(it => {
            it.addEventListener('mousedown', (ev) => ev.preventDefault());
            it.addEventListener('click', () => pick(it));
          });
        }, 150);
      });
    };

    bindStop('fare-from-field', 'fare-from-input', 'fare-from-id', 'fare-from-ac', 'fare-from-clear');
    bindStop('fare-to-field', 'fare-to-input', 'fare-to-id', 'fare-to-ac', 'fare-to-clear');

    document.getElementById('btn-calc-fare').addEventListener('click', async () => {
      closeAc('fare-from-field', 'fare-from-ac');
      closeAc('fare-to-field', 'fare-to-ac');
      const fIn = document.getElementById('fare-from-input');
      const tIn = document.getElementById('fare-to-input');
      const fId = document.getElementById('fare-from-id');
      const tId = document.getElementById('fare-to-id');
      const svcPrefix = document.getElementById('fare-service-select')?.value || '';
      const out = document.getElementById('fare-results');

      if (!fIn.value.trim() || !tIn.value.trim()) {
        out.innerHTML = `<div style="color:var(--status-cached); font-size:13px;">${this.tr('enterBothStops')}</div>`;
        return;
      }
      out.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">${this.tr('calculatingFare')}</div>`;

      try {
        if (!fId.value) {
          const s = await api.searchStops(fIn.value.trim());
          if (s.length) { fId.value = s[0].id; fIn.value = s[0].name; }
        }
        if (!tId.value) {
          const s = await api.searchStops(tIn.value.trim());
          if (s.length) { tId.value = s[0].id; tIn.value = s[0].name; }
        }
        if (!fId.value || !tId.value) {
          out.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">${this.tr('stopsNotFoundDropdown')}</div>`;
          return;
        }
        if (String(fId.value) === String(tId.value)) {
          out.innerHTML = `<div style="color:var(--status-cached); font-size:13px;">${this.tr('sameOriginDest')}</div>`;
          return;
        }

        const [fareRes, dirRes] = await Promise.all([
          api.getFare(fId.value, tId.value, svcPrefix),
          api.getDirections(fId.value, tId.value),
        ]);
        if (!fareRes || fareRes.errorCode || fareRes.error) {
          const msg = fareRes?.errorCode ? this.getFriendlyErrorMsg(fareRes.errorCode) : this.tr('fareUnavailable');
          out.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">${escapeHtml(msg)} <button type="button" class="route-banner-clear" id="btn-retry-fare" style="margin-left:6px;">${this.tr('retryBtn')}</button></div>`;
          document.getElementById('btn-retry-fare')?.addEventListener('click', () => document.getElementById('btn-calc-fare')?.click());
          return;
        }
        const directRoutes = Array.isArray(dirRes?.directRoutes) ? dirRes.directRoutes : [];
        const range = fareRes.officialRangeInr;
        const rangeText = range
          ? (range.min != null ? `₹${range.min} – ₹${range.max}` : `Up to ₹${range.max}`)
          : this.tr('fareUnavailable');
        const fareHeadline = fareRes.fareAvailable && Number.isFinite(fareRes.estimatedFareInr)
          ? `₹${fareRes.estimatedFareInr}`
          : rangeText;
        out.innerHTML = `
          <div class="card-item" style="margin-bottom:8px;">
            <div class="meta-label-caps">${fareRes.fareAvailable ? this.tr('fareEstimatedLabel') : this.tr('fareOfficialRangeLabel')}</div>
            <div style="display:flex; justify-content:space-between; align-items:baseline; margin:4px 0 6px;">
              <span class="tabular-nums" style="font-size:20px; font-weight:800; color:var(--text-primary);">${escapeHtml(fareHeadline)}</span>
              <span style="font-size:12px; color:var(--text-secondary);">${this.tr('fareDistanceLabel')}: ${fareRes.distanceKm} km</span>
            </div>
            <div style="font-size:12px; color:var(--text-secondary); margin-bottom:6px;">${svcPrefix === 'V-' ? this.tr('fareAc') : this.tr('fareOrdinary')}</div>
            ${directRoutes.length > 0 ? `
              <div style="font-size:11.5px; color:var(--text-muted); margin-bottom:4px;">${this.tr('fareDirectRoutesFound')}</div>
              <div style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:6px;">
                ${directRoutes.slice(0, 6).map(r => `<span class="route-badge">${escapeHtml(r.routeNo)}</span>`).join('')}
              </div>
            ` : ''}
            <div style="font-size:11px; color:var(--text-muted); line-height:1.4; margin-bottom:4px;">
              ${escapeHtml(fareRes.source || '')}${fareRes.effectiveDate ? ` (${escapeHtml(fareRes.effectiveDate)})` : ''}
            </div>
            <div style="font-size:11px; color:var(--text-muted); line-height:1.4;">${escapeHtml(fareRes.reason || this.tr('fareUnverifiedNote'))}</div>
          </div>
        `;
      } catch {
        out.innerHTML = `<div style="color:var(--status-offline); font-size:13px;">${this.tr('fareUnavailable')}</div>`;
      }
    });
  }

  async performSearch(query) {
    const q = query.trim();
    const normQ = normalizeRouteToken(q);
    const dd = document.getElementById('drawer-autocomplete');
    const searchBox = document.getElementById('drawer-search-box');
    if (!dd) return;
    if (searchBox) searchBox.classList.add('ac-open');
    dd.style.display = 'block';
    dd.innerHTML = `<div style="padding:10px 12px; font-size:12px; color:var(--text-muted);">${this.tr('searching')}</div>`;

    const scope = this.searchScope || 'all';
    const wantRoutes = scope === 'all' || scope === 'routes';
    const wantStops = scope === 'all' || scope === 'stops';
    const wantBuses = scope === 'all' || scope === 'buses';

    const extraExpQueries = wantRoutes ? expandExpressSearchQueries(q) : [];
    const [baseRoutes, stops, ...extraRouteSets] = await Promise.all([
      wantRoutes ? api.searchRoutes(q) : Promise.resolve([]),
      wantStops ? api.searchStops(q) : Promise.resolve([]),
      ...extraExpQueries.map(eq => api.searchRoutes(eq)),
    ]);
    let routes = rankAndFilterRouteResults([...baseRoutes, ...extraRouteSets.flat()], q);
    const searchErr = api.lastSearchError;

    let usedPrefixFallback = false;
    if (wantRoutes && routes.length === 0 && !searchErr && !isExpressQuery(q)) {
      const prefix = extractRoutePrefix(q);
      if (prefix) {
        const prefixRoutes = await api.searchRoutes(prefix);
        if (prefixRoutes.length > 0) {
          routes = rankAndFilterRouteResults(prefixRoutes, q);
          usedPrefixFallback = true;
        }
      }
    }

    const liveCounts = countLiveBusesByRoute(this.currentBuses, this.lastBackendCounts?.liveMaxAgeSec || 120);
    const matchedBuses = wantBuses ? findMatchingLiveBuses(this.currentBuses, q, scope, 6) : [];

    let html = '';
    if (usedPrefixFallback && routes.length > 0) {
      html += `<div style="padding:8px 12px; font-size:11px; color:var(--status-cached); border-bottom:1px solid var(--border-subtle);">${escapeHtml(this.tr('noExactRoutePrefixHint', { query: q.toUpperCase() }))}</div>`;
    }
    for (const r of routes.slice(0, 12)) {
      const pid = Number(r.routeParentId || 0);
      const liveN = (pid > 0 ? liveCounts.byParentId.get(pid) : 0) || liveCounts.byNormRoute.get(normalizeRouteToken(r.routeNo)) || 0;
      const svcLabel = getRouteServiceLabel(r.routeNo);
      const liveBadge = liveN > 0
        ? `<span style="color:var(--speed-healthy); font-weight:600;">${escapeHtml(this.tr('routeLiveTag', { count: liveN }))}</span>`
        : `<span>${escapeHtml(this.tr('routeNoLiveTag'))}</span>`;
      html += `
        <div class="ac-item" role="option" data-type="route" data-id="${escapeHtml(r.routeParentId)}" data-no="${escapeHtml(r.routeNo)}" data-name="${escapeHtml(r.routeName || '')}">
          <span class="route-badge" style="flex-shrink:0;">${escapeHtml(r.routeNo)}</span>
          ${r.routeName ? `<span class="ac-item-name" style="color:var(--text-secondary); font-size:12px;">${escapeHtml(r.routeName)}</span>` : ''}
          <span class="ac-item-hint">${escapeHtml(svcLabel)} &middot; ${liveBadge}</span>
        </div>
      `;
    }
    for (const s of stops.slice(0, 5)) {
      html += `
        <div class="ac-item" role="option" data-type="stop" data-id="${escapeHtml(s.id)}" data-lat="${escapeHtml(s.lat)}" data-lng="${escapeHtml(s.lng)}" data-name="${escapeHtml(s.name)}">
          <span class="ac-item-name">${escapeHtml(s.name)}</span>
          <span class="ac-item-hint">${escapeHtml(s.hint || this.tr('bmtcStop'))}</span>
        </div>
      `;
    }
    for (const bus of matchedBuses) {
      html += `
        <div class="ac-item" role="option" data-type="bus" data-id="${escapeHtml(bus.id)}" data-plate="${escapeHtml(bus.plate)}" data-no="${escapeHtml(bus.routeNo)}" data-lat="${escapeHtml(bus.lat)}" data-lng="${escapeHtml(bus.lng)}">
          <span class="ac-item-name">${escapeHtml(bus.plate)} · <span class="route-badge ${escapeHtml(bus.typeClass)}">${escapeHtml(bus.routeNo)}</span></span>
          <span class="ac-item-hint">${escapeHtml(this.tr('liveBusHint'))}</span>
        </div>
      `;
    }
    if (!html) {
      const errMsg = searchErr ? this.getFriendlyErrorMsg(searchErr) : this.tr('noMatches');
      html = `<div style="padding:12px; font-size:12px; color:var(--text-muted);">${escapeHtml(errMsg)}${searchErr ? ` <button type="button" class="route-banner-clear" id="btn-retry-search" style="margin-left:6px;">${this.tr('retryBtn')}</button>` : ''}</div>`;
    }
    dd.innerHTML = html;
    document.getElementById('btn-retry-search')?.addEventListener('click', () => this.performSearch(query));

    dd.querySelectorAll('.ac-item').forEach(item => {
      item.addEventListener('mousedown', (ev) => ev.preventDefault());
      item.addEventListener('click', () => {
        dd.style.display = 'none';
        if (searchBox) searchBox.classList.remove('ac-open');
        if (item.dataset.type === 'route') {
          this.saveRecentSearch({ type: 'route', id: item.dataset.id, title: item.dataset.no, subtitle: item.dataset.name });
          this.selectRouteById(item.dataset.id);
        } else if (item.dataset.type === 'stop') {
          const lat = parseFloat(item.dataset.lat);
          const lng = parseFloat(item.dataset.lng);
          this.saveRecentSearch({ type: 'stop', id: item.dataset.id, title: item.dataset.name, subtitle: this.tr('bmtcStop'), lat, lng });
          if (!isNaN(lat) && !isNaN(lng) && this.map?.map) {
            this.map.map.flyTo({ center: [lng, lat], zoom: 16, duration: 700 });
          }
          this.handleStopClick({ stopid: Number(item.dataset.id), name: item.dataset.name, lat, lng });
        } else if (item.dataset.type === 'bus') {
          const bid = Number(item.dataset.id);
          this.saveRecentSearch({ type: 'bus', id: bid, title: item.dataset.plate, subtitle: item.dataset.no });
          const meta = this.map?.activeBusMetadata?.get(bid);
          if (meta) {
            this.map.selectBus(bid);
            this.showBusTelemetry(meta);
          } else {
            const lat = parseFloat(item.dataset.lat);
            const lng = parseFloat(item.dataset.lng);
            if (!isNaN(lat) && !isNaN(lng) && this.map?.map) {
              this.map.map.flyTo({ center: [lng, lat], zoom: 16, duration: 700 });
            }
          }
        }
      });
    });
  }

  async selectRouteById(routeId, directionFilter = null) {
    try {
      const data = await api.getRouteDetails(routeId);
      this.selectedRoute = data;
      const stops = this.routeDirection === 'DOWN' && data.downStops?.length ? data.downStops : data.upStops;
      const pts = this.routeDirection === 'DOWN' && data.downPoints?.length ? data.downPoints : data.points;
      const firstBus = this.currentBuses.find(b => b[14] === Number(routeId));
      const tc = firstBus ? firstBus[20] : 'standard';
      const catColor = tc === 'express' ? '#C94605' : (tc === 'ac' ? '#157A4B' : (tc === 'feeder' ? '#7A4FD6' : '#2F5FD0'));
      const maxVisibleAge = this.lastBackendCounts?.delayedMaxAgeSec || 1800;
      const usableBuses = Array.isArray(data.liveBuses) ? data.liveBuses.filter(b => b.lat && b.lng && (b.ageSec || 0) <= maxVisibleAge) : [];
      const dirBuses = directionFilter ? usableBuses.filter(b => (b.direction || 'UP') === directionFilter) : usableBuses;
      const routeBusIds = dirBuses.map(b => b.id);
      this.map.selectRoute(data.routeNo, Number(routeId), routeBusIds, directionFilter);
      // Immediately ingest any liveBuses from /api/route/:id (as partial update!) so all buses on the selected route draw immediately
      if (usableBuses.length > 0 && this.map?.interpolator) {
        const compact = usableBuses
          .map(b => [
            b.id, b.plate || `BMTC-${b.id}`, b.route || data.routeNo, b.lat, b.lng, b.heading || 0, b.speed || 0,
            b.typeCode || 0, b.nextStop || '', b.eta || '', b.ageSec || 0, b.isOffRoute ? 1 : 0, [],
            b.isExpress ? 1 : 0, Number(routeId), b.direction || 'UP', b.s || 0, b.speedMs || 0,
            b.fixTs || Date.now(), b.isSnapped ? 1 : 0, b.typeClass || tc
          ]);
        this.map.interpolator.updateTelemetry(compact, [], Date.now(), false, true);
      }
      this.map.showRoutePath(data.routeNo, pts, stops, catColor, dirBuses);

      const banner = document.getElementById('route-banner');
      const bText = document.getElementById('route-banner-text');
      if (banner && bText) {
        const liveCount = data.liveBuses?.length || 0;
        const missingNote = (!data.points || data.points.length < 2) ? ` ${this.tr('geometryUnavailable')}` : '';
        bText.innerHTML = liveCount === 0
          ? `<strong>${data.routeNo}</strong> &middot; ${this.tr('noLiveBusPositionsBanner')}${missingNote}`
          : `${this.tr('showingRoute')} <strong>${data.routeNo}</strong> &middot; ${this.tr('busesLiveCount', { count: liveCount })}${missingNote}`;
        banner.style.display = 'inline-flex';
      }
      this.openDrawer('routes');
    } catch (err) {
      console.error('Error selecting route:', err);
    }
  }

  renderClusterCard(container) {
    const cluster = this.selectedCluster;
    if (!cluster) return;
    const members = (cluster.memberIds || [])
      .map(id => this.map?.activeBusMetadata?.get(Number(id)))
      .filter(Boolean);

    container.innerHTML = `
      <div style="margin-bottom:12px;">
        <div style="font-weight:700; font-size:16px; color:var(--text-primary);">${this.tr('busesAtLocation', { count: members.length })}</div>
        <div style="font-size:12px; color:var(--text-secondary);">${this.tr('tapBusInspect')}</div>
      </div>
      <div>
        ${members.map(m => `
          <div class="card-item cluster-bus-item" data-bus-id="${m.id}" style="display:flex; justify-content:space-between; align-items:center; cursor:pointer;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="route-badge ${m.typeClass || 'standard'}">${m.route || 'BMTC'}</span>
              <div>
                <div style="font-weight:600; font-size:13px; color:var(--text-primary);">${m.plate || m.id}</div>
                <div style="font-size:11px; color:var(--text-muted);">${m.nextStop ? this.tr('clusterNext', { stop: m.nextStop }) : (m.direction || 'UP')}</div>
              </div>
            </div>
            <span class="tabular-nums" style="font-size:12px; color:var(--text-secondary);">${m.speed ? `${m.speed} km/h` : this.tr('clusterStopped')}</span>
          </div>
        `).join('')}
      </div>
    `;

    container.querySelectorAll('.cluster-bus-item').forEach(el => {
      el.addEventListener('click', () => {
        const bid = Number(el.dataset.busId);
        const meta = this.map?.activeBusMetadata?.get(bid);
        if (meta) {
          this.map.selectBus(bid);
          this.showBusTelemetry(meta);
        }
      });
    });
  }

  showBusTelemetry(bus) {
    if (bus?.isCluster && Array.isArray(bus.memberIds)) {
      this.selectedCluster = bus;
      this.openDrawer('cluster');
      return;
    }
    if (this.selectedBus?.id !== bus.id) {
      this.isFollowingBus = false;
      this.map.setFollowingBus(false);
    }
    this.selectedCluster = null;
    this.selectedBus = bus;
    this._lastShownBusDir = bus.direction || 'UP';
    this.reportViewportToBackend(true);
    if (bus.routeParentId) {
      api.getRouteDetails(bus.routeParentId).then(data => {
        if (this.selectedBus?.id === bus.id) {
          this._selectedBusRouteData = data;
          const isDown = (this.selectedBus.direction || 'UP') === 'DOWN';
          const stops = isDown && data.downStops?.length ? data.downStops : data.upStops;
          const pts = isDown && data.downPoints?.length ? data.downPoints : data.points;
          const catColor = bus.typeClass === 'express' ? '#C94605' : (bus.typeClass === 'ac' ? '#157A4B' : (bus.typeClass === 'feeder' ? '#7A4FD6' : '#2F5FD0'));
          this.map.showRoutePath(data.routeNo, pts, stops, catColor);
          const banner = document.getElementById('route-banner');
          const bText = document.getElementById('route-banner-text');
          if (banner && bText) {
            const dirDest = stops[stops.length - 1]?.name || data.destination || '';
            const dirCount = (data.liveBuses || []).filter(b => (b.direction || 'UP') === (this.selectedBus.direction || 'UP')).length || 1;
            const missingNote = (!pts || pts.length < 2) ? ' (geometry unavailable)' : '';
            bText.innerHTML = `Showing route <strong>${data.routeNo}</strong> &middot; ${dirCount} live towards ${dirDest}${missingNote}`;
            banner.style.display = 'inline-flex';
          }
        }
      }).catch(() => { });
    }
    this.openDrawer('bus');
  }

  async handleStopClick(stop) {
    if (!stop) return;
    this.selectedStop = stop;
    this.openDrawer('stop');
  }

  async renderStopCard(container) {
    const stop = this.selectedStop;
    if (!stop) return;
    const stopId = stop.stopid || stop.id;
    container.innerHTML = `
      <div id="stop-card-root">
        <div style="margin-bottom:12px;">
          <div class="meta-label-caps">${this.tr('busStop')}</div>
          <div id="stop-card-name" style="font-weight:700; font-size:16px; color:var(--text-primary);">${stop.name || 'Stop'}</div>
        </div>
        <div id="stop-arrivals-list" style="font-size:12px; color:var(--text-secondary);">${this.tr('loadingArrivals')}</div>
      </div>
    `;
    try {
      const data = await api.getStopArrivals(stopId);
      const listEl = document.getElementById('stop-arrivals-list');
      if (!listEl || this.selectedStop?.stopid !== stop.stopid) return;
      const arrivals = Array.isArray(data?.arrivals) ? data.arrivals : [];
      if (arrivals.length === 0) {
        listEl.innerHTML = `<div style="padding:12px 0; color:var(--text-muted);">${this.tr('noLiveArrivals')}</div>`;
        return;
      }
      listEl.innerHTML = arrivals.slice(0, 12).map(a => `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid var(--border-subtle);">
          <div>
            <span class="route-badge" style="margin-right:6px;">${a.routeNo || a.route || 'BMTC'}</span>
            <span style="color:var(--text-primary); font-weight:600;">${a.destination || ''}</span>
          </div>
          <div class="tabular-nums" style="font-weight:700; color:var(--cat-standard);">${a.etaMin != null ? this.tr('minShort', { m: a.etaMin }) : (a.eta || this.tr('liveBadge'))}</div>
        </div>
      `).join('');
    } catch {
      const listEl = document.getElementById('stop-arrivals-list');
      if (listEl) listEl.innerText = this.tr('unableLoadArrivals');
    }
  }

  async fetchAndRenderBuses(manualRefresh = false) {
    if (this._isFetchingBuses) return;
    this._isFetchingBuses = true;
    const refBtn = document.getElementById('btn-manual-refresh');
    if (manualRefresh && refBtn) refBtn.style.opacity = '0.5';
    try {
      const isInitialLoad = !this.map?.interpolator?.busTracks?.size;
      const bbox = (manualRefresh || isInitialLoad) ? null : (this.map ? this.map.getBBoxString() : null);
      const zoom = this.map?.map ? this.map.map.getZoom() : null;
      const selectedRoute = this.selectedRoute?.routeParentId || this.selectedBus?.routeParentId || null;
      const data = await api.fetchBuses(bbox, null, zoom, selectedRoute);

      if (data && Array.isArray(data.buses)) {
        const wasUnreachable = this.pollFailureCount >= 2 || this.errorState === 'backend_unreachable';
        this.errorState = null;
        this.pollFailureCount = 0;
        if (this.map?.interpolator) this.map.interpolator.isServerUnreachable = false;
        const banner = document.getElementById('server-unreachable-banner');
        if (banner) banner.style.display = 'none';
        if (wasUnreachable) this.updateStatusDisplay();
        this.currentBuses = data.buses;
        this.lastBackendCounts = data.counts || null;
        this.lastUpdateTime = Date.now();
        this.radarStatus = data.status || (data.isCached ? 'cached' : (data.upstreamOffline ? 'upstream_offline' : 'live'));
        this.warmupInfo = data.warmup || null;
        this.cachedAgeSec = data.cachedAgeSec || 0;

        const isCached = this.radarStatus === 'cached' || this.radarStatus === 'upstream_offline';
        let outBanner = document.getElementById('upstream-outage-banner');
        if (isCached && data.buses.length > 0) {
          if (!outBanner) {
            outBanner = document.createElement('div');
            outBanner.id = 'upstream-outage-banner';
            outBanner.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:59;background:#B45309;color:#FFFFFF;padding:8px 16px;border-radius:999px;font-size:12px;font-weight:700;box-shadow:0 4px 14px rgba(0,0,0,0.22);pointer-events:none;';
            document.body.appendChild(outBanner);
          }
          const sinceTs = data.outageSinceTs || (Date.now() - (this.cachedAgeSec || 0) * 1000);
          const istDate = new Date(sinceTs + 5.5 * 3600 * 1000);
          const hhmm = `${String(istDate.getUTCHours()).padStart(2, '0')}:${String(istDate.getUTCMinutes()).padStart(2, '0')}`;
          const agoMin = Math.max(1, Math.round((Date.now() - sinceTs) / 60000));
          outBanner.textContent = this.tr('upstreamOutageMsg', { m: agoMin });
          outBanner.style.display = 'block';
        } else if (outBanner) {
          outBanner.style.display = 'none';
        }
        if (this.map?.interpolator && data.counts?.liveThresholdSec) {
          this.map.interpolator.liveThresholdSec = data.counts.liveThresholdSec;
        }
        this.map.updateBuses(data.buses, this.activeFilter, data.dropped || [], data.serverTs || data.ts, isCached, Boolean(data.isPartial));
        this.syncUnifiedCounts(false);
        this.prefetchInViewRoutes();
        const searchInp = document.getElementById('drawer-search-input');
        const userSearching = searchInp && (document.activeElement === searchInp || searchInp.value.trim().length > 0);
        if (this.drawerOpen && this.currentTab === 'routes' && !this.selectedRoute && !userSearching) {
          this.renderDrawerContent();
        } else if (this.drawerOpen && this.currentTab === 'bus' && this.selectedBus) {
          const updatedMeta = this.map?.activeBusMetadata?.get(this.selectedBus.id);
          if (updatedMeta) {
            const prevDir = this._lastShownBusDir || this.selectedBus.direction;
            this.selectedBus = updatedMeta;
            if (updatedMeta.direction !== prevDir) {
              this._lastShownBusDir = updatedMeta.direction;
              this.showToast(this.tr('tripReversed'));
              if (this._selectedBusRouteData && this._selectedBusRouteData.routeId === updatedMeta.routeParentId) {
                const rd = this._selectedBusRouteData;
                const isDown = updatedMeta.direction === 'DOWN';
                const stops = isDown && rd.downStops?.length ? rd.downStops : rd.upStops;
                const pts = isDown && rd.downPoints?.length ? rd.downPoints : rd.points;
                const catColor = updatedMeta.typeClass === 'express' ? '#C94605' : (updatedMeta.typeClass === 'ac' ? '#157A4B' : (updatedMeta.typeClass === 'feeder' ? '#7A4FD6' : '#2F5FD0'));
                this.map.showRoutePath(rd.routeNo, pts, stops, catColor);
              }
            }
            const body = document.getElementById('drawer-body');
            if (body) this.renderBusCard(body, true);
          }
        }
      }

      this._isFetchingBuses = false;
      if (refBtn) refBtn.style.opacity = '';
      if (!api.activeEventSource) {
        this.scheduleNextPoll(3000);
      }
    } catch (err) {
      this._isFetchingBuses = false;
      if (refBtn) refBtn.style.opacity = '';
      if (err?.name === 'AbortError') return;
      this.errorState = err.type || 'backend_unreachable';
      this.pollFailureCount = (this.pollFailureCount || 0) + 1;
      if (this.pollFailureCount >= 2) {
        if (this.map?.interpolator) this.map.interpolator.isServerUnreachable = true;
        api.lastETag = null; // Force full state rebuild when server recovers
        let banner = document.getElementById('server-unreachable-banner');
        if (!banner) {
          banner = document.createElement('div');
          banner.id = 'server-unreachable-banner';
          banner.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:60;background:#991B1B;color:#FFFFFF;padding:8px 16px;border-radius:999px;font-size:12px;font-weight:700;box-shadow:0 4px 14px rgba(0,0,0,0.25);pointer-events:none;';
          document.body.appendChild(banner);
        }
        banner.textContent = this.tr('serverUnreachableMsg');
        banner.style.display = 'block';
      }
      const backoffMs = Math.min(15000, Math.round(3000 * Math.pow(1.5, Math.min(4, this.pollFailureCount))));
      console.warn(`[App] Poll failed (${this.errorState}, #${this.pollFailureCount}), retrying in ${backoffMs}ms`, err?.message || err);
      this.updateStatusDisplay();
      this.scheduleNextPoll(backoffMs);
    }
  }

  async prefetchInViewRoutes() {
    if (!this.map?.map || !this.map?.activeBusMetadata || !this.map?.interpolator) return;
    if (!this._routePrefetchInFlight) this._routePrefetchInFlight = new Set();
    const b = this.map.map.getBounds();
    const needed = [];
    for (const m of this.map.activeBusMetadata.values()) {
      if (!m.routeParentId) continue;
      if (this.map.interpolator.routeGeoms.has(m.routeParentId) || this._routePrefetchInFlight.has(m.routeParentId)) continue;
      if (m.lng >= b.getWest() && m.lng <= b.getEast() && m.lat >= b.getSouth() && m.lat <= b.getNorth()) {
        needed.push(m.routeParentId);
        this._routePrefetchInFlight.add(m.routeParentId);
        if (needed.length >= 120) break;
      }
    }
    if (needed.length === 0) return;
    try {
      for (let i = 0; i < needed.length; i += 40) {
        const batch = needed.slice(i, i + 40);
        try {
          const data = await api.fetchRouteGeoms(batch);
          for (const [idStr, g] of Object.entries(data?.geoms || {})) {
            const rid = Number(idStr);
            if (Array.isArray(g?.up) && g.up.length >= 2) {
              this.map.interpolator.setRouteGeom(rid, g.up, g.down || []);
            }
          }
        } catch { }
      }
    } finally {
      for (const rid of needed) this._routePrefetchInFlight.delete(rid);
    }
  }

  scheduleNextPoll(delayMs) {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => this.fetchAndRenderBuses(), delayMs);
  }

  startPolling() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.startStreamOrPoll();
  }

  startStreamOrPoll() {
    const selectedRoute = this.selectedRoute?.routeParentId || this.selectedBus?.routeParentId || null;
    let sseErrors = 0;
    this._lastSseAt = Date.now();
    const handlePayload = (data) => {
      this._lastSseAt = Date.now();
      if (!data || !Array.isArray(data.buses)) return;
      this.errorState = null;
      this.pollFailureCount = 0;
      if (this.map?.interpolator) this.map.interpolator.isServerUnreachable = false;
      if (!data.isPartial) this.currentBuses = data.buses;
      this.lastBackendCounts = data.counts || this.lastBackendCounts;
      this.lastUpdateTime = Date.now();
      this.radarStatus = data.status || 'live';
      this.warmupInfo = data.warmup || this.warmupInfo;
      const isCached = this.radarStatus === 'cached' || this.radarStatus === 'upstream_offline';
      this.map?.updateBuses(data.buses, this.activeFilter, data.dropped || [], data.serverTs || data.ts, isCached, Boolean(data.isPartial));
      this.syncUnifiedCounts(false);
      this.prefetchInViewRoutes();
      if (this.drawerOpen && this.currentTab === 'bus' && this.selectedBus) {
        const updatedMeta = this.map?.activeBusMetadata?.get(this.selectedBus.id);
        if (updatedMeta) {
          this.selectedBus = updatedMeta;
          const body = document.getElementById('drawer-body');
          if (body) this.renderBusCard(body, true);
        }
      }
    };
    const es = api.connectStream(null, selectedRoute, {
      onSnapshot: handlePayload,
      onDelta: handlePayload,
      onError: () => {
        sseErrors++;
        if (sseErrors >= 2) {
          api.closeStream();
          this.fetchAndRenderBuses();
        }
      }
    });
    if (!es) {
      this.fetchAndRenderBuses();
    } else {
      if (!this._autoRefreshTimer) {
        this._autoRefreshTimer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          this.reportViewportToBackend(true);
          this.fetchAndRenderBuses(true);
        }, 5000);
      }
      if (!this._sseWatchdog) {
        this._sseWatchdog = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          if (this._lastSseAt && Date.now() - this._lastSseAt > 15000) {
            this._lastSseAt = Date.now();
            this.startStreamOrPoll();
          }
        }, 8000);
      }
    }
  }

  stopPolling() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this._autoRefreshTimer) {
      clearInterval(this._autoRefreshTimer);
      this._autoRefreshTimer = null;
    }
    api.closeStream();
    api.abortBusesRequest();
    this._isFetchingBuses = false;
  }

  showToast(msg) {
    let el = document.getElementById('bussin-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'bussin-toast';
      el.style.cssText = 'position:fixed;bottom:84px;left:50%;transform:translateX(-50%);z-index:50;background:var(--surface-elevated);color:var(--text-primary);border:1px solid var(--border-subtle);padding:6px 14px;border-radius:999px;font-size:12px;font-weight:600;box-shadow:var(--shadow-pill);pointer-events:none;transition:opacity 0.2s;';
      document.body.appendChild(el);
    }
    el.innerText = msg;
    el.style.opacity = '1';
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { el.style.opacity = '0'; }, 3000);
  }

  syncUnifiedCounts(flyIfEmpty = false) {
    if (!this.map?.interpolator) return;
    const bounds = this.map.map ? this.map.map.getBounds() : null;
    const { counts: trackCounts, subCounts: trackSubCounts, filteredLiveTotal: trackFiltered, inViewLiveCount, filteredBounds } = computeFleetCounts(
      this.map.interpolator.busTracks.values(),
      this.activeFilter,
      bounds,
      performance.now(),
      this.activeSubFilter || 'all'
    );
    const counts = this.lastBackendCounts || trackCounts;
    const subCounts = this.lastBackendCounts?.subCounts || trackSubCounts;
    const filteredLiveTotal = this.activeFilter === 'all'
      ? (counts.all ?? trackFiltered)
      : (this.activeFilter === 'express' && (this.activeSubFilter || 'all') !== 'all'
        ? (subCounts?.[this.activeSubFilter] ?? trackFiltered)
        : (counts[this.activeFilter] ?? trackFiltered));

    this.lastUnifiedCounts = { counts, subCounts, filteredLiveTotal, inViewLiveCount };
    this.totalBusCount = counts.all;
    this.inViewCount = Math.min(filteredLiveTotal, inViewLiveCount);
    this.lastCounts = counts;

    const drawnTotal = counts.all ?? (counts.standard + counts.ac + counts.express + counts.feeder);
    const liveN = counts.live ?? drawnTotal;
    if (this.map?.interpolator && counts.liveMaxAgeSec) {
      this.map.interpolator.liveMaxAgeSec = counts.liveMaxAgeSec;
      this.map.interpolator.delayedMaxAgeSec = counts.delayedMaxAgeSec || 1800;
      this.map.interpolator.parkedAfterSec = counts.parkedAfterSec || 1800;
    }
    this.totalBusCount = liveN;
    const suffix = this.radarStatus === 'warming' ? '+' : '';
    document.getElementById('count-all').innerText = `${liveN}${suffix}`;
    document.getElementById('count-standard').innerText = `${counts.standard}${suffix}`;
    document.getElementById('count-ac').innerText = `${counts.ac}${suffix}`;
    document.getElementById('count-express').innerText = `${counts.express}${suffix}`;
    document.getElementById('count-feeder').innerText = `${counts.feeder}${suffix}`;
    const olderCountEl = document.getElementById('count-older');
    if (olderCountEl) olderCountEl.innerText = String((counts.delayed ?? 0) + (counts.parked ?? 0));

    if (typeof window !== 'undefined') {
      const ds = this.map?.declutterStats || {};
      window.__busDebug = {
        received: this.currentBuses?.length || 0,
        tracksSize: this.map.interpolator.busTracks.size,
        afterDedupe: trackCounts.all,
        afterAge: counts.all,
        afterFilter: filteredLiveTotal,
        inView: this.inViewCount,
        domAll: counts.all,
        domStatus: filteredLiveTotal,
        inViewDom: this.inViewCount,
        drawn: ds.drawn || 0,
        clustered: ds.clustered || 0
      };
    }

    const subRow = document.getElementById('express-sub-row');
    if (subRow) {
      subRow.style.display = this.activeFilter === 'express' ? 'flex' : 'none';
      if (subCounts) {
        const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = val; };
        setTxt('subcount-all', subCounts.all);
        setTxt('subcount-exp', subCounts.exp);
        setTxt('subcount-ring', subCounts.ring);
        setTxt('subcount-g', subCounts.g);
        setTxt('subcount-kbs', subCounts.kbs);
      }
    }

    const busCountEl = document.getElementById('bus-count');
    const inViewWrap = document.getElementById('in-view-wrap');
    const inViewEl = document.getElementById('in-view-count');
    if (busCountEl) {
      busCountEl.innerText = (this.activeFilter === 'all' ? liveN : filteredLiveTotal).toLocaleString();
    }
    if (inViewWrap && inViewEl && bounds) {
      inViewEl.innerText = inViewLiveCount.toLocaleString();
      inViewWrap.style.display = 'inline';
    }

    this.lastFilteredBounds = filteredBounds;
    this.updateFilterNotice();
    this.updateStatusDisplay();
  }

  exportViewportCsv() {
    if (!this.map?.map || !this.map?.interpolator) return;
    const b = this.map.map.getBounds();
    const rows = ['route,vehicle_id,plate,fix_age_sec,state,category,sub_family,hidden_reason'];
    for (const tr of this.map.interpolator.busTracks.values()) {
      if (tr.lng < b.getWest() || tr.lng > b.getEast() || tr.lat < b.getSouth() || tr.lat > b.getNorth()) continue;
      const age = Math.round(tr.ageSec || 0);
      const liveMax = this.lastBackendCounts?.liveMaxAgeSec || 120;
      const state = tr.isParkedAge ? 'parked' : (tr.isStopped ? 'stopped' : (tr.lowConfidence ? 'lowConfidence' : (tr.isDetour ? 'detour' : (age > liveMax ? 'delayed' : 'live'))));
      let hiddenReason = 'visible';
      if (tr.isParkedAge || age > 1800) hiddenReason = 'stale_over_30m';
      else if (this.activeFilter !== 'all' && tr.typeClass !== this.activeFilter) hiddenReason = `filtered_${this.activeFilter}`;
      rows.push([
        JSON.stringify(tr.route || ''),
        tr.id,
        JSON.stringify(tr.plate || ''),
        age,
        state,
        tr.typeClass || 'standard',
        tr.subFamily || 'std',
        hiddenReason
      ].join(','));
    }
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `bussin_viewport_${Date.now()}.csv`;
    a.click();
  }

  updateFilterNotice() {
    const notice = document.getElementById('filter-notice');
    const txt = document.getElementById('filter-notice-text');
    if (!notice || !txt) return;
    if (this.activeFilter === 'all' || !this.totalBusCount) {
      notice.style.display = 'none';
      return;
    }
    const labels = {
      standard: this.tr('filterStandardLong'),
      ac: this.tr('filterAcLong'),
      express: this.tr('filterExpressLong'),
      feeder: this.tr('filterFeederLong'),
    };
    const shown = this.activeFilter === 'all'
      ? (this.lastCounts?.live ?? this.totalBusCount)
      : (this.lastCounts?.[this.activeFilter] ?? this.lastUnifiedCounts?.filteredLiveTotal ?? 0);
    const inView = this.lastUnifiedCounts?.inViewLiveCount ?? 0;
    const label = labels[this.activeFilter] || this.activeFilter;
    const zoomBtn = document.getElementById('btn-filter-zoom-out');
    if (inView === 0 && shown > 0) {
      txt.innerText = this.tr('filterNoticeZero', { label, total: shown.toLocaleString() });
      if (zoomBtn) zoomBtn.style.display = 'inline-block';
    } else {
      txt.innerText = this.tr('filterNoticeCount', { inView: inView.toLocaleString(), label, total: shown.toLocaleString() });
      if (zoomBtn) zoomBtn.style.display = 'none';
    }
    notice.style.display = 'inline-flex';
  }

  updateStatusDisplay() {
    const diffSec = Math.floor((Date.now() - this.lastUpdateTime) / 1000);
    const timerEl = document.getElementById('update-timer');
    const ageEl = document.getElementById('bus-card-updated-age');
    if (ageEl && this.selectedBus) {
      const trk = this.map?.interpolator?.busTracks?.get(this.selectedBus.id);
      const srvNow = Date.now() + (this.map?.interpolator?.serverTimeOffsetMs || 0);
      const fixTsMs = Math.max(this.selectedBus.fixTs || 0, trk ? (trk.fixTs || 0) : 0);
      const fixSec = fixTsMs ? Math.max(0, Math.round((srvNow - fixTsMs) / 1000)) : Math.max(0, Math.round(this.selectedBus.ageSec || 0));
      const nextAgeStr = formatPositionUpdatedText(fixSec, this.lang);
      if (ageEl.firstChild && ageEl.firstChild.nodeType === 3 && ageEl.childNodes.length === 1) {
        if (ageEl.firstChild.nodeValue !== nextAgeStr) ageEl.firstChild.nodeValue = nextAgeStr;
      } else if (ageEl.textContent !== nextAgeStr) {
        ageEl.textContent = nextAgeStr;
      }
      // Keep LIVE SPEED box honest if age crosses 60s or increments minutes while drawer stays open
      const speedEl = document.getElementById('bus-card-live-speed');
      if (speedEl && fixSec >= 60) {
        const lastKnown = Number.isFinite(trk?.realSpeedMs) ? Math.round(trk.realSpeedMs * 3.6) : (Number.isFinite(this.selectedBus.speed) ? Math.round(this.selectedBus.speed) : null);
        const cardDisp = computeCardSpeedDisplay({ fixAgeSec: fixSec, realSpeedKmH: lastKnown, lang: this.lang });
        if (speedEl.style.color !== cardDisp.color) speedEl.style.color = cardDisp.color;
        if (speedEl.dataset.speedKey !== cardDisp.speedKey) {
          speedEl.dataset.speedKey = cardDisp.speedKey;
          const mainEl = document.getElementById('bus-card-speed-main');
          const subEl = document.getElementById('bus-card-speed-sub');
          if (mainEl) {
            if (mainEl.textContent !== cardDisp.mainText) mainEl.textContent = cardDisp.mainText;
            if (mainEl.style.fontSize !== cardDisp.mainFontSize) mainEl.style.fontSize = cardDisp.mainFontSize;
          }
          if (subEl && subEl.textContent !== cardDisp.subText) subEl.textContent = cardDisp.subText;
        }
      }
    }
    const labelEl = document.getElementById('status-label');
    const dotEl = document.getElementById('status-dot');
    if (!timerEl || !dotEl || !labelEl) return;

    if (this.errorState === 'backend_unreachable') {
      labelEl.innerText = this.tr('busesStale');
      timerEl.innerText = this.tr('backendUnreachable');
      dotEl.className = 'status-dot offline';
    } else if (this.radarStatus === 'upstream_offline' || this.radarStatus === 'cached') {
      labelEl.innerText = this.tr('busesStale');
      timerEl.innerText = this.tr('lastUpdateMin', { m: Math.max(1, Math.round((this.cachedAgeSec || 0) / 60)) });
      dotEl.className = 'status-dot cached';
    } else if (this.errorState === 'bad_data') {
      labelEl.innerText = this.tr('buses');
      timerEl.innerText = this.tr('badData');
      dotEl.className = 'status-dot offline';
    } else if (this.errorState === 'server_error') {
      labelEl.innerText = this.tr('buses');
      timerEl.innerText = this.tr('reconnecting');
      dotEl.className = 'status-dot offline';
    } else if (this.radarStatus === 'cached') {
      labelEl.innerText = this.tr('cachedDataFrom', { age: formatAge(this.cachedAgeSec, this.lang) });
      timerEl.innerText = this.tr('upstreamOffline');
      dotEl.className = 'status-dot stale';
    } else if (this.radarStatus === 'upstream_offline') {
      labelEl.innerText = this.tr('busesCached');
      timerEl.innerText = this.tr('reconnecting');
      dotEl.className = 'status-dot stale';
    } else if (this.radarStatus === 'warming') {
      const w = this.warmupInfo;
      labelEl.innerText = w && w.total ? this.tr('warmingUpRoutes', { scanned: w.scanned, total: w.total }) : this.tr('warmingUp');
      timerEl.innerText = this.tr('discoveringRoutes');
      dotEl.className = 'status-dot stale';
    } else {
      const labels = {
        standard: this.tr('standard'),
        ac: this.tr('ac'),
        express: this.tr('express'),
        feeder: this.tr('feeder'),
      };
      const delayedN = (this.lastBackendCounts?.delayed ?? 0).toLocaleString();
      const parkedN = (this.lastBackendCounts?.parked ?? 0).toLocaleString();
      const prefix = this.activeFilter === 'all' ? this.tr('liveLabel') : this.tr('filterLiveLabel', { filter: labels[this.activeFilter] || this.activeFilter });
      labelEl.innerHTML = `${prefix} <span style="font-size:11px; opacity:0.72; font-weight:500;">${this.tr('delayedParkedSummary', { delayed: delayedN, parked: parkedN })}</span>`;
      timerEl.innerText = this.tr('updatedAgo', { age: formatAge(diffSec, this.lang) });
      dotEl.className = 'status-dot';
    }

    if (this.debugMode && this.map?.interpolator) {
      const m = this.map.interpolator.getDebugMetrics(api.lastPollBytes);
      const ds = this.map.getDeclutterStats ? this.map.getDeclutterStats() : null;
      document.getElementById('dbg-fps').innerText = m.fps;
      document.getElementById('dbg-p95').innerText = `${m.p95FrameMs}ms`;
      document.getElementById('dbg-max').innerText = `${m.maxFrameMs}ms`;
      document.getElementById('dbg-longtask').innerText = m.longTasksCount;
      document.getElementById('dbg-longmax').innerText = `${m.maxLongTaskMs}ms`;
      document.getElementById('dbg-rendered').innerText = m.renderedBusCount;
      const dbgDeclutter = document.getElementById('dbg-declutter');
      if (dbgDeclutter && ds) {
        const h = ds.hidden || {};
        const hidTotal = (h.stale || 0) + (h.filtered || 0) + (h.unverified || 0);
        dbgDeclutter.innerText = `${ds.inView}/${ds.drawn}/${ds.clustered}/${hidTotal}(s:${h.stale || 0},f:${h.filtered || 0},u:${h.unverified || 0})`;
      }
      document.getElementById('dbg-interp').innerText = `${m.interpMs}ms`;
      document.getElementById('dbg-setdata').innerText = `${m.sourceUpdateMs}ms`;
      document.getElementById('dbg-pollbytes').innerText = `${(m.pollBytes / 1024).toFixed(1)}KB`;
      document.getElementById('dbg-fixp50').innerText = `${m.p50FixSec}s`;
      document.getElementById('dbg-fixp95').innerText = `${m.p95FixSec}s`;
    }
  }

  startStatusClock() {
    this.clockIntervalId = setInterval(() => this.updateStatusDisplay(), 1000);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const app = new BussinApp();
  window.app = app;
  app.init();
});
