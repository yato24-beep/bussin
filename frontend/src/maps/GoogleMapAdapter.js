import { setOptions, importLibrary } from '@googlemaps/js-api-loader';
import { GoogleMapsOverlay } from '@deck.gl/google-maps';
import { IconLayer, PathLayer, ScatterplotLayer } from '@deck.gl/layers';
import { BusInterpolator, deriveShortRoute } from '../busInterpolator.js';
import { SpriteAtlas } from '../spriteAtlas.js';
import { clearSpriteCaches } from '../busIcons.js';

const TYPE_COLORS = {
  standard: [47, 95, 208],
  ac: [21, 122, 75],
  express: [201, 70, 5],
  feeder: [122, 79, 214]
};

export class GoogleMapAdapter {
  constructor(containerId, options = {}) {
    this.containerId = containerId;
    this.onBusClick = options.onBusClick || (() => {});
    this.onStopClick = options.onStopClick || (() => {});
    this.onViewportChange = options.onViewportChange || (() => {});
    this.onFallbackRequired = options.onFallbackRequired || (() => {});
    this.theme = options.theme || 'light';

    this.gmap = null;
    this.overlay = null;
    this.activeFilter = 'all';
    this.selectedBusId = null;
    this.selectedRouteNo = null;
    this.activeBusMetadata = new Map();
    this.declutterStats = { inView: 0, drawn: 0, clustered: 0, hidden: { stale: 0, filtered: 0, invalid: 0 } };
    this.routePathCoords = null;
    this.routePathColor = [47, 95, 208];
    this.routeStops = [];
    this.atlas = new SpriteAtlas(2048);

    this.interpolator = new BusInterpolator((frame) => this.renderFrame(frame));
    // Compatibility shim so scripts reading window.radarMap.map.getZoom()/jumpTo() work identically
    this.map = {
      getZoom: () => (this.gmap ? this.gmap.getZoom() : 12),
      jumpTo: ({ center, zoom }) => {
        if (!this.gmap) return;
        if (center) this.gmap.setCenter({ lat: center[1], lng: center[0] });
        if (zoom !== undefined) this.gmap.setZoom(zoom);
      },
      flyTo: ({ center, zoom }) => {
        if (!this.gmap) return;
        if (center) this.gmap.panTo({ lat: center[1], lng: center[0] });
        if (zoom !== undefined) this.gmap.setZoom(zoom);
      },
      getBounds: () => {
        const b = this.gmap?.getBounds();
        if (!b) return { getWest: () => 77.4, getEast: () => 77.8, getSouth: () => 12.8, getNorth: () => 13.15 };
        const ne = b.getNorthEast();
        const sw = b.getSouthWest();
        return { getWest: () => sw.lng(), getEast: () => ne.lng(), getSouth: () => sw.lat(), getNorth: () => ne.lat() };
      },
      fitBounds: (bounds) => {
        if (!this.gmap || !window.google?.maps) return;
        const gb = new window.google.maps.LatLngBounds(
          { lat: bounds[0][1], lng: bounds[0][0] },
          { lat: bounds[1][1], lng: bounds[1][0] }
        );
        this.gmap.fitBounds(gb, 60);
      }
    };
  }

  async init() {
    const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
    const mapId = import.meta.env.VITE_GOOGLE_MAP_ID || '';

    if (!apiKey) {
      console.warn('[GoogleMapAdapter] VITE_GOOGLE_MAPS_API_KEY missing; falling back to MapLibre.');
      throw new Error('MISSING_GOOGLE_KEY');
    }
    if (!mapId) {
      console.warn('[GoogleMapAdapter] VITE_GOOGLE_MAP_ID missing; using Google Maps raster mode.');
    }

    let authFailed = false;
    let detectedErrorCode = '';
    let detectedPlainMsg = '';
    const origin = typeof window !== 'undefined' ? window.location.origin : '';

    const classifyGoogleMsg = (msg) => {
      if (/OverQuotaMapError|daily quota|limit reached|Maps Demo Key/i.test(msg)) {
        return {
          code: 'OverQuotaMapError',
          plain: 'Google Maps quota reached, using backup map'
        };
      }
      if (/RefererNotAllowedMapError/i.test(msg)) {
        return {
          code: 'RefererNotAllowedMapError',
          plain: `Google Maps blocked origin ${origin} — add ${origin}/* in Google Cloud`
        };
      }
      if (/BillingNotEnabledMapError/i.test(msg)) {
        return {
          code: 'BillingNotEnabledMapError',
          plain: 'Google Maps billing not enabled, using backup map'
        };
      }
      if (/ApiNotActivatedMapError/i.test(msg)) {
        return {
          code: 'ApiNotActivatedMapError',
          plain: 'Maps JavaScript API not enabled, using backup map'
        };
      }
      if (/InvalidKeyMapError/i.test(msg)) {
        return {
          code: 'InvalidKeyMapError',
          plain: 'Google Maps API key invalid, using backup map'
        };
      }
      return null;
    };

    const recordFallback = (reason, detail = '') => {
      const code = detectedErrorCode || reason;
      const plain = detectedPlainMsg || detail || reason;
      if (typeof window !== 'undefined') {
        window.__basemapDebug = { provider: 'maplibre', reason: code, detail: plain, origin, ts: Date.now() };
      }
      console.warn(`[GoogleMapAdapter] Fallback reason=${code} (${plain}) origin=${origin}`);
      this.onFallbackRequired(code, plain);
    };

    window.gm_authFailure = () => {
      authFailed = true;
      const code = detectedErrorCode || 'gm_authFailure';
      const plain = detectedPlainMsg || `Google Maps authentication failed for ${origin}`;
      console.error(`[GoogleMapAdapter] gm_authFailure (${code}): ${plain}`);
      recordFallback(code, plain);
    };

    this._origConsoleError = console.error;
    console.error = (...args) => {
      const msg = args.map(a => String(a)).join(' ');
      const classified = classifyGoogleMsg(msg);
      if (classified) {
        detectedErrorCode = classified.code;
        detectedPlainMsg = classified.plain;
        if (typeof window !== 'undefined') {
          window.__basemapDebug = { provider: 'google', reason: classified.code, detail: classified.plain, origin, ts: Date.now() };
        }
        if (classified.code === 'RefererNotAllowedMapError') {
          console.warn(`[GoogleMapAdapter] RefererNotAllowedMapError: add "${origin}/*" to your Google Maps API key HTTP referrer restrictions in Google Cloud Console.`);
        }
      }
      return this._origConsoleError.apply(console, args);
    };

    const loadWithTimeout = Promise.race([
      (async () => {
        setOptions({ key: apiKey, v: 'weekly' });
        const { Map } = await importLibrary('maps');
        if (authFailed) throw new Error('GM_AUTH_FAILURE');
        this._MapClass = Map;
        this._mapId = mapId;
        const el = document.getElementById(this.containerId);
        const mapOpts = {
          center: { lat: 12.9716, lng: 77.5946 },
          zoom: 12.5,
          disableDefaultUI: true,
          gestureHandling: 'greedy',
          colorScheme: this.theme === 'dark' ? 'DARK' : 'LIGHT'
        };
        if (mapId) mapOpts.mapId = mapId;
        this.gmap = new Map(el, mapOpts);
        this.overlay = new GoogleMapsOverlay({
          layers: [],
          pickingRadius: 14,
          getCursor: ({ isHovering }) => (isHovering ? 'pointer' : 'grab')
        });
        this.overlay.setMap(this.gmap);

        this._tilesLoaded = false;
        this.gmap.addListener('tilesloaded', () => { this._tilesLoaded = true; });
        this._tileTimeout = setTimeout(() => {
          if (!this._tilesLoaded && !authFailed) {
            // Retry once before declaring definitive tile failure
            try { this.gmap?.setZoom(this.gmap.getZoom()); } catch {}
            this._tileRetryTimeout = setTimeout(() => {
              if (!this._tilesLoaded && !authFailed) {
                const imgs = el ? el.querySelectorAll('img[src*="maps.gstatic.com"], img[src*="maps.googleapis.com"]') : [];
                const anyLoaded = Array.from(imgs).some(im => im.complete && im.naturalWidth > 0);
                if (!anyLoaded) {
                  recordFallback('tile_timeout', 'No Google tiles loaded after 20s');
                }
              }
            }, 4000);
          }
        }, 16000);

        this._idleListener = this.gmap.addListener('idle', () => this.onViewportChange());
        this._bindGmapPicking(el);
        this.interpolator.start();
      })(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('GOOGLE_MAPS_TIMEOUT_8S')), 8000))
    ]);

    await loadWithTimeout;
  }

  renderFrame(frame) {
    this._lastFrame = frame;
    if (!this.overlay || !this.gmap) return;
    const zoom = this.gmap.getZoom() || 12;
    const features = frame?.features || frame?.geoJson?.features || [];
    const bounds = this.map.getBounds();
    const west = bounds.getWest(), east = bounds.getEast(), south = bounds.getSouth(), north = bounds.getNorth();

    const inView = [];
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      const [lng, lat] = f.geometry.coordinates;
      if (lng >= west && lng <= east && lat >= south && lat <= north) {
        inView.push(f);
      }
    }

    this.declutterStats = {
      inView: inView.length,
      drawn: inView.length,
      clustered: 0,
      hidden: this.interpolator.hiddenReasons
    };

    const layers = [];

    if (this.routePathCoords && this.routePathCoords.length >= 2) {
      layers.push(new PathLayer({
        id: 'selected-route-path',
        data: [{ path: this.routePathCoords }],
        getPath: d => d.path,
        getColor: this.routePathColor,
        getWidth: 4,
        widthMinPixels: 3
      }));
    }

    if (this.routeStops.length > 0) {
      layers.push(new ScatterplotLayer({
        id: 'selected-route-stops',
        data: this.routeStops,
        getPosition: d => [d.lng, d.lat],
        getFillColor: [255, 255, 255, 240],
        getLineColor: this.routePathColor,
        stroked: true,
        lineWidthMinPixels: 2,
        getRadius: 40,
        radiusMinPixels: 6,
        pickable: true,
        onClick: info => {
          if (info.object) {
            const s = info.object;
            this.onStopClick({ stopid: s.stopid || s.id, name: s.name || s.stopname || 'Stop', lat: s.lat, lng: s.lng });
          }
        }
      }));
    }

    const handleBusPick = (info) => {
      if (!info?.object) return;
      const pickedIds = [];
      const seen = new Set();
      try {
        if (this.overlay && Number.isFinite(info.x) && Number.isFinite(info.y)) {
          const hits = this.overlay.pickMultipleObjects({
            x: info.x,
            y: info.y,
            radius: 14,
            layerIds: ['bus-dots', 'bus-badges', 'bus-pills']
          }) || [];
          for (const h of hits) {
            const bid = h?.object?.properties?.id;
            if (bid != null && !seen.has(bid)) {
              seen.add(bid);
              pickedIds.push(bid);
            }
          }
        }
      } catch {}
      const fallbackId = info.object?.properties?.id;
      if (fallbackId != null && !seen.has(fallbackId)) pickedIds.push(fallbackId);

      const metas = pickedIds.map(id => this.activeBusMetadata.get(id)).filter(Boolean);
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
    };

    if (zoom < 9.5) {
      layers.push(new ScatterplotLayer({
        id: 'bus-dots',
        data: inView,
        getPosition: d => d.geometry.coordinates,
        getFillColor: d => {
          const rgb = TYPE_COLORS[d.properties.serviceClass || d.properties.typeClass] || TYPE_COLORS.standard;
          const alpha = Math.round((d.properties.opacity ?? 1) * 235);
          return [rgb[0], rgb[1], rgb[2], alpha];
        },
        getRadius: 35,
        radiusMinPixels: 5,
        radiusMaxPixels: 8,
        pickable: true,
        onClick: handleBusPick
      }));
    } else {
      const getSuffix = (p) => {
        if (p.isSelected) return '_selected';
        if (p.isStale5m) return '_stale';
        if (p.isStopped) return '_stopped';
        return '';
      };

      // Pre-populate atlas synchronously and sort so selected/route-match buses render on top
      inView.sort((a, b) => (a.properties.isSelected ? 1 : 0) - (b.properties.isSelected ? 1 : 0));
      const scale = 256 * Math.pow(2, zoom);
      const pillCandidates = [];
      for (let i = 0; i < inView.length; i++) {
        const feat = inView[i];
        const p = feat.properties;
        const suf = getSuffix(p);
        const sc = p.serviceClass || p.typeClass || 'standard';
        p._badgeKey = this.atlas.ensureBadge(sc, this.theme, suf);
        const baseLabel = deriveShortRoute(p.route || '');
        const pillLabel = p.isStale5m && p.ageMin >= 5 ? `${baseLabel} · ${p.ageMin}m` : baseLabel;
        p._pillKey = this.atlas.ensurePill(pillLabel, sc, this.theme, suf);
        const [lng, lat] = feat.geometry.coordinates;
        const px = ((lng + 180) / 360) * scale;
        const sinLat = Math.sin(lat * Math.PI / 180);
        const py = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
        const m = this.atlas.mapping[p._pillKey];
        const pillW = m ? (m.width / (m.height || 44)) * 22 : 44;
        const isStale = Boolean(p.isStale5m);
        const priority = p.isSelected ? 3 : (!isStale && !p.isStopped ? 2 : (!isStale ? 1 : 0));
        pillCandidates.push({ feat, px, py, pillW, priority });
      }

      // Exact screen-space pill-vs-pill collision filter (selected > moving > stopped > stale)
      // Every bus without a genuine overlapping pill rectangle shows its pill at all zooms >= 9.5
      pillCandidates.sort((a, b) => b.priority - a.priority);
      const pillsInView = [];
      const grid = new Map();
      const CELL = 32;
      for (let i = 0; i < pillCandidates.length; i++) {
        const c = pillCandidates[i];
        const x1 = c.px + 16;
        const x2 = x1 + c.pillW;
        const y1 = c.py - 11;
        const y2 = c.py + 11;
        const gx1 = Math.floor(x1 / CELL), gx2 = Math.floor(x2 / CELL);
        const gy1 = Math.floor(y1 / CELL), gy2 = Math.floor(y2 / CELL);
        let collides = false;
        if (!c.feat.properties.isSelected) {
          for (let gx = gx1; gx <= gx2 && !collides; gx++) {
            for (let gy = gy1; gy <= gy2 && !collides; gy++) {
              const bucket = grid.get((gx << 16) ^ gy);
              if (!bucket) continue;
              for (let k = 0; k < bucket.length; k++) {
                const b = bucket[k];
                if (x1 < b[2] && x2 > b[0] && y1 < b[3] && y2 > b[1]) {
                  collides = true;
                  break;
                }
              }
            }
          }
        }
        if (collides) continue;
        pillsInView.push(c.feat);
        const box = [x1, y1, x2, y2];
        for (let gx = gx1; gx <= gx2; gx++) {
          for (let gy = gy1; gy <= gy2; gy++) {
            const key = (gx << 16) ^ gy;
            let bucket = grid.get(key);
            if (!bucket) { bucket = []; grid.set(key, bucket); }
            bucket.push(box);
          }
        }
      }

      layers.push(new IconLayer({
        id: 'bus-badges',
        data: inView,
        iconAtlas: this.atlas.canvas,
        iconMapping: this.atlas.mapping,
        getPosition: d => d.geometry.coordinates,
        getIcon: d => d.properties._badgeKey,
        sizeUnits: 'pixels',
        getSize: d => d.properties.isSelected ? 34 : 28,
        getAngle: d => d.properties.isStopped ? 0 : -(d.properties.heading || 0),
        updateTriggers: { iconAtlas: this.atlas.version },
        pickable: true,
        onClick: handleBusPick
      }));

      layers.push(new IconLayer({
        id: 'bus-pills',
        data: pillsInView,
        iconAtlas: this.atlas.canvas,
        iconMapping: this.atlas.mapping,
        getPosition: d => d.geometry.coordinates,
        getIcon: d => d.properties._pillKey,
        sizeUnits: 'pixels',
        getSize: 22,
        getPixelOffset: [18, 0],
        updateTriggers: { iconAtlas: this.atlas.version },
        pickable: true,
        onClick: handleBusPick
      }));
    }

    this.overlay.setProps({ layers });
  }

  getBBoxString() {
    const b = this.map.getBounds();
    return `${b.getWest().toFixed(4)},${b.getSouth().toFixed(4)},${b.getEast().toFixed(4)},${b.getNorth().toFixed(4)}`;
  }

  zoomIn() { if (this.gmap) this.gmap.setZoom((this.gmap.getZoom() || 12) + 1); }
  zoomOut() { if (this.gmap) this.gmap.setZoom((this.gmap.getZoom() || 12) - 1); }
  recenter() { if (this.gmap) { this.gmap.setCenter({ lat: 12.9716, lng: 77.5946 }); this.gmap.setZoom(12.5); } }
  setLanguage() {}
  setFollowingBus(flag) { this.isFollowingBus = Boolean(flag); }
  selectRoute(routeNo, routeParentId = null, busIds = []) {
    this.setSelectedRoute(routeNo, routeParentId);
    if (Array.isArray(busIds) && this.interpolator?.setSelectedRouteBusIds) {
      this.interpolator.setSelectedRouteBusIds(busIds);
    }
  }
  _bindGmapPicking(el) {
    if (!this.gmap) return;
    const getXY = (ev) => {
      if (ev?.pixel && Number.isFinite(ev.pixel.x) && Number.isFinite(ev.pixel.y)) {
        return { x: ev.pixel.x, y: ev.pixel.y };
      }
      const de = ev?.domEvent;
      if (de && el) {
        const r = el.getBoundingClientRect();
        const cx = de.clientX ?? de.changedTouches?.[0]?.clientX;
        const cy = de.clientY ?? de.changedTouches?.[0]?.clientY;
        if (Number.isFinite(cx) && Number.isFinite(cy)) return { x: cx - r.left, y: cy - r.top };
      }
      return null;
    };

    this.gmap.addListener('click', (ev) => {
      if (!this.overlay) return;
      const pt = getXY(ev);
      if (!pt) return;
      const hits = this.overlay.pickMultipleObjects({
        x: pt.x,
        y: pt.y,
        radius: 14,
        layerIds: ['bus-dots', 'bus-badges', 'bus-pills', 'selected-route-stops']
      }) || [];
      const busIds = [];
      const seen = new Set();
      let stopHit = null;
      for (const h of hits) {
        if (h?.layer?.id === 'selected-route-stops') {
          if (!stopHit && h.object) stopHit = h.object;
          continue;
        }
        const bid = h?.object?.properties?.id;
        if (bid != null && !seen.has(bid)) {
          seen.add(bid);
          busIds.push(bid);
        }
      }
      if (busIds.length > 0) {
        const metas = busIds.map(id => this.activeBusMetadata.get(id)).filter(Boolean);
        if (metas.length > 0) {
          metas.sort((a, b) => {
            const sa = a.id === this.selectedBusId ? 2 : (a.speedMs > 0.5 ? 1 : 0);
            const sb = b.id === this.selectedBusId ? 2 : (b.speedMs > 0.5 ? 1 : 0);
            if (sb !== sa) return sb - sa;
            return (b.fixTs || 0) - (a.fixTs || 0);
          });
          const primary = { ...metas[0], overlappingBuses: metas.slice(1) };
          this.selectBus(primary.id);
          this.onBusClick(primary);
          return;
        }
      }
      if (stopHit) {
        this.onStopClick({ stopid: stopHit.stopid || stopHit.id, name: stopHit.name || stopHit.stopname || 'Stop', lat: stopHit.lat, lng: stopHit.lng });
      }
    });

    this.gmap.addListener('mousemove', (ev) => {
      if (!this.overlay) return;
      const pt = getXY(ev);
      if (!pt) return;
      const hit = this.overlay.pickObject({
        x: pt.x,
        y: pt.y,
        radius: 12,
        layerIds: ['bus-dots', 'bus-badges', 'bus-pills', 'selected-route-stops']
      });
      this.gmap.setOptions({ draggableCursor: hit ? 'pointer' : null });
    });
  }

  setTheme(theme) {
    if (this.theme === theme) return;
    this.theme = theme;
    if (!this.gmap || !this._MapClass) return;

    const center = this.gmap.getCenter();
    const zoom = this.gmap.getZoom();
    const heading = this.gmap.getHeading();
    const tilt = this.gmap.getTilt();

    if (this._idleListener && window.google?.maps?.event) {
      window.google.maps.event.removeListener(this._idleListener);
      this._idleListener = null;
    }
    if (this.overlay) {
      this.overlay.setMap(null);
      if (typeof this.overlay.finalize === 'function') this.overlay.finalize();
      this.overlay = null;
    }

    const el = document.getElementById(this.containerId);
    const mapOpts = {
      center,
      zoom,
      heading,
      tilt,
      disableDefaultUI: true,
      gestureHandling: 'greedy',
      colorScheme: theme === 'dark' ? 'DARK' : 'LIGHT'
    };
    if (this._mapId) mapOpts.mapId = this._mapId;

    this.gmap = new this._MapClass(el, mapOpts);
    this._idleListener = this.gmap.addListener('idle', () => this.onViewportChange());
    this.overlay = new GoogleMapsOverlay({
      layers: [],
      pickingRadius: 14,
      getCursor: ({ isHovering }) => (isHovering ? 'pointer' : 'grab')
    });
    this.overlay.setMap(this.gmap);
    this._bindGmapPicking(el);

    clearSpriteCaches();
    this.atlas.clear();
    if (this._lastFrame) this.renderFrame(this._lastFrame);
  }
  getDeclutterStats() { return this.declutterStats; }

  updateBuses(busesArray, filter = 'all', dropped = [], serverTs = null, isCached = false, isPartial = false) {
    this.activeFilter = filter;
    this.interpolator.setFilter(filter);
    this.interpolator.updateTelemetry(busesArray, dropped, serverTs, isCached, isPartial);
    if (!isPartial) this.activeBusMetadata.clear();
    if (Array.isArray(dropped)) for (const id of dropped) this.activeBusMetadata.delete(id);
    if (Array.isArray(busesArray)) {
      for (const b of busesArray) {
        this.activeBusMetadata.set(b[0], {
          id: b[0], plate: b[1], route: b[2], lat: b[3], lng: b[4],
          heading: b[5], speed: b[6], typeCode: b[7], nextStop: b[8], eta: b[9],
          ageSec: b[10], isOffRoute: b[11] === 1, isExpress: b[13] === 1,
          routeParentId: b[14], direction: b[15], s: b[16], speedMs: b[17],
          fixTs: b[18], isSnapped: b[19] === 1, typeClass: b[20], subFamily: b[21]
        });
      }
    }
  }

  showRoutePath(routeNo, points, stops = [], hexColor = '#2F5FD0') {
    this.routePathCoords = Array.isArray(points) ? points.map(p => [p[1], p[0]]) : null;
    this.routeStops = Array.isArray(stops) ? stops : [];
    const n = parseInt(hexColor.replace('#', ''), 16);
    if (!isNaN(n)) this.routePathColor = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  clearRoutePath() {
    this.routePathCoords = null;
    this.routeStops = [];
  }

  selectBus(id) {
    this.selectedBusId = id;
    this.interpolator.setSelectedBus(id, this.selectedRouteNo);
  }

  setSelectedRoute(routeNo, routeParentId = null) {
    this.selectedRouteNo = routeNo;
    this.interpolator.setSelectedRoute(routeNo, routeParentId);
  }

  setSubFilter(sf) {
    this.interpolator.setSubFilter(sf);
  }

  destroy() {
    this.interpolator.stop();
    if (this._tileTimeout) { clearTimeout(this._tileTimeout); this._tileTimeout = null; }
    if (this._tileRetryTimeout) { clearTimeout(this._tileRetryTimeout); this._tileRetryTimeout = null; }
    if (this._origConsoleError) { console.error = this._origConsoleError; this._origConsoleError = null; }
    if (this.overlay) { this.overlay.setMap(null); this.overlay = null; }
  }
}
