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

const RECENT_SEARCHES_KEY = 'bussin_recent_searches';
const FILTER_KEY = 'bussin_filter';

function headingToCompass(deg) {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const idx = Math.round(((deg % 360) + 360) % 360 / 22.5) % 16;
  return dirs[idx];
}

function formatAge(sec) {
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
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
    this.recentSearches = this.loadRecentSearches();
    this.debugMode = typeof window !== 'undefined' && window.location.search.includes('debug=1');
  }

  async init() {
    document.documentElement.setAttribute('data-theme', this.theme);
    try {
      document.fonts.load('16px "Bricolage Grotesque"');
      document.fonts.load('14px "Instrument Sans"');
      document.fonts.load('14px "Barlow Semi Condensed"');
    } catch {}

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
          } catch {}
        }
      } catch {}
    }

    this.startPolling();
    this.startStatusClock();
    if (this.debugMode) {
      fetch('/debug').then(r => r.json()).then(d => {
        const el = document.getElementById('dbg-chalo-banner');
        if (el && d && d.chaloConfigured === false) el.style.display = 'inline-block';
      }).catch(() => {});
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
    try { sessionStorage.setItem('bussin_filter_session', this.activeFilter); } catch {}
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
    } catch {}
  }

  t(en, kn) {
    return this.lang === 'kn' ? kn : en;
  }

  renderShell() {
    const appEl = document.getElementById('app');
    appEl.innerHTML = `
      <div id="map-container"></div>

      <!-- Left Icon Rail -->
      <nav class="left-rail" aria-label="Primary navigation">
        <div class="rail-logo" id="rail-logo" title="bussin — where's my bus?" aria-label="bussin home">${ICONS.busFront}</div>
        <div class="rail-divider"></div>
        <button class="rail-btn" id="rail-routes" title="Search & Routes" aria-label="Search and Routes">${ICONS.search}</button>
        <button class="rail-btn" id="rail-directions" title="Directions" aria-label="Directions">${ICONS.directions}</button>
        <button class="rail-btn" id="rail-locate" title="Locate me" aria-label="Locate me">${ICONS.crosshair}</button>
        <div class="rail-divider"></div>
        <button class="rail-btn" id="rail-theme" title="Toggle light/dark mode" aria-label="Toggle theme">
          <span id="theme-icon">${this.theme === 'dark' ? ICONS.sun : ICONS.moon}</span>
        </button>
        <button class="rail-btn" id="rail-lang" title="Toggle EN / ಕನ್ನಡ" aria-label="Toggle language">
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
            <span id="status-label">buses warming up</span>
            <span id="in-view-wrap" style="display:none;">(<span id="in-view-count">0</span> in view)</span>
            &middot; <span id="update-timer">connecting...</span>
          </span>
          <button class="status-refresh-btn" id="btn-manual-refresh" title="Refresh now" aria-label="Refresh">${ICONS.refresh}</button>
        </div>

        <div class="filter-row" role="tablist" aria-label="Bus service categories">
          <button class="filter-chip ${this.activeFilter === 'all' ? 'active' : ''}" data-filter="all" title="Show all live buses">
            <span class="chip-icon">${ICONS.chipAll}</span>
            <span>${this.t('All', 'ಎಲ್ಲಾ')}</span>
            <span class="filter-count tabular-nums" id="count-all">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'standard' ? 'active' : ''}" data-filter="standard" title="Non-AC / Ordinary buses">
            <span class="chip-icon">${ICONS.chipStandard}</span>
            <span>${this.t('Standard', 'ಸಾಮಾನ್ಯ')}</span>
            <span class="filter-count tabular-nums" id="count-standard">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'ac' ? 'active' : ''}" data-filter="ac" title="Vajra / Vayu Vajra (AC): upstream servicetypeid 73, V-, KIA-, -AC">
            <span class="chip-icon">${ICONS.chipAc}</span>
            <span>${this.t('AC', 'ಎಸಿ')}</span>
            <span class="filter-count tabular-nums" id="count-ac">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'express' ? 'active' : ''}" data-filter="express" title="Deluxe / Express &amp; Ring Road">
            <span class="chip-icon">${ICONS.chipExpress}</span>
            <span>${this.t('Deluxe/Exp', 'ಎಕ್ಸ್‌ಪ್ರೆಸ್')}</span>
            <span class="filter-count tabular-nums" id="count-express">0</span>
          </button>
          <button class="filter-chip ${this.activeFilter === 'feeder' ? 'active' : ''}" data-filter="feeder" title="Small / Metro Feeder (MF*)">
            <span class="chip-icon">${ICONS.chipFeeder}</span>
            <span>${this.t('Small/Feeder', 'ಫೀಡರ್')}</span>
            <span class="filter-count tabular-nums" id="count-feeder">0</span>
          </button>
          <button class="filter-chip parked-toggle-chip" id="btn-toggle-older" title="Show delayed (5-30 min) and parked (&gt;30 min) buses" aria-pressed="false">
            <span>Show older buses</span>
            <span class="filter-count tabular-nums" id="count-older">0</span>
          </button>
        </div>

        <div class="filter-row" id="express-sub-row" style="display:${this.activeFilter === 'express' ? 'flex' : 'none'}; margin-top:4px; gap:6px;" role="tablist" aria-label="Express sub-families">
          <button class="filter-chip sub-filter-chip active" data-subfilter="all" style="font-size:11px; padding:3px 9px;">All <span class="filter-count tabular-nums" id="subcount-all">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="exp" style="font-size:11px; padding:3px 9px;" title="Routes with EX* token">EXP <span class="filter-count tabular-nums" id="subcount-exp">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="ring" style="font-size:11px; padding:3px 9px;" title="Non-AC 500-series Ring Road">Ring Road <span class="filter-count tabular-nums" id="subcount-ring">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="g" style="font-size:11px; padding:3px 9px;" title="G-series radial routes">G-series <span class="filter-count tabular-nums" id="subcount-g">0</span></button>
          <button class="filter-chip sub-filter-chip" data-subfilter="kbs" style="font-size:11px; padding:3px 9px;" title="KBS-named routes">KBS <span class="filter-count tabular-nums" id="subcount-kbs">0</span></button>
        </div>

        <div class="filter-notice" id="filter-notice" style="display:none;">
          <span id="filter-notice-text"></span>
          <button class="route-banner-clear" id="btn-filter-zoom-out" style="display:none;">zoom out</button>
          <button class="route-banner-clear" id="btn-filter-show-all">show all</button>
        </div>

        <div class="route-banner" id="route-banner" style="display:none;">
          <span id="route-banner-text">Showing route <strong id="banner-route-no"></strong></span>
          <button class="route-banner-clear" id="btn-banner-clear">${ICONS.close} Show all buses</button>
        </div>
      </div>

      <!-- Collapsible Left Drawer (Mobile Bottom Sheet) -->
      <aside class="drawer-panel" id="drawer-panel" aria-hidden="true">
        <div class="drawer-header">
          <div class="drawer-tabs">
            <button class="drawer-tab-btn ${this.currentTab === 'routes' ? 'active' : ''}" data-tab="routes">${ICONS.route} ${this.t('Routes', 'ಮಾರ್ಗಗಳು')}</button>
            <button class="drawer-tab-btn ${this.currentTab === 'directions' ? 'active' : ''}" data-tab="directions">${ICONS.directions} ${this.t('Directions', 'ದಿಕ್ಕುಗಳು')}</button>
          </div>
          <button class="drawer-close-btn" id="btn-close-drawer" title="Close">${ICONS.close}</button>
        </div>
        <div class="drawer-body" id="drawer-body"></div>
      </aside>

      <!-- Bottom-Right Zoom Controls -->
      <div class="zoom-controls">
        <button class="zoom-btn" id="btn-zoom-in" title="Zoom in" aria-label="Zoom in">${ICONS.plus}</button>
        <button class="zoom-btn" id="btn-zoom-out" title="Zoom out" aria-label="Zoom out">${ICONS.minus}</button>
      </div>

      <!-- Bottom-Left Subtle Disclaimer -->
      <div class="disclaimer-card">
        independent community project, not affiliated with BMTC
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
        if (btn) btn.innerText = 'Follow bus';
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

  reportViewportToBackend() {
    if (!this.map?.map) return;
    clearTimeout(this._viewportDebounce);
    this._viewportDebounce = setTimeout(() => {
      if (!this.map?.map) return;
      const b = this.map.map.getBounds();
      if (!b) return;
      const bbox = `${b.getWest().toFixed(4)},${b.getSouth().toFixed(4)},${b.getEast().toFixed(4)},${b.getNorth().toFixed(4)}`;
      fetch(`/api/viewport?bbox=${encodeURIComponent(bbox)}`, { method: 'POST' }).catch(() => {});
    }, 250);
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
      if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (this.map?.map) {
              this.map.map.flyTo({ center: [pos.coords.longitude, pos.coords.latitude], zoom: 15, duration: 800 });
            }
          },
          () => this.map.recenter()
        );
      } else {
        this.map.recenter();
      }
    });

    document.getElementById('rail-theme').addEventListener('click', () => this.toggleTheme());

    document.getElementById('rail-lang').addEventListener('click', () => {
      this.lang = this.lang === 'en' ? 'kn' : 'en';
      try { localStorage.setItem('bussin_lang', this.lang); } catch {}
      document.getElementById('rail-lang').innerText = this.lang === 'kn' ? 'ಕ' : 'EN';
      // Update chip labels
      const labels = {
        all: this.t('All', 'ಎಲ್ಲಾ'),
        standard: this.t('Standard', 'ಸಾಮಾನ್ಯ'),
        ac: this.t('AC', 'ಎಸಿ'),
        express: this.t('Express', 'ಎಕ್ಸ್‌ಪ್ರೆಸ್'),
        feeder: this.t('Feeder', 'ಫೀಡರ್')
      };
      document.querySelectorAll('.filter-chip').forEach(chip => {
        const f = chip.dataset.filter;
        const spans = chip.querySelectorAll('span');
        if (spans[1] && labels[f]) spans[1].innerText = labels[f];
      });
      if (this.map) this.map.setLanguage(this.lang);
      if (this.drawerOpen) this.renderDrawerContent();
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

    const olderBtn = document.getElementById('btn-toggle-older');
    if (olderBtn) {
      olderBtn.addEventListener('click', () => {
        this.showOlderBuses = !this.showOlderBuses;
        olderBtn.classList.toggle('active', this.showOlderBuses);
        olderBtn.setAttribute('aria-pressed', String(this.showOlderBuses));
        if (this.map?.interpolator) {
          this.map.interpolator.showOlderBuses = this.showOlderBuses;
          this.map.cachedDeclutteredGeoJson = null;
        }
        this.syncUnifiedCounts();
      });
    }

    document.querySelectorAll('.filter-chip:not(.sub-filter-chip):not(.parked-toggle-chip)').forEach(chip => {
      chip.addEventListener('click', (e) => {
        document.querySelectorAll('.filter-chip:not(.sub-filter-chip):not(.parked-toggle-chip)').forEach(c => c.classList.remove('active'));
        e.currentTarget.classList.add('active');
        this.saveFilter(e.currentTarget.dataset.filter);
        if (this.activeFilter !== 'express') {
          this.activeSubFilter = 'all';
          this.map?.interpolator?.setSubFilter('all');
        }
        this.map.updateBuses(this.currentBuses, this.activeFilter, [], null, this.radarStatus === 'cached');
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

  toggleTheme() {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', this.theme);
    try { localStorage.setItem('bussin_theme', this.theme); } catch {}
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
    } else {
      this.renderRoutesView(body);
    }
  }

  renderRoutesView(container) {
    let html = `
      <div class="search-box">
        <div class="search-input-wrap">
          ${ICONS.search}
          <input type="text" id="drawer-search-input" class="search-input" placeholder="${this.t('Search route, stop or bus...', 'ಮಾರ್ಗ, ನಿಲ್ದಾಣ ಅಥವಾ ಬಸ್ ಹುಡುಕಿ...')}" autocomplete="off" />
        </div>
        <div class="autocomplete-list" id="drawer-autocomplete"></div>
      </div>
    `;

    if (this.selectedRoute) {
      const r = this.selectedRoute;
      const upStops = r.upStops || [];
      const downStops = r.downStops || [];
      const upDest = upStops[upStops.length - 1]?.name || r.destination || 'Terminus';
      const downDest = downStops[downStops.length - 1]?.name || r.origin || 'Origin';
      const upCount = (r.liveBuses || []).filter(b => (b.direction || 'UP') === 'UP').length;
      const downCount = (r.liveBuses || []).filter(b => b.direction === 'DOWN').length;
      const stops = this.routeDirection === 'DOWN' && downStops.length ? downStops : upStops;
      const activeDest = this.routeDirection === 'DOWN' ? downDest : upDest;
      const activeDirCount = this.routeDirection === 'DOWN' ? downCount : upCount;
      html += `
        <div style="margin-bottom:12px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="route-badge">${r.routeNo}</span>
            <span style="font-size:13px; font-weight:600; color:var(--text-primary);">Towards ${activeDest}</span>
          </div>
          <div style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap;">
            <button class="filter-chip ${this.routeDirection === 'UP' ? 'active' : ''}" id="btn-dir-up" style="font-size:11px; padding:4px 10px;">
              Towards ${upDest} <span class="filter-count tabular-nums">${upCount}</span>
            </button>
            ${downStops.length > 0 ? `
              <button class="filter-chip ${this.routeDirection === 'DOWN' ? 'active' : ''}" id="btn-dir-down" style="font-size:11px; padding:4px 10px;">
                Towards ${downDest} <span class="filter-count tabular-nums">${downCount}</span>
              </button>
            ` : ''}
          </div>
        </div>
        <div class="bus-stats-grid">
          <div class="bus-stat-box">
            <div class="bus-stat-label">Live towards ${activeDest}</div>
            <div class="bus-stat-val tabular-nums">${activeDirCount}</div>
          </div>
          <div class="bus-stat-box">
            <div class="bus-stat-label">Stops</div>
            <div class="bus-stat-val tabular-nums">${stops.length}</div>
          </div>
        </div>
        <div class="section-label">Stops · Towards ${activeDest}</div>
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

      // Validate recent searches against current live/known routes (drop stale entries)
      const validRecent = (this.recentSearches || []).filter(s => s && s.id && s.title && (s.type !== 'route' || counts.size === 0 || counts.has(Number(s.id)) || String(s.id).length > 0)).slice(0, 5);
      if (validRecent.length > 0 && counts.size > 0) {
        html += `<div class="section-label">Recent</div>`;
        html += validRecent.map(s => `
          <div class="card-item recent-item" data-type="${s.type}" data-id="${s.id}" style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <div style="font-weight:600;">${s.title}</div>
              <div style="font-size:12px; color:var(--text-muted);">${s.subtitle || ''}</div>
            </div>
          </div>
        `).join('');
      }

      html += `<div class="section-label" style="margin-top:12px;">Active Routes (${counts.size} live &middot; ${liveTotalInRoutes.toLocaleString()} buses)</div>`;
      html += popular.map(r => `
        <div class="card-item popular-route-item" data-route-id="${r.routeParentId}" style="display:flex; justify-content:space-between; align-items:center;">
          <span class="route-badge ${r.typeClass}">${r.routeNo}</span>
          <span class="tabular-nums" style="font-size:12px; color:var(--text-secondary);">${r.count} buses</span>
        </div>
      `).join('');
    }

    container.innerHTML = html;

    const searchInput = document.getElementById('drawer-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        clearTimeout(this.searchDebounceTimer);
        if (val.length >= 1) {
          this.searchDebounceTimer = setTimeout(() => this.performSearch(val), 200);
        } else {
          const dd = document.getElementById('drawer-autocomplete');
          if (dd) dd.style.display = 'none';
        }
      });
    }

    const setDir = (dir) => {
      this.routeDirection = dir;
      if (this.selectedRoute) {
        const stops = dir === 'DOWN' && this.selectedRoute.downStops?.length ? this.selectedRoute.downStops : this.selectedRoute.upStops;
        const pts = dir === 'DOWN' && this.selectedRoute.downPoints?.length ? this.selectedRoute.downPoints : this.selectedRoute.points;
        this.map.showRoutePath(this.selectedRoute.routeNo, pts, stops);
      }
      this.renderDrawerContent();
    };
    document.getElementById('btn-dir-up')?.addEventListener('click', () => setDir('UP'));
    document.getElementById('btn-dir-down')?.addEventListener('click', () => setDir('DOWN'));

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
      const fixTsMs = b.fixTs || (track ? track.fixTs : 0);
      const fixAgeSec = fixTsMs ? Math.max(0, Math.round((srvNow - fixTsMs) / 1000)) : Math.max(0, Math.round(b.ageSec || 0));
      const renderLagSec = track && Number.isFinite(track.renderLagSec) ? Math.max(0, Math.round(track.renderLagSec)) : fixAgeSec;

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
        fetch(`/api/road-distance?fromLat=${busPos.lat}&fromLng=${busPos.lng}&toLat=${ns.lat}&toLng=${ns.lng}`)
          .then(r => r.ok ? r.json() : null)
          .then(d => {
            if (d && Number.isFinite(d.distanceM)) {
              this._detourRoadDistCache = { key: detourKey, distM: d.distanceM };
            }
          })
          .catch(() => {})
          .finally(() => { this._detourRoadDistInFlight = false; });
      }

      const nearStop = stops.find(s => haversineM(busPos.lat, busPos.lng, s.lat, s.lng) <= 60);
      const stopStateLabel = nearStop ? `Stopped, 0 km/h · At ${nearStop.name}` : 'Stopped, 0 km/h';
      const isTripDone = stops.length > 1 && clientEta.nextStopIdx === stops.length - 1 && clientEta.remainingDistM < 60;
      const nextStopName = isTripDone
        ? 'At terminus (trip completed)'
        : (b.dirUnclear && !isDetour
            ? 'Next stop unclear'
            : (clientEta.nextStopName || b.nextStop || busData?.trip?.nextstop || (stops[0]?.name) || (isLoading ? 'Loading next stop...' : 'Next stop unavailable')));
      const rawEta = b.eta || busData?.trip?.eta || '';
      const baseEtaDisplay = isTripDone ? 'Completed' : (clientEta.etaRangeStr ? `${clientEta.etaRangeStr}` : formatEtaDisplayIst(rawEta, clientEta, isStopped));
      const departures = routeData?.departures || [];
      const schedNote = (!isTripDone && departures.length > 0 && departures[0]?.time) ? ` · sched ${departures[0].time}` : '';
      const etaDisplay = isDetour
        ? `${baseEtaDisplay}${schedNote} · Detour — ETA less certain`
        : `${baseEtaDisplay}${schedNote}`;
      return {
        b, origin, stops, otherDir, otherStops, otherDest, dirDest, dirBuses,
        speedKmh, isEstimatedSpeed, speedUnavailable, speedState, compass, fixAgeSec, renderLagSec, isDelayed, isStaleGps, isStopped, isWaiting,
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

      setText('bus-card-towards', (st.b.dirUnclear && !st.b.isDetour) ? 'Direction unclear' : `Towards ${st.dirDest}${st.b.isDetour ? ' · Detour' : ''}`);
      setText('bus-card-origin', `From ${st.origin}`);
      const noGeomFlag = track && track.hasRouteGeom === false ? ' · no route line' : '';
      setText('bus-card-stops-live', `${st.stops.length || '--'} stops · ${st.dirBuses} live towards ${st.dirDest}${noGeomFlag}`);
      setText('bus-card-next-stop', st.nextStopName);
      setText('bus-card-next-eta', st.etaDisplay);
      setText('bus-card-heading', `${Math.round(this.map?.interpolator?.busTracks?.get(st.b.id)?.heading ?? st.b.heading ?? 0)}° ${st.compass}`);
      setText('btn-bus-follow', this.isFollowingBus ? 'Stop following' : 'Follow bus');
      const updatedAgeText = st.isDelayed
        ? `updated ${Math.max(1, Math.round(st.fixAgeSec / 60))} min ago`
        : `position as of ${st.renderLagSec}s ago`;
      setText('bus-card-updated-age', updatedAgeText);

      const speedEl = document.getElementById('bus-card-live-speed');
      if (speedEl) {
        const nextColor = st.isStaleGps ? 'var(--text-muted)' : (st.speedKmh >= 10 ? 'var(--speed-healthy)' : 'var(--text-primary)');
        if (speedEl.style.color !== nextColor) speedEl.style.color = nextColor;
        const speedKey = st.speedUnavailable
          ? `unavail:${Math.max(1, Math.round(st.fixAgeSec / 60))}`
          : (st.isStopped ? `stopped:${st.stopStateLabel}` : `move:${st.speedKmh}:${st.isWaiting ? `wait:${st.fixAgeSec}` : st.speedState}`);
        if (speedEl.dataset.speedKey !== speedKey) {
          speedEl.dataset.speedKey = speedKey;
          if (st.speedUnavailable) {
            setText('bus-card-speed-main', 'Speed unavailable');
            setText('bus-card-speed-sub', st.fixAgeSec > 90 ? ` (last seen ${Math.max(1, Math.round(st.fixAgeSec / 60))} min ago)` : '');
            const mainEl = document.getElementById('bus-card-speed-main');
            if (mainEl && mainEl.style.fontSize !== '12px') mainEl.style.fontSize = '12px';
          } else if (st.isStopped) {
            setText('bus-card-speed-main', st.stopStateLabel);
            setText('bus-card-speed-sub', st.fixAgeSec > (this.lastBackendCounts?.liveMaxAgeSec || 120) ? ` · Last seen ${Math.max(1, Math.round(st.fixAgeSec / 60))} min ago` : '');
            const mainEl = document.getElementById('bus-card-speed-main');
            if (mainEl && mainEl.style.fontSize !== '12px') mainEl.style.fontSize = '12px';
          } else {
            const subTxt = st.fixAgeSec > (this.lastBackendCounts?.liveMaxAgeSec || 120)
              ? ` · Last seen ${Math.max(1, Math.round(st.fixAgeSec / 60))} min ago`
              : (st.isWaiting ? ` waiting (${st.fixAgeSec}s old)` : (st.isEstimatedSpeed ? ' est.' : ` ${st.speedState}`));
            setText('bus-card-speed-main', `${st.speedKmh} km/h`);
            setText('bus-card-speed-sub', subTxt);
            const mainEl = document.getElementById('bus-card-speed-main');
            if (mainEl && mainEl.style.fontSize !== '') mainEl.style.fontSize = '';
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
          const stopEtaText = isPassed ? '✓ Passed' : (s.eta ? formatEtaDisplayIst(s.eta, null, false) : (st.clientEta.stopEtas[idx]?.label || ''));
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
              const wantTxt = `${st.b.plate || st.b.id} approaching next`;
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
             <div class="meta-label-caps" style="margin-bottom:6px;">Also at this spot (${st.b.overlappingBuses.length})</div>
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
            <div class="meta-label-caps">Next bus stop</div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <div id="bus-card-next-stop" style="font-weight:700; font-size:14px; color:var(--text-primary);"></div>
              <div id="bus-card-next-eta" class="tabular-nums" style="font-weight:700; font-size:13px; color:var(--cat-standard); white-space:nowrap;"></div>
            </div>
          </div>

          <div class="bus-stats-grid">
            <div class="bus-stat-box">
              <div class="meta-label-caps">Live speed</div>
              <div id="bus-card-live-speed" class="bus-stat-val tabular-nums"><span id="bus-card-speed-main"></span><span id="bus-card-speed-sub" style="font-size:11px; font-weight:500; color:var(--text-muted);"></span></div>
              <div style="font-size:10px; color:var(--text-muted); margin-top:2px;" id="bus-card-updated-age"></div>
            </div>
            <div class="bus-stat-box">
              <div class="meta-label-caps">Heading</div>
              <div id="bus-card-heading" class="bus-stat-val tabular-nums"></div>
            </div>
          </div>

          <div class="bus-stats-grid">
            <div class="bus-stat-box">
              <div class="meta-label-caps">Bus type</div>
              <div style="display:flex; align-items:center; gap:6px; font-size:12px; font-weight:600; color:var(--text-primary);">
                ${typeIcon} <span>${typeLabel}</span>
              </div>
            </div>
            <div class="bus-stat-box">
              <div class="meta-label-caps">Vehicle ID</div>
              <div style="font-size:13px; font-weight:700; color:var(--text-primary);" class="tabular-nums">${st.b.plate || st.b.id}</div>
            </div>
          </div>

          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:16px;">
            <button class="btn-primary" id="btn-bus-follow">${this.isFollowingBus ? 'Stop following' : 'Follow bus'}</button>
            <button class="btn-secondary" id="btn-bus-show-all">Show all buses</button>
          </div>

          ${st.departures.length > 0 ? `
            <div class="meta-label-caps">Today's departures ${routeData?.departuresSource && routeData.departuresSource !== 'upstream' ? `(${routeData.departuresSource})` : ''}</div>
            <div class="departures-scroll tabular-nums">
              ${st.departures.slice(0, 16).map(t => {
                let isNext = false;
                if (!nextMarked && t >= nowHm) { isNext = true; nextMarked = true; }
                return `<span class="dep-chip ${isNext ? 'next' : ''}">${t}${isNext ? ' · Next' : ''}</span>`;
              }).join('')}
            </div>
          ` : ''}

          ${st.stops.length > 0 ? `
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <div class="meta-label-caps" style="margin:0;">Full stop timeline (${st.stops.length})</div>
              ${st.otherStops.length > 0 && st.otherDest ? `<button class="route-banner-clear" id="btn-bus-other-dir" style="font-size:11px;">Towards ${st.otherDest}</button>` : ''}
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
        if (st.b.routeParentId) this.selectRouteById(st.b.routeParentId);
      });

      document.getElementById('btn-bus-follow')?.addEventListener('click', () => {
        this.isFollowingBus = !this.isFollowingBus;
        this.map.setFollowingBus(this.isFollowingBus);
        setText('btn-bus-follow', this.isFollowingBus ? 'Stop following' : 'Follow bus');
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
    } catch {}
  }

  renderDirectionsView(container) {
    const defaultTime = getCurrentIstHm();
    container.innerHTML = `
      <div class="section-label">Plan Journey</div>
      <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:12px;">
        <div class="search-input-wrap" style="position:relative;">
          <input type="text" id="dir-from-input" class="search-input" placeholder="From stop (e.g. HSR Layout)" autocomplete="off" />
          <input type="hidden" id="dir-from-id" />
          <div class="autocomplete-list" id="dir-from-ac" style="display:none; position:relative; margin-top:4px;"></div>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <button class="drawer-close-btn" id="btn-swap-stops" title="Swap stops">${ICONS.swap}</button>
          <div style="display:flex; align-items:center; gap:6px; font-size:12px; color:var(--text-secondary);">
            <label for="dir-time-input">Depart (IST):</label>
            <input type="time" id="dir-time-input" value="${defaultTime}" style="padding:3px 6px; border:1px solid var(--border-subtle); border-radius:6px; background:var(--surface-base); color:var(--text-primary); font-size:12px;" />
          </div>
        </div>
        <div class="search-input-wrap" style="position:relative;">
          <input type="text" id="dir-to-input" class="search-input" placeholder="To stop (e.g. Jain University)" autocomplete="off" />
          <input type="hidden" id="dir-to-id" />
          <div class="autocomplete-list" id="dir-to-ac" style="display:none; position:relative; margin-top:4px;"></div>
        </div>
        <button class="btn-primary" id="btn-find-directions">Find journey options</button>
      </div>
      <div id="directions-results"></div>
    `;

    const bindStopAc = (inputId, hiddenId, acId) => {
      const inp = document.getElementById(inputId);
      const hid = document.getElementById(hiddenId);
      const ac = document.getElementById(acId);
      let timer = null;
      inp.addEventListener('input', () => {
        hid.value = '';
        const val = inp.value.trim();
        clearTimeout(timer);
        if (!val) { ac.style.display = 'none'; return; }
        timer = setTimeout(async () => {
          const stops = await api.searchStops(val);
          if (!stops.length) {
            ac.innerHTML = `<div style="padding:8px 10px; font-size:12px; color:var(--text-muted);">No matching stops</div>`;
            ac.style.display = 'block';
            return;
          }
          ac.innerHTML = stops.slice(0, 8).map(s => `
            <div class="ac-item" data-id="${s.id}" data-name="${s.name}" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <span style="font-size:13px; font-weight:500;">${s.name}</span>
              <span style="font-size:11px; color:var(--text-muted); white-space:nowrap;">${s.hint || 'BMTC Stop'}</span>
            </div>
          `).join('');
          ac.style.display = 'block';
          ac.querySelectorAll('.ac-item').forEach(item => {
            item.addEventListener('click', () => {
              inp.value = item.dataset.name;
              hid.value = item.dataset.id;
              ac.style.display = 'none';
            });
          });
        }, 150);
      });
    };
    bindStopAc('dir-from-input', 'dir-from-id', 'dir-from-ac');
    bindStopAc('dir-to-input', 'dir-to-id', 'dir-to-ac');

    document.getElementById('btn-swap-stops').addEventListener('click', () => {
      const fIn = document.getElementById('dir-from-input');
      const tIn = document.getElementById('dir-to-input');
      const fId = document.getElementById('dir-from-id');
      const tId = document.getElementById('dir-to-id');
      [fIn.value, tIn.value] = [tIn.value, fIn.value];
      [fId.value, tId.value] = [tId.value, fId.value];
    });

    document.getElementById('btn-find-directions').addEventListener('click', async () => {
      const fVal = document.getElementById('dir-from-input').value.trim();
      const tVal = document.getElementById('dir-to-input').value.trim();
      const fId = document.getElementById('dir-from-id');
      const tId = document.getElementById('dir-to-id');
      const depTime = document.getElementById('dir-time-input')?.value || '';
      const results = document.getElementById('directions-results');
      if (!fVal || !tVal) {
        results.innerHTML = `<div style="color:var(--status-cached); font-size:13px;">Enter both origin and destination stops.</div>`;
        return;
      }
      results.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">Planning journey...</div>`;
      if (!fId.value) {
        const s = await api.searchStops(fVal);
        if (s.length) { fId.value = s[0].id; document.getElementById('dir-from-input').value = s[0].name; }
      }
      if (!tId.value) {
        const s = await api.searchStops(tVal);
        if (s.length) { tId.value = s[0].id; document.getElementById('dir-to-input').value = s[0].name; }
      }
      if (!fId.value || !tId.value) {
        results.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">Stops not found. Select from the dropdown.</div>`;
        return;
      }
      const res = await api.getDirections(fId.value, tId.value, depTime);
      if (res.error) {
        results.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">${res.error}</div>`;
        return;
      }
      if (res.options?.length > 0) {
        results.innerHTML = `<div style="font-size:11px; color:var(--text-muted); margin-bottom:6px;">Departing ${res.depTime || depTime} IST</div>` + res.options.map((opt, oi) => `
          <div class="card-item" style="margin-bottom:10px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <span style="font-weight:700; font-size:14px;">Option ${oi + 1} &middot; ${opt.totalMin} min</span>
              <span style="font-size:12px; color:var(--text-secondary);">Arr ${opt.arrTime} IST &middot; ${opt.transfers === 0 ? 'Direct' : `${opt.transfers} transfer${opt.transfers > 1 ? 's' : ''}`}${opt.walkM > 0 ? ` &middot; ${opt.walkM} m walk` : ''}</span>
            </div>
            ${opt.legs.map((leg, li) => `
              ${li > 0 ? `<div style="font-size:11px; color:var(--text-muted); margin:4px 0 2px 4px;">Transfer &middot; wait ~${leg.waitMin ?? 10} min</div>` : ''}
              <div class="dir-leg-row" data-route-id="${leg.routeId}" data-dir="${leg.direction}" style="padding:6px 8px; margin-top:4px; border-radius:8px; background:var(--surface-base); cursor:pointer;">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <span class="route-badge">${leg.routeNo}</span>
                  <span class="tabular-nums" style="font-size:11px; color:${leg.scheduleType === 'live' ? 'var(--speed-healthy)' : 'var(--text-muted)'}; font-weight:600;">
                    ${leg.scheduleType === 'live' ? `live (${leg.liveBus?.plate || ''})` : leg.scheduleType} &middot; ${leg.depTime} &rarr; ${leg.arrTime}
                  </span>
                </div>
                <div style="font-size:12px; color:var(--text-primary); margin-top:3px;">${leg.boardStopName} &rarr; ${leg.alightStopName}</div>
                <div style="font-size:11px; color:var(--text-muted);">Wait ${leg.waitMin ?? 0} min &middot; Ride ${leg.rideMin ?? 0} min &middot; ${leg.stopsCount} stops &middot; ${leg.distKm} km</div>
              </div>
            `).join('')}
          </div>
        `).join('');
        results.querySelectorAll('.dir-leg-row').forEach(row => {
          row.addEventListener('click', () => {
            this.routeDirection = row.dataset.dir || 'UP';
            this.selectRouteById(row.dataset.routeId);
          });
        });
        return;
      }
      if (!res.routes?.length) {
        results.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">No bus routes found between these stops within 2 transfers.</div>`;
        return;
      }
      results.innerHTML = res.routes.map(r => `
        <div class="card-item dir-route-card" data-route-id="${r.routeId}">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
            <span class="route-badge">${r.routeNo}</span>
            <span class="tabular-nums" style="font-weight:700;">${r.isOfficialFare ? `₹${r.estimatedFare}` : `≈ ₹${r.estimatedFare}`}</span>
          </div>
          <div style="font-size:12px; color:var(--text-secondary);">${r.stopCount} stops &middot; ${r.distanceKm} km &middot; ~${r.estimatedDurationMin} min &middot; ${r.activeBusesCount} live</div>
        </div>
      `).join('');
      results.querySelectorAll('.dir-route-card').forEach(c => {
        c.addEventListener('click', () => this.selectRouteById(c.dataset.routeId));
      });
    });
  }

  async performSearch(query) {
    const q = query.trim().toUpperCase();
    const dd = document.getElementById('drawer-autocomplete');
    if (!dd) return;
    dd.style.display = 'block';
    dd.innerHTML = `<div style="padding:10px; font-size:12px; color:var(--text-muted);">Searching...</div>`;

    const [routes, stops] = await Promise.all([api.searchRoutes(q), api.searchStops(q)]);
    let html = '';
    for (const r of routes.slice(0, 6)) {
      html += `
        <div class="ac-item" data-type="route" data-id="${r.routeParentId}" data-no="${r.routeNo}" data-name="${r.routeName || ''}">
          <span class="route-badge">${r.routeNo}</span>
          <span style="font-size:12px; color:var(--text-secondary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:190px;">${r.routeName || ''}</span>
        </div>
      `;
    }
    for (const s of stops.slice(0, 5)) {
      html += `
        <div class="ac-item" data-type="stop" data-id="${s.id}" data-lat="${s.lat}" data-lng="${s.lng}" data-name="${s.name}">
          <span style="font-size:13px; font-weight:500;">${s.name}</span>
          <span style="font-size:11px; color:var(--text-muted);">${s.hint || 'Stop'}</span>
        </div>
      `;
    }
    if (!html) html = `<div style="padding:12px; font-size:12px; color:var(--text-muted);">No matches found</div>`;
    dd.innerHTML = html;

    dd.querySelectorAll('.ac-item').forEach(item => {
      item.addEventListener('click', () => {
        dd.style.display = 'none';
        if (item.dataset.type === 'route') {
          this.saveRecentSearch({ type: 'route', id: item.dataset.id, title: item.dataset.no, subtitle: item.dataset.name });
          this.selectRouteById(item.dataset.id);
        } else if (item.dataset.type === 'stop') {
          const lat = parseFloat(item.dataset.lat);
          const lng = parseFloat(item.dataset.lng);
          if (!isNaN(lat) && !isNaN(lng) && this.map?.map) {
            this.map.map.flyTo({ center: [lng, lat], zoom: 16, duration: 700 });
          }
        }
      });
    });
  }

  async selectRouteById(routeId) {
    try {
      const data = await api.getRouteDetails(routeId);
      this.selectedRoute = data;
      const stops = this.routeDirection === 'DOWN' && data.downStops?.length ? data.downStops : data.upStops;
      const firstBus = this.currentBuses.find(b => b[14] === Number(routeId));
      const tc = firstBus ? firstBus[20] : 'standard';
      const catColor = tc === 'express' ? '#C94605' : (tc === 'ac' ? '#157A4B' : (tc === 'feeder' ? '#7A4FD6' : '#2F5FD0'));
      const usableBuses = Array.isArray(data.liveBuses) ? data.liveBuses.filter(b => b.lat && b.lng && b.ageSec <= (this.lastBackendCounts?.liveMaxAgeSec || 120)) : [];
      const routeBusIds = usableBuses.map(b => b.id);
      this.map.selectRoute(data.routeNo, Number(routeId), routeBusIds);
      // Immediately ingest any liveBuses from /api/route/:id so all buses on the selected route draw immediately
      if (usableBuses.length > 0 && this.map?.interpolator) {
        const compact = usableBuses
          .map(b => [
            b.id, b.plate || `BMTC-${b.id}`, b.route || data.routeNo, b.lat, b.lng, b.heading || 0, b.speed || 0,
            b.typeCode || 0, b.nextStop || '', b.eta || '', b.ageSec || 0, b.isOffRoute ? 1 : 0, [],
            b.isExpress ? 1 : 0, Number(routeId), b.direction || 'UP', b.s || 0, b.speedMs || 0,
            b.fixTs || Date.now(), b.isSnapped ? 1 : 0, b.typeClass || tc
          ]);
        this.map.interpolator.updateTelemetry(compact, [], Date.now(), false);
      }
      this.map.showRoutePath(data.routeNo, data.points, stops, catColor, data.liveBuses || []);

      const banner = document.getElementById('route-banner');
      const bText = document.getElementById('route-banner-text');
      if (banner && bText) {
        const liveCount = data.liveBuses?.length || 0;
        const missingNote = (!data.points || data.points.length < 2) ? ' (geometry unavailable)' : '';
        bText.innerHTML = `Showing route <strong>${data.routeNo}</strong> &middot; ${liveCount} buses live${missingNote}`;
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
        <div style="font-weight:700; font-size:16px; color:var(--text-primary);">${cluster.clusterLabel || 'Cluster'}</div>
        <div style="font-size:12px; color:var(--text-secondary);">${members.length} buses grouped at this spot — select one</div>
      </div>
      <div>
        ${members.map(m => `
          <div class="card-item cluster-bus-item" data-bus-id="${m.id}" style="display:flex; justify-content:space-between; align-items:center; cursor:pointer;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="route-badge ${m.typeClass || 'standard'}">${m.route || 'BMTC'}</span>
              <div>
                <div style="font-weight:600; font-size:13px; color:var(--text-primary);">${m.plate || m.id}</div>
                <div style="font-size:11px; color:var(--text-muted);">${m.nextStop ? `Next: ${m.nextStop}` : (m.direction || 'UP')}</div>
              </div>
            </div>
            <span class="tabular-nums" style="font-size:12px; color:var(--text-secondary);">${m.speed ? `${m.speed} km/h` : 'stopped'}</span>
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
      }).catch(() => {});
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
          <div class="meta-label-caps">Bus Stop</div>
          <div id="stop-card-name" style="font-weight:700; font-size:16px; color:var(--text-primary);">${stop.name || 'Stop'}</div>
        </div>
        <div id="stop-arrivals-list" style="font-size:12px; color:var(--text-secondary);">Loading live arrivals...</div>
      </div>
    `;
    try {
      const res = await fetch(`/api/stop/${encodeURIComponent(stopId)}/arrivals`);
      const data = await res.json();
      const listEl = document.getElementById('stop-arrivals-list');
      if (!listEl || this.selectedStop?.stopid !== stop.stopid) return;
      const arrivals = Array.isArray(data?.arrivals) ? data.arrivals : [];
      if (arrivals.length === 0) {
        listEl.innerHTML = '<div style="padding:12px 0; color:var(--text-muted);">No live buses currently approaching this stop.</div>';
        return;
      }
      listEl.innerHTML = arrivals.slice(0, 12).map(a => `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid var(--border-subtle);">
          <div>
            <span class="route-badge" style="margin-right:6px;">${a.routeNo || a.route || 'BMTC'}</span>
            <span style="color:var(--text-primary); font-weight:600;">${a.destination || ''}</span>
          </div>
          <div class="tabular-nums" style="font-weight:700; color:var(--cat-standard);">${a.etaMin != null ? `${a.etaMin} min` : (a.eta || 'Live')}</div>
        </div>
      `).join('');
    } catch {
      const listEl = document.getElementById('stop-arrivals-list');
      if (listEl) listEl.innerText = 'Unable to load arrivals right now.';
    }
  }

  async fetchAndRenderBuses(manualRefresh = false) {
    if (this._isFetchingBuses) return;
    this._isFetchingBuses = true;
    const refBtn = document.getElementById('btn-manual-refresh');
    if (manualRefresh && refBtn) refBtn.style.opacity = '0.5';
    try {
      const bbox = manualRefresh ? null : (this.map ? this.map.getBBoxString() : null);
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
          outBanner.textContent = `BMTC live data unavailable since ${hhmm} (last update ${agoMin} min ago)`;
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
        if (this.drawerOpen && this.currentTab === 'routes' && !this.selectedRoute) {
          this.renderDrawerContent();
        } else if (this.drawerOpen && this.currentTab === 'bus' && this.selectedBus) {
          const updatedMeta = this.map?.activeBusMetadata?.get(this.selectedBus.id);
          if (updatedMeta) {
            const prevDir = this._lastShownBusDir || this.selectedBus.direction;
            this.selectedBus = updatedMeta;
            if (updatedMeta.direction !== prevDir) {
              this._lastShownBusDir = updatedMeta.direction;
              this.showToast('Trip reversed');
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
        banner.textContent = "Can't reach server — retrying";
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
          const res = await fetch(`/api/route-geoms?ids=${batch.join(',')}`);
          if (res.ok) {
            const data = await res.json();
            for (const [idStr, g] of Object.entries(data?.geoms || {})) {
              const rid = Number(idStr);
              if (Array.isArray(g?.up) && g.up.length >= 2) {
                this.map.interpolator.setRouteGeom(rid, g.up, g.down || []);
              }
            }
          }
        } catch {}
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
          this.reportViewportToBackend();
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
    const labels = { standard: 'Standard bus', ac: 'Vajra / Vayu Vajra (AC)', express: 'Express / Ring Road', feeder: 'Metro Feeder (MF)' };
    const shown = this.activeFilter === 'all'
      ? (this.lastCounts?.live ?? this.totalBusCount)
      : (this.lastCounts?.[this.activeFilter] ?? this.lastUnifiedCounts?.filteredLiveTotal ?? 0);
    const inView = this.lastUnifiedCounts?.inViewLiveCount ?? 0;
    const label = labels[this.activeFilter] || this.activeFilter;
    const zoomBtn = document.getElementById('btn-filter-zoom-out');
    if (inView === 0 && shown > 0) {
      txt.innerText = `0 ${label} in view - ${shown.toLocaleString()} total`;
      if (zoomBtn) zoomBtn.style.display = 'inline-block';
    } else {
      txt.innerText = `${inView.toLocaleString()} ${label} in view - ${shown.toLocaleString()} total`;
      if (zoomBtn) zoomBtn.style.display = 'none';
    }
    notice.style.display = 'inline-flex';
  }

  updateStatusDisplay() {
    const diffSec = Math.floor((Date.now() - this.lastUpdateTime) / 1000);
    const timerEl = document.getElementById('update-timer');
    const ageEl = document.getElementById('bus-card-updated-age');
    if (ageEl && this.selectedBus) {
      const tr = this.map?.interpolator?.busTracks?.get(this.selectedBus.id);
      const srvNow = Date.now() + (this.map?.interpolator?.serverTimeOffsetMs || 0);
      const fixTsMs = this.selectedBus.fixTs || (tr ? tr.fixTs : 0);
      const fixSec = fixTsMs ? Math.max(0, Math.round((srvNow - fixTsMs) / 1000)) : Math.max(0, Math.round(this.selectedBus.ageSec || 0));
      const lagSec = tr && Number.isFinite(tr.renderLagSec) ? Math.max(0, Math.round(tr.renderLagSec)) : fixSec;
      const nextAgeStr = `position as of ${lagSec}s ago`;
      if (ageEl.firstChild && ageEl.firstChild.nodeType === 3 && ageEl.childNodes.length === 1) {
        if (ageEl.firstChild.nodeValue !== nextAgeStr) ageEl.firstChild.nodeValue = nextAgeStr;
      } else if (ageEl.textContent !== nextAgeStr) {
        ageEl.textContent = nextAgeStr;
      }
    }
    const labelEl = document.getElementById('status-label');
    const dotEl = document.getElementById('status-dot');
    if (!timerEl || !dotEl || !labelEl) return;

    if (this.errorState === 'backend_unreachable') {
      labelEl.innerText = 'buses (stale)';
      timerEl.innerText = 'backend unreachable';
      dotEl.className = 'status-dot offline';
    } else if (this.radarStatus === 'upstream_offline' || this.radarStatus === 'cached') {
      labelEl.innerText = 'buses (stale)';
      timerEl.innerText = `last update ${Math.max(1, Math.round((this.cachedAgeSec || 0) / 60))}m ago`;
      dotEl.className = 'status-dot cached';
    } else if (this.errorState === 'bad_data') {
      labelEl.innerText = 'buses';
      timerEl.innerText = 'bad data';
      dotEl.className = 'status-dot offline';
    } else if (this.errorState === 'server_error') {
      labelEl.innerText = 'buses';
      timerEl.innerText = 'reconnecting';
      dotEl.className = 'status-dot offline';
    } else if (this.radarStatus === 'cached') {
      labelEl.innerText = `cached data from ${formatAge(this.cachedAgeSec)}`;
      timerEl.innerText = 'upstream offline';
      dotEl.className = 'status-dot stale';
    } else if (this.radarStatus === 'upstream_offline') {
      labelEl.innerText = 'buses cached';
      timerEl.innerText = 'reconnecting';
      dotEl.className = 'status-dot stale';
    } else if (this.radarStatus === 'warming') {
      const w = this.warmupInfo;
      labelEl.innerText = w && w.total ? `warming up · ${w.scanned}/${w.total} routes` : 'warming up';
      timerEl.innerText = 'discovering routes...';
      dotEl.className = 'status-dot stale';
    } else {
      const labels = { standard: 'Standard', ac: 'AC', express: 'Deluxe/Exp', feeder: 'Small/Feeder' };
      const delayedN = (this.lastBackendCounts?.delayed ?? 0).toLocaleString();
      const parkedN = (this.lastBackendCounts?.parked ?? 0).toLocaleString();
      const prefix = this.activeFilter === 'all' ? 'live' : `${labels[this.activeFilter] || this.activeFilter} live`;
      labelEl.innerHTML = `${prefix} <span style="font-size:11px; opacity:0.72; font-weight:500;">· ${delayedN} delayed, ${parkedN} parked</span>`;
      timerEl.innerText = `Updated ${formatAge(diffSec)}`;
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
        dbgDeclutter.innerText = `${ds.inView}/${ds.drawn}/${ds.clustered}/${hidTotal}(s:${h.stale||0},f:${h.filtered||0},u:${h.unverified||0})`;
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
