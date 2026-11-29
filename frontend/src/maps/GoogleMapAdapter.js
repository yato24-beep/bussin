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
    window.gm_authFailure = () => {
      authFailed = true;
      console.warn('[GoogleMapAdapter] gm_authFailure triggered; switching to MapLibre fallback.');
      this.onFallbackRequired('gm_authFailure');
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
        this.overlay = new GoogleMapsOverlay({ layers: [] });
        this.overlay.setMap(this.gmap);

        this._tileErrors = 0;
        this._tilesLoaded = false;
        this.gmap.addListener('tilesloaded', () => { this._tilesLoaded = true; });
        this._tileTimeout = setTimeout(() => {
          if (!this._tilesLoaded && !authFailed) {
            console.warn('[GoogleMapAdapter] Google tiles did not load within 10s; falling back.');
            this.onFallbackRequired('tile_timeout');
          }
        }, 10000);
        this._imgErrorHandler = (ev) => {
          const src = ev?.target?.src || '';
          if (ev?.target?.tagName === 'IMG' && (src.includes('maps.googleapis.com') || src.includes('maps.gstatic.com'))) {
            this._tileErrors++;
            if (this._tileErrors >= 3) {
              console.warn('[GoogleMapAdapter] Google tile load errors; falling back.');
              this.onFallbackRequired('tile_load_error');
            }
          }
        };
        el.addEventListener('error', this._imgErrorHandler, true);

        this._idleListener = this.gmap.addListener('idle', () => this.onViewportChange());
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
        radiusMinPixels: 4,
        pickable: true,
        onClick: info => { if (info.object) this.onStopClick(info.object); }
      }));
    }

    if (zoom < 11) {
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
        radiusMinPixels: 4,
        radiusMaxPixels: 7,
        pickable: true,
        onClick: info => {
          const id = info.object?.properties?.id;
          const meta = id ? this.activeBusMetadata.get(id) : null;
          if (meta) this.onBusClick(meta);
        }
      }));
    } else {
      const getSuffix = (p) => {
        if (p.isSelected) return '_selected';
        if ((p.opacity ?? 1) < 0.7) return '_dimmed';
        if (p.isStopped) return '_stopped';
        return '';
      };

      // Pre-populate atlas synchronously for all in-view buses
      const scale = 256 * Math.pow(2, zoom);
      const pillCandidates = [];
      for (let i = 0; i < inView.length; i++) {
        const feat = inView[i];
        const p = feat.properties;
        const suf = getSuffix(p);
        const sc = p.serviceClass || p.typeClass || 'standard';
        p._badgeKey = this.atlas.ensureBadge(sc, this.theme, suf);
        p._pillKey = this.atlas.ensurePill(deriveShortRoute(p.route || ''), sc, this.theme, suf);
        const [lng, lat] = feat.geometry.coordinates;
        const px = ((lng + 180) / 360) * scale;
        const sinLat = Math.sin(lat * Math.PI / 180);
        const py = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
        const m = this.atlas.mapping[p._pillKey];
        const pillW = m ? (m.width / (m.height || 44)) * 22 : 44;
        const priority = p.isSelected ? 2 : (p.isStopped ? 0 : 1);
        pillCandidates.push({ feat, px, py, pillW, priority });
      }

      // Fast JS screen-space decluttering for pills (selected > moving > stopped, no +N merging)
      pillCandidates.sort((a, b) => b.priority - a.priority);
      const pillsInView = [];
      const grid = new Map();
      const CELL = 32;
      for (let i = 0; i < pillCandidates.length; i++) {
        const c = pillCandidates[i];
        const x1 = c.px + 16;
        const x2 = x1 + c.pillW + 4;
        const y1 = c.py - 12;
        const y2 = c.py + 12;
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
        onClick: info => {
          const id = info.object?.properties?.id;
          const meta = id ? this.activeBusMetadata.get(id) : null;
          if (meta) this.onBusClick(meta);
        }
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
        onClick: info => {
          const id = info.object?.properties?.id;
          const meta = id ? this.activeBusMetadata.get(id) : null;
          if (meta) this.onBusClick(meta);
        }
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
    this.overlay = new GoogleMapsOverlay({ layers: [] });
    this.overlay.setMap(this.gmap);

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
    if (this._imgErrorHandler) {
      const el = document.getElementById(this.containerId);
      if (el) el.removeEventListener('error', this._imgErrorHandler, true);
      this._imgErrorHandler = null;
    }
    if (this.overlay) { this.overlay.setMap(null); this.overlay = null; }
  }
}
