import * as importedMaplibre from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { BusInterpolator } from './busInterpolator.js';
import { registerMapIcons, ensurePillImage, getBadgeCanvas, getPillCanvas, measurePillSize, clearSpriteCaches, CATEGORY_COLORS, SERVICE_NAMES } from './busIcons.js';
import { MAP_CONFIG, API_BASE_URL } from '../config.js';

const maplibregl = (typeof window !== 'undefined' && window.maplibregl) ? window.maplibregl : importedMaplibre;

export class RadarMap {
  constructor(containerId, options = {}) {
    this.containerId = containerId;
    this.onBusClick = options.onBusClick || (() => {});
    this.onStopClick = options.onStopClick || (() => {});
    this.onFollowBreak = options.onFollowBreak || (() => {});
    this.onBasemapChange = options.onBasemapChange || (() => {});

    this.map = null;
    this.activeBusMetadata = new Map();
    this.selectedBusId = null;
    this.selectedRouteNo = null;
    this.selectedRouteParentId = null;
    this.isFollowingBus = false;
    this.dwellMap = new Map(); // id -> { clustered: bool, pendingCluster: bool, pendingSince: number, fadeStart: number }
    this.activeFilter = 'all';
    this.isStyleReady = false;
    this.theme = (typeof window !== 'undefined' && (localStorage.getItem('bussin_theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))) || 'light';

    // Route and Stop persistence across style reloads
    this.lastRouteData = null;
    this.lastSourceUpdate = 0;
    this.lastDeclutterTime = 0;
    this.lastDeclutterMs = 0;
    this.cachedDeclutteredGeoJson = null;
    this.declutterStats = { inView: 0, drawn: 0, clustered: 0, hidden: { stale: 0, filtered: 0, unverified: 0 } };
    this.overlayCanvas = null;
    this.overlayCtx = null;
    this.overlayHitBoxes = [];
    this.liveFeatureById = new Map();

    // Connect interpolator directly to GPU-accelerated 2D Canvas overlay (zero GeoJSONSource.setData per frame)
    this.interpolator = new BusInterpolator((geoJson, trailGeoJson) => {
      const now = performance.now();
      this.lastRawGeoJson = geoJson;

      // Update camera BEFORE rendering canvas overlay so basemap and markers stay frame-locked (zero jitter)
      if (this.isFollowingBus && this.selectedBusId && this.map && (!this._followZoomUntil || now > this._followZoomUntil)) {
        const isZooming = typeof this.map.isZooming === 'function' ? this.map.isZooming() : false;
        if (!isZooming) {
          const bus = this.interpolator.getBus(this.selectedBusId);
          if (bus && Number.isFinite(bus.lat) && Number.isFinite(bus.lng)) {
            const c = this.map.getCenter();
            const dLat = bus.lat - c.lat;
            const dLng = bus.lng - c.lng;
            // Skip insignificant < 1.5m jitter; smoothly damp meaningful movement without altering zoom/bearing
            if (Math.abs(dLat) >= 0.000014 || Math.abs(dLng) >= 0.000014) {
              const alpha = (Math.abs(dLat) > 0.01 || Math.abs(dLng) > 0.01) ? 1 : 0.25;
              this.map.setCenter([c.lng + dLng * alpha, c.lat + dLat * alpha]);
            }
          }
        }
      }

      if (this.isStyleReady && this.map) {
        const t0 = performance.now();
        this.renderLastOverlay(trailGeoJson, now);
        this.interpolator.sourceUpdateMs = performance.now() - t0;
      }
    });
  }

  getBBoxString() {
    if (!this.map || typeof this.map.getBounds !== 'function') return null;
    try {
      const b = this.map.getBounds();
      return `${b.getWest().toFixed(4)},${b.getSouth().toFixed(4)},${b.getEast().toFixed(4)},${b.getNorth().toFixed(4)}`;
    } catch {
      return null;
    }
  }

  getStyleUrl(theme) {
    const qs = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('provider') : null;
    if (this.useOfmFallback || qs === 'ofm') {
      return MAP_CONFIG.ofmStyleUrl(theme);
    }
    return MAP_CONFIG.cartoStyleUrl(theme);
  }

  init() {
    const container = document.getElementById(this.containerId);
    if (!container) return;

    this.useOfmFallback = false;
    this.cartoErrors = 0;
    const styleUrl = this.getStyleUrl(this.theme);

    // Skeleton background behind canvas while initial basemap tiles load
    let skel = document.getElementById('map-skeleton');
    if (!skel) {
      skel = document.createElement('div');
      skel.id = 'map-skeleton';
      skel.style.cssText = 'position:absolute;inset:0;z-index:0;pointer-events:none;background:var(--bg-base);transition:opacity 250ms ease;';
      container.appendChild(skel);
    }

    if (typeof maplibregl.setWorkerUrl === 'function' && maplibreWorkerUrl) {
      maplibregl.setWorkerUrl(maplibreWorkerUrl);
    }

    this.map = new maplibregl.Map({
      container: this.containerId,
      style: styleUrl,
      center: [77.5946, 12.9716], // [lng, lat]
      zoom: 13,
      minZoom: 9,
      maxZoom: 19,
      attributionControl: false,
      fadeDuration: 0,
      renderWorldCopies: false,
      pixelRatio: Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)
    });
    window._radarMap = this;

    this.map.once('idle', () => {
      const s = document.getElementById('map-skeleton');
      if (s) {
        s.style.opacity = '0';
        setTimeout(() => s.remove(), 300);
      }
    });

    // Single compact attribution control (uses style's built-in attribution, no duplication)
    this.map.addControl(
      new maplibregl.AttributionControl({
        compact: true
      }),
      'bottom-right'
    );

    const onStyleReady = () => {
      if (this._destroyed || this.isSettingUp) return;
      this.isSettingUp = true;
      try {
        this.isStyleReady = true;
        const styleObj = this.map.getStyle?.();
        const styleSrcs = JSON.stringify(styleObj?.sources || {});
        const isOfm = this.useOfmFallback || styleSrcs.includes('/api/map/ofm/') || styleSrcs.includes('openfreemap');
        this.activeBasemap = isOfm ? 'OpenFreeMap' : 'CARTO';
        if (typeof window === 'undefined' || window.mapProvider !== 'google') {
          this.onBasemapChange(this.activeBasemap);
        }
        this.applyPaletteOverrides();
        registerMapIcons(this.map, this.theme);
        this.setupLayers();
        this.attachGoogleBasemapIfAvailable();
        this.setupInteractions();
        this.interpolator.start();
        this.renderLastOverlay();

        if (this.lastRouteData) {
          this.showRoutePath(this.lastRouteData.routeNo, this.lastRouteData.points, this.lastRouteData.stops, this.lastRouteData.color);
        }
      } catch (err) {
        console.error('[RadarMap] Error in onStyleReady:', err);
      } finally {
        this.isSettingUp = false;
      }
    };

    this.map.on('style.load', onStyleReady);
    this.map.on('load', onStyleReady);
    this.map.on('move', () => {
      this.cachedDeclutteredGeoJson = null;
    });
    this.map.on('moveend', () => {
      this.cachedDeclutteredGeoJson = null;
    });
    this.map.on('resize', () => this.resizeOverlayCanvas());
    this.initOverlayCanvas(container);
    this.map.on('styledata', () => {
      if (this.map.isStyleLoaded() && !this.map.getLayer('selected-route-line')) {
        onStyleReady();
      }
    });

    this.map.on('error', (e) => {
      const msg = e?.error?.message || '';
      const name = e?.error?.name || '';
      const status = e?.error?.status || 0;
      if (name === 'AbortError' || msg.toLowerCase().includes('abort')) return;
      const isHttpErr = status >= 400 || msg.includes('502') || msg.includes('503') || msg.includes('404') || msg.includes('ERR_FAILED');
      if (!this.useOfmFallback && (!this.isStyleReady || isHttpErr)) {
        this.cartoErrors++;
        if (!this.isStyleReady || this.cartoErrors >= 3) {
          this.useOfmFallback = true;
          this.activeBasemap = 'OpenFreeMap';
          this.onBasemapChange('OpenFreeMap');
          this.showMapFallbackNotice('Basemap: OpenFreeMap fallback (CARTO unavailable)');
          this.isStyleReady = false;
          this.map.setStyle(this.getStyleUrl(this.theme), { diff: false });
        }
      }
    });

    // FlyTo wrapper
    const originalFlyTo = this.map.flyTo.bind(this.map);
    this.map.flyTo = (coordsOrOptions, zoomOrOpts, extraOpts) => {
      if (Array.isArray(coordsOrOptions)) {
        const [lat, lng] = coordsOrOptions;
        const zoom = typeof zoomOrOpts === 'number' ? zoomOrOpts : this.map.getZoom();
        const duration = (extraOpts && extraOpts.duration) ? extraOpts.duration * 1000 : 800;
        return originalFlyTo({
          center: [lng, lat],
          zoom,
          duration,
          essential: true
        });
      }
      return originalFlyTo(coordsOrOptions);
    };
  }

  showMapFallbackNotice(text = 'Basemap connection unavailable.') {
    let notice = document.getElementById('map-fallback-notice');
    if (!notice) {
      notice = document.createElement('div');
      notice.id = 'map-fallback-notice';
      notice.className = 'map-fallback-notice';
      const container = document.getElementById(this.containerId);
      if (container) container.appendChild(notice);
    }
    notice.innerText = text;
  }

  /**
   * Switches theme between 'dark' and 'light'
   * Preserves bus interpolator state and reloads style smoothly
   */
  setTheme(theme) {
    if (this.theme === theme) return;
    this.theme = theme;
    localStorage.setItem('bussin_theme', theme);
    document.documentElement.setAttribute('data-theme', theme);
    clearSpriteCaches();

    if (this.map) {
      this.isStyleReady = false;
      this.map.setStyle(this.getStyleUrl(theme), { diff: false });
    }
  }

  setLanguage(lang) {
    this.lang = lang;
    if (!this.map || !this.isStyleReady) return;
    const layers = this.map.getStyle()?.layers || [];
    for (const layer of layers) {
      if (layer.type === 'symbol' && !layer.id.startsWith('buses-') && !layer.id.startsWith('selected-')) {
        try {
          const tf = this.map.getLayoutProperty(layer.id, 'text-field');
          if (tf) {
            this.map.setLayoutProperty(
              layer.id,
              'text-field',
              lang === 'kn' ? ['coalesce', ['get', 'name:kn'], ['get', 'name']] : ['coalesce', ['get', 'name:en'], ['get', 'name']]
            );
          }
        } catch {}
      }
    }
  }

  /**
   * Applies Design System Palette overrides to vector basemap layers
   */
  applyPaletteOverrides() {
    const layers = this.map.getStyle().layers || [];
    const isDark = this.theme === 'dark';

    // In light mode, preserve CARTO Voyager / OFM Positron's natural palette; only hide commercial POIs
    if (!isDark) {
      for (const layer of layers) {
        const id = layer.id.toLowerCase();
        if (id.includes('poi') || id.includes('shop') || id.includes('transit_icon')) {
          try { this.map.setLayoutProperty(layer.id, 'visibility', 'none'); } catch {}
        }
      }
      return;
    }

    const c = isDark ? {
      land: '#14171A',
      bg: '#101214',
      water: '#0E1A22',
      park: '#0E1715',
      motorway: '#3A444E',
      primary: '#2B3239',
      secondary: '#252B31',
      minor: '#1F2429',
      label: '#8D959C',
      halo: '#101214'
    } : {
      land: '#EFEBE3',
      bg: '#EFEBE3',
      water: '#CFE0E6',
      park: '#DCE6D2',
      motorway: '#FFFFFF',
      primary: '#FFFFFF',
      secondary: '#FFFFFF',
      minor: '#FBF9F4',
      label: '#5B5F63',
      halo: '#FFFFFF'
    };

    for (const layer of layers) {
      const id = layer.id.toLowerCase();
      try {
        // 1. Land & background
        if (id === 'background') {
          this.map.setPaintProperty(layer.id, 'background-color', c.bg);
        } else if (id.includes('landcover') || id.includes('landuse') || id.includes('residential')) {
          if (layer.type === 'fill') {
            this.map.setPaintProperty(layer.id, 'fill-color', c.land);
          }
        }

        // 2. Water
        if (id.includes('water')) {
          if (layer.type === 'fill') {
            this.map.setPaintProperty(layer.id, 'fill-color', c.water);
          } else if (layer.type === 'line') {
            this.map.setPaintProperty(layer.id, 'line-color', c.water);
          }
        }

        // 3. Parks
        if (id.includes('park') || id.includes('nature') || id.includes('forest') || id.includes('wood')) {
          if (layer.type === 'fill') {
            this.map.setPaintProperty(layer.id, 'fill-color', c.park);
            this.map.setPaintProperty(layer.id, 'fill-opacity', isDark ? 0.5 : 0.7);
          }
        }

        // 4. Roads
        if (id.includes('mot_') || id.includes('trunk') || id.includes('motorway')) {
          if (layer.type === 'line') {
            this.map.setPaintProperty(layer.id, 'line-color', c.motorway);
          }
        } else if (id.includes('pri_') || id.includes('primary')) {
          if (layer.type === 'line') {
            this.map.setPaintProperty(layer.id, 'line-color', c.primary);
          }
        } else if (id.includes('sec_') || id.includes('secondary')) {
          if (layer.type === 'line') {
            this.map.setPaintProperty(layer.id, 'line-color', c.secondary);
          }
        } else if (id.includes('road') || id.includes('street') || id.includes('minor') || id.includes('service')) {
          if (layer.type === 'line') {
            this.map.setPaintProperty(layer.id, 'line-color', c.minor);
          }
        }

        // 5. Labels
        if (layer.type === 'symbol') {
          if (id.includes('place') || id.includes('city') || id.includes('town') || id.includes('suburb') || id.includes('area')) {
            this.map.setPaintProperty(layer.id, 'text-color', c.label);
            this.map.setPaintProperty(layer.id, 'text-halo-color', c.halo);
            this.map.setPaintProperty(layer.id, 'text-halo-width', 2);
          } else if (id.includes('road') || id.includes('highway') || id.includes('label')) {
            this.map.setPaintProperty(layer.id, 'text-color', c.label);
            this.map.setPaintProperty(layer.id, 'text-halo-color', c.halo);
            this.map.setPaintProperty(layer.id, 'text-halo-width', 1.5);
          }
        }

        // 6. Hide commercial POIs
        if (id.includes('poi') || id.includes('shop') || id.includes('transit_icon')) {
          this.map.setLayoutProperty(layer.id, 'visibility', 'none');
        }
      } catch {}
    }
  }

  async attachGoogleBasemapIfAvailable() {
    if (!this.map || this._destroyed) return;
    try {
      const apiBase = (MAP_CONFIG.cartoStyleUrl('light') || '').replace(/\/api\/map\/.*$/, '');
      const res = await fetch(`${apiBase}/api/map/google/session`);
      const data = await res.json();
      if (!data?.ok || !data?.tileUrl || this._destroyed || !this.map) return;

      const fullTileUrl = data.tileUrl.startsWith('http') ? data.tileUrl : `${apiBase}${data.tileUrl}`;
      if (!this.map.getSource('google-roadmap')) {
        this.map.addSource('google-roadmap', {
          type: 'raster',
          tiles: [fullTileUrl],
          tileSize: 256,
          attribution: data.attribution || '© Google'
        });
      }
      if (!this.map.getLayer('google-roadmap-layer')) {
        const beforeId = this.map.getLayer('selected-route-casing') ? 'selected-route-casing' : undefined;
        const paint = this.theme === 'dark'
          ? { 'raster-brightness-max': 0.55, 'raster-saturation': -0.35, 'raster-contrast': 0.15 }
          : {};
        this.map.addLayer({
          id: 'google-roadmap-layer',
          type: 'raster',
          source: 'google-roadmap',
          paint
        }, beforeId);
      }
      this.activeBasemap = 'Google';
      this.onBasemapChange('Google');
      let googleTileErrors = 0;
      this.map.on('error', (e) => {
        if (e?.sourceId === 'google-roadmap' && ++googleTileErrors >= 4) {
          if (this.map?.getLayer('google-roadmap-layer')) {
            this.map.removeLayer('google-roadmap-layer');
          }
          this.activeBasemap = 'CARTO';
          this.onBasemapChange('CARTO');
        }
      });
    } catch {}
  }

  setupLayers() {
    // 1. Selected Route Polyline
    if (!this.map.getSource('selected-route')) {
      this.map.addSource('selected-route', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    if (!this.map.getLayer('selected-route-casing')) {
      this.map.addLayer({
        id: 'selected-route-casing',
        type: 'line',
        source: 'selected-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#E8542A',
          'line-width': 7,
          'line-opacity': 0.35
        }
      });
    }

    if (!this.map.getLayer('selected-route-line')) {
      this.map.addLayer({
        id: 'selected-route-line',
        type: 'line',
        source: 'selected-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#FF7A4D',
          'line-width': 3.5,
          'line-opacity': 0.95
        }
      });
    }

    if (!this.map.getSource('selected-route-down')) {
      this.map.addSource('selected-route-down', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    if (!this.map.getLayer('selected-route-down-line')) {
      this.map.addLayer({
        id: 'selected-route-down-line',
        type: 'line',
        source: 'selected-route-down',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#14B8A6',
          'line-width': 3.5,
          'line-opacity': 0.9
        }
      });
    }

    if (!this.map.hasImage('route_arrow')) {
      const c = document.createElement('canvas');
      c.width = 16; c.height = 16;
      const ctx = c.getContext('2d');
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2.6;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(5, 3);
      ctx.lineTo(11, 8);
      ctx.lineTo(5, 13);
      ctx.stroke();
      const img = ctx.getImageData(0, 0, 16, 16);
      this.map.addImage('route_arrow', { width: 16, height: 16, data: new Uint8Array(img.data.buffer) });
    }

    if (!this.map.getLayer('selected-route-arrows')) {
      this.map.addLayer({
        id: 'selected-route-arrows',
        type: 'symbol',
        source: 'selected-route',
        layout: {
          'symbol-placement': 'line',
          'symbol-spacing': 85,
          'icon-image': 'route_arrow',
          'icon-size': 0.85,
          'icon-allow-overlap': true,
          'icon-ignore-placement': true
        },
        paint: {
          'icon-opacity': 0.9
        }
      });
    }

    // 2. Selected Bus Trail (hidden: straight dashed lines off-road removed per Issue 6)
    if (!this.map.getSource('bus-trail')) {
      this.map.addSource('bus-trail', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    // 3. Selected Route Stops
    if (!this.map.getSource('selected-stops')) {
      this.map.addSource('selected-stops', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    if (!this.map.getLayer('selected-stops-circle')) {
      this.map.addLayer({
        id: 'selected-stops-circle',
        type: 'circle',
        source: 'selected-stops',
        paint: {
          'circle-radius': 5,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 2,
          'circle-stroke-color': '#101214'
        }
      });
    }

    const fontStack = this.useOfmFallback ? ['Noto Sans Bold'] : ['Open Sans Bold', 'Montserrat SemiBold'];

    // 3b. Selected Route Stop Labels (appear from zoom 14)
    if (!this.map.getLayer('selected-stops-labels')) {
      this.map.addLayer({
        id: 'selected-stops-labels',
        type: 'symbol',
        source: 'selected-stops',
        minzoom: 14,
        layout: {
          'text-field': ['get', 'name'],
          'text-font': fontStack,
          'text-size': 11,
          'text-offset': [0, 1.2],
          'text-anchor': 'top'
        },
        paint: {
          'text-color': this.theme === 'dark' ? '#ECEAE4' : '#14171A',
          'text-halo-color': this.theme === 'dark' ? '#101214' : '#FFFFFF',
          'text-halo-width': 2
        }
      });
    }

    // 3c. Debug Raw GPS & Snap Connecting Lines (?debug=1)
    if (this.interpolator.debug) {
      if (!this.map.getSource('debug-snap-lines')) {
        this.map.addSource('debug-snap-lines', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        this.map.addLayer({
          id: 'debug-snap-lines',
          type: 'line',
          source: 'debug-snap-lines',
          paint: { 'line-color': '#EF4444', 'line-width': 1.5, 'line-dasharray': [2, 2] }
        });
      }
      if (!this.map.getSource('debug-raw-gps')) {
        this.map.addSource('debug-raw-gps', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        this.map.addLayer({
          id: 'debug-raw-gps',
          type: 'circle',
          source: 'debug-raw-gps',
          paint: { 'circle-radius': 3, 'circle-color': '#EF4444', 'circle-stroke-width': 1, 'circle-stroke-color': '#FFFFFF' }
        });
      }
    }

    // 4. Live Buses GeoJSON Source
    if (!this.map.getSource('buses')) {
      this.map.addSource('buses', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    // 5. Zoom < 11: Level of Detail Dots
    if (!this.map.getLayer('buses-dots')) {
      this.map.addLayer({
        id: 'buses-dots',
        type: 'circle',
        source: 'buses',
        maxzoom: 11,
        paint: {
          'circle-radius': 3.5,
          'circle-color': [
            'match', ['get', 'serviceClass'],
            'express', '#C94605',
            'ac', '#157A4B',
            'feeder', '#7A4FD6',
            '#2F5FD0'
          ],
          'circle-stroke-width': 1.2,
          'circle-stroke-color': '#FFFFFF',
          'circle-opacity': ['get', 'opacity']
        }
      });
    }

    // 6. Heading Badges Layer (Zoom >= 10.5, rotated 28px white circle + bold >=18px colored arrow)
    if (!this.map.getLayer('buses-badges')) {
      this.map.addLayer({
        id: 'buses-badges',
        type: 'symbol',
        source: 'buses',
        minzoom: 10.5,
        layout: {
          'icon-image': ['get', 'badgeImage'],
          'icon-rotate': ['get', 'heading'],
          'icon-rotation-alignment': 'map',
          'icon-pitch-alignment': 'map',
          'icon-anchor': 'center',
          'symbol-sort-key': ['get', 'sortKey'],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-size': [
            'interpolate', ['linear'], ['zoom'],
            10.5, 0.85,
            13, 1.0,
            16, 1.08
          ]
        },
        paint: {
          'icon-opacity': ['get', 'opacity']
        }
      });
    }

    // 7. Pre-Rendered Route Number Pills Layer (Zoom >= 10.5, zero text-layout overhead, 4px gap from badge)
    if (!this.map.getLayer('buses-pills')) {
      this.map.addLayer({
        id: 'buses-pills',
        type: 'symbol',
        source: 'buses',
        minzoom: 10.5,
        layout: {
          'icon-image': ['get', 'pillImage'],
          'icon-anchor': 'left',
          'icon-offset': ['coalesce', ['get', 'pillOffset'], ['literal', [18, 0]]],
          'symbol-sort-key': ['get', 'sortKey'],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-rotation-alignment': 'viewport'
        },
        paint: {
          'icon-opacity': ['get', 'opacity']
        }
      });
    }
  }

  setupInteractions() {
    const handleBusClick = (e) => {
      if (e.features && e.features[0]) {
        const id = Number(e.features[0].properties.id);
        const meta = this.activeBusMetadata.get(id);
        if (meta) {
          this.selectBus(id);
          this.onBusClick(meta);
        }
      }
    };

    // Hit-test bus badges/pills rendered on #bus-canvas-overlay (resolve to highest-priority + list others)
    this.map.on('click', (e) => {
      if (!this.overlayHitBoxes.length) return;
      const { x, y } = e.point;
      const pad = 12;
      const hitIds = [];
      const seen = new Set();
      for (let i = this.overlayHitBoxes.length - 1; i >= 0; i--) {
        const hb = this.overlayHitBoxes[i];
        if (x >= hb.x - pad && x <= hb.x + hb.w + pad && y >= hb.y - pad && y <= hb.y + hb.h + pad) {
          if (!seen.has(hb.id)) {
            seen.add(hb.id);
            hitIds.push(hb.id);
          }
        }
      }
      if (hitIds.length === 0) return;
      const metas = hitIds.map(id => this.activeBusMetadata.get(id)).filter(Boolean);
      if (metas.length === 0) return;
      metas.sort((a, b) => {
        const sa = a.id === this.selectedBusId ? 2 : (a.speedMs > 0.5 ? 1 : 0);
        const sb = b.id === this.selectedBusId ? 2 : (b.speedMs > 0.5 ? 1 : 0);
        if (sb !== sa) return sb - sa;
        return (b.fixTs || 0) - (a.fixTs || 0);
      });
      const primary = { ...metas[0], overlappingBuses: metas.slice(1) };
      this.selectBus(primary.id);
      this.onBusClick(primary);
    });

    // Pan-proof rendering: re-project overlay canvas in lockstep with MapLibre camera move/render
    this.map.on('move', () => this.renderLastOverlay());
    this.map.on('render', () => this.renderLastOverlay());

    this.map.on('mousemove', (e) => {
      if (!this.overlayHitBoxes.length) return;
      const { x, y } = e.point;
      let hit = false;
      for (let i = this.overlayHitBoxes.length - 1; i >= 0; i--) {
        const hb = this.overlayHitBoxes[i];
        if (x >= hb.x && x <= hb.x + hb.w && y >= hb.y && y <= hb.y + hb.h) {
          hit = true;
          break;
        }
      }
      this.map.getCanvas().style.cursor = hit ? 'pointer' : '';
    });

    this.map.on('click', 'selected-stops-circle', (e) => {
      if (e.features && e.features[0]) {
        this.onStopClick(e.features[0].properties);
      }
    });

    // Break follow mode when user drags the map manually
    const breakFollow = (e) => {
      if (this.isFollowingBus && e?.originalEvent) {
        this.isFollowingBus = false;
        this.onFollowBreak();
      }
    };
    this.map.on('dragstart', breakFollow);
  }

  zoomIn() {
    if (this.map) this.map.zoomIn({ duration: 220 });
  }

  zoomOut() {
    if (this.map) this.map.zoomOut({ duration: 220 });
  }

  setShowUnverified(show) {
    this.interpolator.setShowUnverified(show);
    this.cachedDeclutteredGeoJson = null;
  }

  getDeclutterStats() {
    return this.declutterStats;
  }

  initOverlayCanvas(container) {
    if (!container || this.overlayCanvas) return;
    const canvas = document.createElement('canvas');
    canvas.id = 'bus-canvas-overlay';
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;';
    container.appendChild(canvas);
    this.overlayCanvas = canvas;
    this.overlayCtx = canvas.getContext('2d');
    this.resizeOverlayCanvas();
  }

  resizeOverlayCanvas() {
    if (!this.overlayCanvas || !this.map) return;
    const container = this.map.getContainer();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    this.overlayCanvas.width = Math.round(w * dpr);
    this.overlayCanvas.height = Math.round(h * dpr);
    if (this.overlayCtx) {
      this.overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  renderLastOverlay(trailGeoJson = null, now = performance.now()) {
    if (!this.isStyleReady || !this.map || !this.lastRawGeoJson) return;
    const zoom = this.map.getZoom();
    if (zoom < 8.5) {
      if (now - this.lastDeclutterTime >= 250 || !this.cachedDeclutteredGeoJson) {
        this.lastDeclutterTime = now;
        this.cachedDeclutteredGeoJson = this.declutterGeoJson(this.lastRawGeoJson);
      }
      this.renderBusOverlay(this.cachedDeclutteredGeoJson || this.lastRawGeoJson, this.lastRawGeoJson);
    } else {
      // At z>=10.5, render one pill + arrow per in-view bus every frame (no +N merging)
      this.renderBusOverlay(this.lastRawGeoJson, this.lastRawGeoJson);
    }
    if (this.selectedBusId !== null && trailGeoJson) {
      const trailSource = this.map.getSource('bus-trail');
      if (trailSource && (now - this.lastSourceUpdate >= 100)) {
        this.lastSourceUpdate = now;
        trailSource.setData(trailGeoJson);
      }
    }
  }

  renderBusOverlay(declutteredGeoJson, rawGeoJson) {
    const ctx = this.overlayCtx;
    if (!ctx || !this.map) return;
    const container = this.map.getContainer();
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    ctx.clearRect(0, 0, w, h);

    const features = declutteredGeoJson?.features;
    if (!features || !features.length) {
      this.overlayHitBoxes = [];
      return;
    }

    // Index latest live interpolated positions by bus ID so overlay moves smoothly at 60fps even when declutter runs at <=4fps
    this.liveFeatureById.clear();
    if (rawGeoJson?.features) {
      for (const rf of rawGeoJson.features) {
        this.liveFeatureById.set(rf.properties.id, rf);
      }
    }

    const zoom = this.map.getZoom();
    const hitBoxes = [];

    if (zoom < 8.5) {
      for (const f of features) {
        const live = this.liveFeatureById.get(f.properties.id) || f;
        const [lng, lat] = live.geometry.coordinates;
        const pt = this.map.project([lng, lat]);
        if (pt.x < -20 || pt.x > w + 20 || pt.y < -20 || pt.y > h + 20) continue;
        const cfg = CATEGORY_COLORS[f.properties.serviceClass] || CATEGORY_COLORS.standard;
        ctx.globalAlpha = f.properties.opacity ?? 1;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = cfg.fill;
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
        hitBoxes.push({ id: f.properties.id, x: pt.x - 8, y: pt.y - 8, w: 16, h: 16 });
      }
      ctx.globalAlpha = 1;
      this.overlayHitBoxes = hitBoxes;
      return;
    }

    const badgeScale = zoom < 13 ? Math.max(0.45, 0.45 + ((zoom - 9.5) / 3.5) * 0.55) : Math.min(1.08, 1 + ((zoom - 13) / 3) * 0.08);
    const badgeDrawSize = 28 * badgeScale;
    const halfBadge = badgeDrawSize / 2;
    const b = this.map.getBounds();
    const inViewList = [];
    for (const f of features) {
      const live = this.liveFeatureById.get(f.properties.id) || f;
      const [lng, lat] = live.geometry.coordinates;
      if (lng < b.getWest() || lng > b.getEast() || lat < b.getSouth() || lat > b.getNorth()) continue;
      inViewList.push({ f, live, lng, lat });
    }
    // Draw all badges (sorted lowest sortKey first), and collision-filter route pills by priority
    inViewList.sort((a, c) => (a.f.properties.sortKey || 0) - (c.f.properties.sortKey || 0));

    const pillPriorityList = [...inViewList].sort((a, c) => {
      const pa = a.f.properties, pc = c.f.properties;
      const prio = (p) => p.isSelected ? 3 : (!p.isStale5m && !p.isStopped ? 2 : (!p.isStale5m ? 1 : 0));
      const diff = prio(pc) - prio(pa);
      return diff !== 0 ? diff : (pc.sortKey || 0) - (pa.sortKey || 0);
    });

    const pillPlacedIds = new Set();
    const pillGrid = new Map();
    const CELL = 32;
    const projectedPts = new Map();

    for (const item of pillPriorityList) {
      const { f, live, lng, lat } = item;
      const p = f.properties;
      const pt = this.map.project([lng, lat]);
      projectedPts.set(p.id, pt);

      const suffix = p.isSelected ? '_selected' : (p.isStale5m ? '_stale' : (p.isStopped ? '_stopped' : ''));
      const sc = p.serviceClass || 'standard';
      const baseLabel = p.routeLabel || p.shortRoute || p.route || '?';
      const label = (this.interpolator?.showOlderBuses && (p.isParkedDisplay || (p.isStale5m && p.ageMin >= 5))) ? `${baseLabel} · last seen ${p.ageMin}m ago` : baseLabel;
      const pillEntry = getPillCanvas(label, sc, this.theme, suffix);
      const [ox, oy] = p.pillOffset || [18, 0];
      const x1 = pt.x + ox;
      const x2 = x1 + pillEntry.widthCss;
      const y1 = pt.y + oy - pillEntry.heightCss / 2;
      const y2 = y1 + pillEntry.heightCss;
      const gx1 = Math.floor(x1 / CELL), gx2 = Math.floor(x2 / CELL);
      const gy1 = Math.floor(y1 / CELL), gy2 = Math.floor(y2 / CELL);
      let collides = false;
      if (!p.isSelected) {
        for (let gx = gx1; gx <= gx2 && !collides; gx++) {
          for (let gy = gy1; gy <= gy2 && !collides; gy++) {
            const bucket = pillGrid.get((gx << 16) ^ gy);
            if (!bucket) continue;
            for (let k = 0; k < bucket.length; k++) {
              const bBox = bucket[k];
              if (x1 < bBox[2] && x2 > bBox[0] && y1 < bBox[3] && y2 > bBox[1]) {
                collides = true;
                break;
              }
            }
          }
        }
      }
      const box = [x1 + 2, y1 + 1, x2 - 2, y2 - 1];
      if (!collides) {
        pillPlacedIds.add(p.id);
        for (let gx = gx1; gx <= gx2; gx++) {
          for (let gy = gy1; gy <= gy2; gy++) {
            const key = (gx << 16) ^ gy;
            let bucket = pillGrid.get(key);
            if (!bucket) { bucket = []; pillGrid.set(key, bucket); }
            bucket.push(box);
          }
        }
      }
    }

    for (const item of inViewList) {
      const { f, live } = item;
      const p = f.properties;
      const pt = projectedPts.get(p.id);
      if (!pt) continue;

      const suffix = p.isSelected ? '_selected' : (p.isStale5m ? '_stale' : (p.isStopped ? '_stopped' : ''));
      const sc = p.serviceClass || 'standard';
      const baseLabel = p.routeLabel || p.shortRoute || p.route || '?';
      const label = (this.interpolator?.showOlderBuses && (p.isParkedDisplay || (p.isStale5m && p.ageMin >= 5))) ? `${baseLabel} · last seen ${p.ageMin}m ago` : baseLabel;
      const heading = live.properties.heading ?? p.heading ?? 0;

      // 1. Draw rotated 28px heading badge
      const badgeEntry = getBadgeCanvas(sc, this.theme, suffix);
      const badgeCanvas = badgeEntry?.canvas || badgeEntry;
      ctx.save();
      ctx.globalAlpha = live.properties.opacity ?? p.opacity ?? 1;
      ctx.translate(pt.x, pt.y);
      ctx.rotate((heading * Math.PI) / 180);
      ctx.drawImage(badgeCanvas, -halfBadge, -halfBadge, badgeDrawSize, badgeDrawSize);
      ctx.restore();

      hitBoxes.push({ id: p.id, label: baseLabel, x: pt.x - halfBadge, y: pt.y - halfBadge, w: badgeDrawSize, h: badgeDrawSize });

      // 2. Draw non-overlapping route pill beside badge
      if (pillPlacedIds.has(p.id)) {
        const pillEntry = getPillCanvas(label, sc, this.theme, suffix);
        const [ox, oy] = p.pillOffset || [18, 0];
        const px = pt.x + ox;
        const py = pt.y + oy - pillEntry.heightCss / 2;
        ctx.globalAlpha = live.properties.opacity ?? p.opacity ?? 1;
        ctx.drawImage(pillEntry.canvas, px, py, pillEntry.widthCss, pillEntry.heightCss);
        hitBoxes.push({ id: p.id, label: baseLabel, x: px, y: py, w: pillEntry.widthCss, h: pillEntry.heightCss });
      }
    }
    ctx.globalAlpha = 1;
    this.overlayHitBoxes = hitBoxes;
    this.declutterStats = {
      inView: inViewList.length,
      drawn: inViewList.length,
      clustered: 0,
      hidden: this.interpolator.hiddenReasons
    };
  }

  declutterGeoJson(geoJson) {
    if (!this.map || !geoJson?.features?.length) {
      this.declutterStats = { inView: 0, drawn: 0, clustered: 0, hidden: this.interpolator.hiddenReasons };
      return geoJson;
    }

    const zoom = this.map.getZoom();
    const bounds = this.map.getBounds();
    const features = geoJson.features;

    // Filter to viewport (+ small margin) and sort by priority: selected > routeMatch > moving > others
    const inViewFeatures = [];
    for (const f of features) {
      const [lng, lat] = f.geometry.coordinates;
      if (lng < bounds.getWest() - 0.015 || lng > bounds.getEast() + 0.015 || lat < bounds.getSouth() - 0.015 || lat > bounds.getNorth() + 0.015) {
        continue;
      }
      inViewFeatures.push(f);
    }

    const inViewCount = inViewFeatures.length;
    inViewFeatures.sort((a, b) => (b.properties.sortKey || 0) - (a.properties.sortKey || 0));

    // Below z10.5, dots layer is active instead of pills
    if (zoom < 8.5) {
      this.declutterStats = {
        inView: inViewCount,
        drawn: inViewCount,
        clustered: 0,
        hidden: this.interpolator.hiddenReasons
      };
      return { type: 'FeatureCollection', features: inViewFeatures };
    }

    // Spatial grid hash for fast O(1) union-footprint collision (cell 80x32 px)
    const placed = []; // { f, pt, count, ox, oy, ux, uy, uw, uh, rx, ry, rw, rh }
    const grid = new Map();
    const CELL_W = 80;
    const CELL_H = 32;
    const rectsOverlap = (ax, ay, aw, ah, bx, by, bw, bh) =>
      ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;

    const addToGrid = (idx, ux, uy, uw, uh) => {
      const gx0 = Math.floor(ux / CELL_W);
      const gx1 = Math.floor((ux + uw) / CELL_W);
      const gy0 = Math.floor(uy / CELL_H);
      const gy1 = Math.floor((uy + uh) / CELL_H);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const k = (gx << 16) ^ gy;
          let arr = grid.get(k);
          if (!arr) { arr = []; grid.set(k, arr); }
          arr.push(idx);
        }
      }
    };

    const computeUnionRect = (pt, ox, oy, pillW, pillH) => {
      const bx = pt.x - 15;
      const by = pt.y - 15;
      const br = pt.x + 15;
      const bb = pt.y + 15;
      const px = pt.x + ox - 2;
      const py = pt.y + oy - pillH / 2 - 2;
      const pr = px + pillW + 4;
      const pb = py + pillH + 4;
      const ux = Math.min(bx, px);
      const uy = Math.min(by, py);
      return {
        ux,
        uy,
        uw: Math.max(br, pr) - ux,
        uh: Math.max(bb, pb) - uy,
        rx: px,
        ry: py,
        rw: pillW + 4,
        rh: pillH + 4
      };
    };

    const collidesWithAny = (ux, uy, uw, uh, skipIdx = -1) => {
      const gx0 = Math.floor(ux / CELL_W);
      const gx1 = Math.floor((ux + uw) / CELL_W);
      const gy0 = Math.floor(uy / CELL_H);
      const gy1 = Math.floor((uy + uh) / CELL_H);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const arr = grid.get((gx << 16) ^ gy);
          if (!arr) continue;
          for (let j = 0; j < arr.length; j++) {
            const i = arr[j];
            if (i === skipIdx) continue;
            const p = placed[i];
            if (!p) continue;
            if (rectsOverlap(ux, uy, uw, uh, p.ux, p.uy, p.uw, p.uh)) return i;
          }
        }
      }
      return -1;
    };

    const getCandidateOffsets = (pillW) => {
      if (zoom < 12) {
        return [[18, 0]];
      }
      return [
        [18, 0],
        [18, -26],
        [18, 26],
        [-(pillW + 18), 0],
        [-(pillW + 18), -26],
        [-(pillW + 18), 26],
        [18, -52],
        [18, 52]
      ];
    };

    const nowMs = performance.now();

    for (const f of inViewFeatures) {
      const [lng, lat] = f.geometry.coordinates;
      const pt = this.map.project([lng, lat]);
      const baseLabel = f.properties.shortRoute || f.properties.route || '?';
      const sc = f.properties.serviceClass || 'standard';
      const dims = measurePillSize(baseLabel, sc);
      const pillW = dims.widthCss;
      const pillH = dims.heightCss;
      const candidates = getCandidateOffsets(pillW);
      const isForceDrawn = f.properties.isSelected === 1 || f.properties.isRouteMatch === 1;

      let placedIdx = -1;
      let firstColliderIdx = -1;

      for (const [ox, oy] of candidates) {
        const u = computeUnionRect(pt, ox, oy, pillW, pillH);
        const collider = collidesWithAny(u.ux, u.uy, u.uw, u.uh);
        if (collider === -1) {
          const idx = placed.length;
          placed.push({ f, pt, baseLabel, sc, count: 1, members: [f.properties.id], ox, oy, ...u });
          addToGrid(idx, u.ux, u.uy, u.uw, u.uh);
          placedIdx = idx;
          break;
        } else if (firstColliderIdx === -1) {
          firstColliderIdx = collider;
        }
      }

      if (placedIdx === -1) {
        // Draw every stacked/overlapping bus individually with a deterministic staggered offset (never merge into +N)
        const idx = placed.length;
        const ox = 18 + ((idx % 4) - 1.5) * 16;
        const oy = ((idx % 5) - 2) * 18;
        const u = computeUnionRect(pt, ox, oy, pillW, pillH);
        placed.push({ f, pt, baseLabel, sc, count: 1, members: [f.properties.id], ox, oy, ...u });
        addToGrid(idx, u.ux, u.uy, u.uw, u.uh);
        continue;
      }
    }

    const out = [];
    for (const p of placed) {
      if (!p) continue;
      const label = p.count > 1 ? `${p.baseLabel} +${p.count - 1}` : p.baseLabel;
      const pillImage = ensurePillImage(this.map, label, p.sc, this.theme, p.f.properties.suffix || '');
      const dwell = this.dwellMap.get(p.f.properties.id);
      const fadeAlpha = dwell ? Math.min(1.0, (nowMs - dwell.fadeStart) / 200) : 1.0;
      out.push({
        ...p.f,
        properties: {
          ...p.f.properties,
          routeLabel: label,
          pillImage,
          clusterCount: p.count,
          clusterMembers: p.members || [p.f.properties.id],
          pillOffset: [p.ox, p.oy],
          opacity: (p.f.properties.opacity ?? 1) * fadeAlpha,
          rectX: Math.round(p.rx + 2),
          rectY: Math.round(p.ry + 2),
          rectW: Math.round(p.rw - 4),
          rectH: Math.round(p.rh - 4),
          unitX: Math.round(p.ux),
          unitY: Math.round(p.uy),
          unitW: Math.round(p.uw),
          unitH: Math.round(p.uh)
        }
      });
    }

    this.declutterStats = {
      inView: inViewCount,
      drawn: out.length,
      clustered: Math.max(0, inViewCount - out.length),
      hidden: this.interpolator.hiddenReasons
    };

    return { type: 'FeatureCollection', features: out };
  }

  setFollowingBus(follow) {
    this.isFollowingBus = !!follow;
    if (!this.isFollowingBus) {
      this._followZoomUntil = 0;
      if (this.map && typeof this.map.stop === 'function') this.map.stop();
      return;
    }
    if (this.selectedBusId && this.map) {
      const bus = this.interpolator.getBus(this.selectedBusId) || this.activeBusMetadata.get(this.selectedBusId);
      if (bus && bus.lat && bus.lng) {
        this._followZoomUntil = performance.now() + 450;
        if (typeof this.map.stop === 'function') this.map.stop();
        // Center and zoom to a useful close-up level when engaging follow mode
        const targetZoom = Math.max(15.5, this.map.getZoom());
        this.map.easeTo({
          center: [bus.lng, bus.lat],
          zoom: targetZoom,
          duration: 420,
          essential: true,
        });
      }
    }
  }

  selectBus(busId) {
    const id = busId ? Number(busId) : null;
    const changed = id !== this.selectedBusId;
    this.selectedBusId = id;
    const bus = id ? this.activeBusMetadata.get(id) : null;
    this.selectedRouteNo = bus ? bus.route : null;
    this.interpolator.setSelectedBus(id, this.selectedRouteNo);
    if (!id && this.isFollowingBus) {
      this.setFollowingBus(false);
    } else if (id && changed && this.isFollowingBus) {
      this.setFollowingBus(true);
    }
  }

  updateBuses(busesArray, filter = 'all', dropped = [], serverTs = null, isCached = false, isPartial = false) {
    this.activeFilter = filter;
    this.interpolator.setFilter(filter);
    this.interpolator.updateTelemetry(busesArray, dropped, serverTs, isCached, isPartial);

    if (!isPartial) this.activeBusMetadata.clear();
    if (Array.isArray(dropped)) for (const id of dropped) this.activeBusMetadata.delete(id);
    if (Array.isArray(busesArray)) {
      for (const b of busesArray) {
        this.activeBusMetadata.set(b[0], {
          id: b[0],
          plate: b[1],
          route: b[2],
          lat: b[3],
          lng: b[4],
          heading: b[5],
          speed: b[6],
          typeCode: b[7],
          nextStop: b[8],
          eta: b[9],
          ageSec: b[10],
          isOffRoute: b[11] === 1,
          isExpress: b[13] === 1,
          routeParentId: b[14] || 0,
          direction: b[15] || 'UP',
          s: b[16] || 0,
          speedMs: b[17] || 0,
          fixTs: b[18] || 0,
          isSnapped: b[19] === 1,
          typeClass: b[20] || 'standard',
          dirUnclear: b[22] === 1,
          isDetour: b[23] === 1,
          lowConfidence: b[24] === 1,
          matchedPath: Array.isArray(b[25]) ? b[25] : null,
          roadDistM: b[26] ?? 999,
          isParkedAge: b[27] === 1,
          isStopped: b[28] === 1,
          apiState: b[29] || 'live',
          hasRouteGeom: b[30] !== 0
        });
      }
    }
  }

  selectRoute(routeNo, routeParentId = null, routeBusIds = null, directionFilter = 'BOTH') {
    this.selectedRouteNo = routeNo;
    this.selectedRouteParentId = routeParentId ? Number(routeParentId) : null;
    this.selectedDirectionFilter = directionFilter || 'BOTH';
    this.interpolator.setSelectedBus(this.selectedBusId, routeNo, this.selectedRouteParentId, routeBusIds, this.selectedDirectionFilter);
    this.cachedDeclutteredGeoJson = null;
  }

  showRoutePath(routeNo, points, stops = [], color = '#2F5FD0', liveBuses = [], downPoints = null, downColor = '#14B8A6') {
    this.lastRouteData = { routeNo, points, stops, color, liveBuses, downPoints, downColor };
    this.selectedRouteNo = routeNo;
    this.interpolator.setSelectedBus(this.selectedBusId, routeNo, this.selectedRouteParentId, null, this.selectedDirectionFilter || 'BOTH');
    this.cachedDeclutteredGeoJson = null;
    if (!this.map || !this.isStyleReady) return;

    if (this.map.getLayer('selected-route-casing')) {
      this.map.setPaintProperty('selected-route-casing', 'line-color', '#FFFFFF');
      this.map.setPaintProperty('selected-route-casing', 'line-opacity', 0.9);
    }
    if (this.map.getLayer('selected-route-line')) {
      this.map.setPaintProperty('selected-route-line', 'line-color', color || '#2F5FD0');
    }
    if (this.map.getLayer('selected-route-down-line')) {
      this.map.setPaintProperty('selected-route-down-line', 'line-color', downColor || '#14B8A6');
    }

    const source = this.map.getSource('selected-route');
    let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
    if (source && Array.isArray(points) && points.length > 0) {
      const coords = points.map(p => [p[1], p[0]]); // [lng, lat]
      source.setData({
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: coords },
          properties: { routeNo }
        }]
      });

      for (const [lng, lat] of coords) {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    } else if (source) {
      source.setData({ type: 'FeatureCollection', features: [] });
    }

    const downSource = this.map.getSource('selected-route-down');
    if (downSource && Array.isArray(downPoints) && downPoints.length > 0) {
      const dCoords = downPoints.map(p => [p[1], p[0]]);
      downSource.setData({
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: dCoords },
          properties: { routeNo }
        }]
      });
      for (const [lng, lat] of dCoords) {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    } else if (downSource) {
      downSource.setData({ type: 'FeatureCollection', features: [] });
    }

    if (Array.isArray(liveBuses)) {
      for (const b of liveBuses) {
        if (b.lng && b.lat && b.lat >= 11.5 && b.lat <= 18.5 && b.lng >= 74.0 && b.lng <= 78.6) {
          if (b.lng < minLng) minLng = b.lng;
          if (b.lng > maxLng) maxLng = b.lng;
          if (b.lat < minLat) minLat = b.lat;
          if (b.lat > maxLat) maxLat = b.lat;
        }
      }
    }

    if (isFinite(minLng) && !this.isFollowingBus && (!this.selectedBusId || (Array.isArray(liveBuses) && liveBuses.length > 0))) {
      this.map.fitBounds([[minLng, minLat], [maxLng, maxLat]], { padding: 84, duration: 500, maxZoom: 15 });
    }

    const stopSource = this.map.getSource('selected-stops');
    if (stopSource && Array.isArray(stops)) {
      stopSource.setData({
        type: 'FeatureCollection',
        features: stops.map((s, i) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
          properties: {
            ...s,
            color: i === 0 ? '#10B981' : (i === stops.length - 1 ? '#EF4444' : '#FF7A4D')
          }
        }))
      });
    }
  }

  clearRoutePath() {
    this.lastRouteData = null;
    this.selectedRouteNo = null;
    this.selectedRouteParentId = null;
    this.interpolator.setSelectedBus(this.selectedBusId, null, null);
    this.cachedDeclutteredGeoJson = null;
    if (!this.map || !this.isStyleReady) return;

    const source = this.map.getSource('selected-route');
    if (source) source.setData({ type: 'FeatureCollection', features: [] });

    const downSource = this.map.getSource('selected-route-down');
    if (downSource) downSource.setData({ type: 'FeatureCollection', features: [] });

    const stopSource = this.map.getSource('selected-stops');
    if (stopSource) stopSource.setData({ type: 'FeatureCollection', features: [] });
  }

  recenter() {
    if (this.map) {
      this.map.flyTo([12.9716, 77.5946], 13);
    }
  }

  /**
   * Phase 3: Road Mismatch Diagnostics
   * Queries distance between snapped buses and the route polyline,
   * and queries nearby rendered basemap road features to measure alignment.
   */
  checkRoadAdherence(routeId = null) {
    if (!this.map) return null;

    const snappedBuses = Array.from(this.interpolator.busTracks.values())
      .filter(t => t.isSnapped && (!routeId || t.routeParentId === Number(routeId)));

    if (snappedBuses.length === 0) {
      return { totalSnapped: 0, within2m: 0, roadWithin15m: 0 };
    }

    let within2mCount = 0;
    let roadWithin15mCount = 0;
    const offsets = [];

    // Road layer IDs from style
    const roadLayers = this.map.getStyle().layers
      .filter(l => l.type === 'line' && (l.id.includes('road') || l.id.includes('street') || l.id.includes('pri_') || l.id.includes('sec_') || l.id.includes('mot_')))
      .map(l => l.id);

    for (const b of snappedBuses) {
      // 1. Check distance to route polyline corridor
      const geom = this.interpolator.routeGeoms.get(b.routeParentId);
      const corridor = geom ? (b.direction === 'DOWN' ? geom.down : geom.up) : null;
      let offsetMeters = 0;

      if (corridor && corridor.points) {
        // Find distance to current segment
        const pA = corridor.points[b.segIdx || 0];
        const pB = corridor.points[(b.segIdx || 0) + 1] || pA;
        const dy = (pB[0] - pA[0]) * 110574;
        const dx = (pB[1] - pA[1]) * 108500;
        const lenSq = dx * dx + dy * dy;

        if (lenSq > 0) {
          const py = (b.lat - pA[0]) * 110574;
          const px = (b.lng - pA[1]) * 108500;
          const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
          const projY = pA[0] * 110574 + t * dy;
          const projX = pA[1] * 108500 + t * dx;
          offsetMeters = Math.hypot(b.lat * 110574 - projY, b.lng * 108500 - projX);
        }
      }

      offsets.push(offsetMeters);
      if (offsetMeters <= 2.0) within2mCount++;

      // 2. Query rendered basemap road features
      const pt = this.map.project([b.lng, b.lat]);
      const bbox = [
        [pt.x - 15, pt.y - 15],
        [pt.x + 15, pt.y + 15]
      ];

      const nearbyRoads = this.map.queryRenderedFeatures(bbox, {
        layers: roadLayers.length > 0 ? roadLayers : undefined
      });

      if (nearbyRoads && nearbyRoads.length > 0) {
        roadWithin15mCount++;
      }
    }

    const pctWithin2m = parseFloat(((within2mCount / snappedBuses.length) * 100).toFixed(1));
    const pctRoadWithin15m = parseFloat(((roadWithin15mCount / snappedBuses.length) * 100).toFixed(1));
    return { totalSnapped: snappedBuses.length, pctWithin2m, pctRoadWithin15m };
  }

  /**
   * Computes p50 / p90 / p99 distance (meters) from verified buses to nearest rendered road feature
   */
  measureRoadAlignment() {
    if (!this.map || !this.isStyleReady) return null;
    const roadLayers = (this.map.getStyle()?.layers || [])
      .filter(l => l.type === 'line' && (l.id.includes('road') || l.id.includes('transportation') || l.id.includes('street') || l.id.includes('highway') || l.id.includes('pri_') || l.id.includes('sec_') || l.id.includes('mot_')))
      .map(l => l.id);

    const bounds = this.map.getBounds();
    const verified = Array.from(this.interpolator.busTracks.values()).filter(t =>
      t.isSnapped && !t.isOffRoute &&
      t.lng >= bounds.getWest() && t.lng <= bounds.getEast() &&
      t.lat >= bounds.getSouth() && t.lat <= bounds.getNorth()
    );
    if (verified.length === 0) return { count: 0, p50: 0, p90: 0, p99: 0 };

    const dists = [];
    const cosLat = Math.cos(12.97 * Math.PI / 180);
    for (const b of verified) {
      const pt = this.map.project([b.lng, b.lat]);
      const bbox = [[pt.x - 25, pt.y - 25], [pt.x + 25, pt.y + 25]];
      const features = this.map.queryRenderedFeatures(bbox, { layers: roadLayers.length ? roadLayers : undefined });
      let minM = 50;
      for (const f of features) {
        const geom = f.geometry;
        if (!geom) continue;
        const lines = geom.type === 'LineString' ? [geom.coordinates] : (geom.type === 'MultiLineString' ? geom.coordinates : []);
        for (const line of lines) {
          for (let i = 0; i < line.length - 1; i++) {
            const [x1, y1] = line[i];
            const [x2, y2] = line[i + 1];
            const dx = (x2 - x1) * 111320 * cosLat;
            const dy = (y2 - y1) * 110574;
            const lenSq = dx * dx + dy * dy;
            if (lenSq === 0) continue;
            const px = (b.lng - x1) * 111320 * cosLat;
            const py = (b.lat - y1) * 110574;
            const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
            const d = Math.hypot(px - t * dx, py - t * dy);
            if (d < minM) minM = d;
          }
        }
      }
      dists.push(minM);
    }
    dists.sort((a, b) => a - b);
    const pct = (p) => parseFloat(dists[Math.min(dists.length - 1, Math.floor(dists.length * p))].toFixed(1));
    return { count: dists.length, p50: pct(0.5), p90: pct(0.9), p99: pct(0.99) };
  }
}
