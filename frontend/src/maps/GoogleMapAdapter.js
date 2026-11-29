import { setOptions, importLibrary } from '@googlemaps/js-api-loader';
import { GoogleMapsOverlay } from '@deck.gl/google-maps';
import { IconLayer, PathLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import { CollisionFilterExtension } from '@deck.gl/extensions';
import { BusInterpolator, deriveShortRoute } from '../busInterpolator.js';

const ARROW_SVG = encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
  '<path d="M16 3 L26 27 L16 21 L6 27 Z" fill="#ffffff" stroke="#111827" stroke-width="2"/>' +
  '</svg>'
);
const ARROW_ICON_URL = `data:image/svg+xml;charset=utf-8,${ARROW_SVG}`;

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

        this.gmap.addListener('idle', () => this.onViewportChange());
        this.interpolator.start();
      })(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('GOOGLE_MAPS_TIMEOUT_8S')), 8000))
    ]);

    await loadWithTimeout;
  }

  renderFrame(frame) {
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

    if (zoom < 13.5) {
      layers.push(new ScatterplotLayer({
        id: 'bus-dots',
        data: inView,
        getPosition: d => d.geometry.coordinates,
        getFillColor: d => {
          const rgb = TYPE_COLORS[d.properties.typeClass] || TYPE_COLORS.standard;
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
      layers.push(new IconLayer({
        id: 'bus-arrows',
        data: inView,
        getPosition: d => d.geometry.coordinates,
        getIcon: () => ({ url: ARROW_ICON_URL, width: 32, height: 32, anchorX: 16, anchorY: 16, mask: true }),
        getAngle: d => -(d.properties.heading || 0),
        getSize: 22,
        getColor: d => {
          const rgb = TYPE_COLORS[d.properties.typeClass] || TYPE_COLORS.standard;
          const alpha = Math.round((d.properties.opacity ?? 1) * 255);
          return [rgb[0], rgb[1], rgb[2], alpha];
        },
        pickable: true,
        onClick: info => {
          const id = info.object?.properties?.id;
          const meta = id ? this.activeBusMetadata.get(id) : null;
          if (meta) this.onBusClick(meta);
        }
      }));

      layers.push(new TextLayer({
        id: 'bus-pills',
        data: inView,
        getPosition: d => d.geometry.coordinates,
        getText: d => deriveShortRoute(d.properties.route || ''),
        getSize: 11,
        getColor: [255, 255, 255, 255],
        getBackgroundColor: d => {
          const rgb = TYPE_COLORS[d.properties.typeClass] || TYPE_COLORS.standard;
          const alpha = Math.round((d.properties.opacity ?? 1) * 240);
          return [rgb[0], rgb[1], rgb[2], alpha];
        },
        background: true,
        backgroundPadding: [4, 2],
        getPixelOffset: [0, -18],
        extensions: [new CollisionFilterExtension()],
        collisionGroup: 'bus-pills',
        collisionTestProps: { sizeScale: 1.2 },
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
  setTheme(theme) { this.theme = theme; }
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
    if (this.overlay) { this.overlay.setMap(null); this.overlay = null; }
  }
}
