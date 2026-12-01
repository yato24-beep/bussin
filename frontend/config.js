// Host-agnostic API resolver
// Priority:
// 1. Runtime window.BMTC_API_URL (set via public/runtime-config.js)
// 2. Build-time import.meta.env.VITE_API_URL
// 3. Current host on port 3001 (e.g. localhost:3001 or 192.168.1.7:3001)

function resolveApiBaseUrl() {
  if (typeof window !== 'undefined' && window.BMTC_API_URL) {
    return window.BMTC_API_URL.replace(/\/$/, '');
  }

  if (import.meta.env?.VITE_API_URL) {
    return import.meta.env.VITE_API_URL.replace(/\/$/, '');
  }

  if (typeof window !== 'undefined' && window.location) {
    if (window.location.port === '5173') {
      return ''; // Use Vite dev proxy (/api -> :3001, /health -> :3001)
    }
    if (window.location.protocol === 'http:') {
      const hostname = window.location.hostname;
      return `http://${hostname}:3001`;
    }
    console.warn('[config] VITE_API_URL / window.BMTC_API_URL is not configured on HTTPS; falling back to same-origin.');
    return '';
  }

  return 'http://localhost:3001';
}

export const API_BASE_URL = resolveApiBaseUrl();

// Basemap configuration: CARTO via backend proxy by default; OpenFreeMap opt-in fallback
export const MAP_CONFIG = {
  provider: 'carto',
  cartoStyleUrl: (theme) => `${API_BASE_URL}/api/map/carto/style.json?theme=${theme}`,
  ofmStyleUrl: (theme) => `${API_BASE_URL}/api/map/ofm/style.json?theme=${theme}`
};

export const BRAND = {
  name: 'bussin',
  tagline: "where's my bus?",
  badge: 'LIVE',
  city: 'bengaluru, in',
  center: [77.5946, 12.9716], // [lng, lat] for MapLibre
  zoom: 13
};

// City Transit Signage Meets a Paper Map Palette
export const PALETTE = {
  dark: {
    base: '#101214',
    panel: '#171A1D',
    panelElevated: '#1F2328',
    border: '#262B30',
    text: '#ECEAE4',
    textMuted: '#8D959C',
    standard: '#E9E6DF',
    ac: '#5B9BF0',
    express: '#FF7A4D',
    accent: '#FF7A4D'
  },
  light: {
    base: '#EFEBE3',
    panel: '#FAF8F3',
    panelElevated: '#FFFFFF',
    border: '#DDD7CB',
    text: '#16181B',
    textMuted: '#5B5F63',
    standard: '#1B1E22',
    ac: '#1F5FBF',
    express: '#E8542A',
    accent: '#E8542A'
  }
};

export const SERVICE_FILTERS = {
  all: { id: 'all', name: 'All' },
  standard: { id: 'standard', name: 'Standard', color: '#E9E6DF' },
  ac: { id: 'ac', name: 'AC', color: '#5B9BF0' },
  express: { id: 'express', name: 'Express', color: '#FF7A4D' }
};
