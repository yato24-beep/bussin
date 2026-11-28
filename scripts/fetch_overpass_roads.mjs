import fs from 'fs';
import path from 'path';

const OUT_PATH = path.resolve('backend/data/bengaluru_roads.json');
const BBOX = { minLat: 12.75, maxLat: 13.20, minLng: 77.35, maxLng: 77.85 };

const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * (Math.PI / 180));

function distM(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  return Math.hypot(dx, dy);
}

const hwRank = (hw = '') => {
  if (hw.startsWith('motorway') || hw.startsWith('trunk')) return 0;
  if (hw.startsWith('primary')) return 1;
  if (hw.startsWith('secondary')) return 2;
  if (hw.startsWith('tertiary') || hw === 'busway') return 3;
  return 4;
};

const query = `[out:json][timeout:90];
way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|busway|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"](${BBOX.minLat},${BBOX.minLng},${BBOX.maxLat},${BBOX.maxLng});
out geom;`;

console.log('[OverpassRoads] Querying clipped Bengaluru road network...');
const t0 = Date.now();
const res = await fetch('https://overpass-api.de/api/interpreter', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Accept': 'application/json',
    'User-Agent': 'bussin/1.0 (community transit map)'
  },
  body: 'data=' + encodeURIComponent(query)
});
if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
const data = await res.json();
const ways = (data.elements || []).filter(e => e.type === 'way' && Array.isArray(e.nodes) && Array.isArray(e.geometry) && e.nodes.length === e.geometry.length);
console.log(`[OverpassRoads] Fetched ${ways.length} ways in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// Count node degree across ways to contract degree-2 nodes
const deg = new Map();
for (const w of ways) {
  const n = w.nodes.length;
  if (n < 2) continue;
  deg.set(w.nodes[0], (deg.get(w.nodes[0]) || 0) + 2);
  deg.set(w.nodes[n - 1], (deg.get(w.nodes[n - 1]) || 0) + 2);
  for (let i = 1; i < n - 1; i++) {
    deg.set(w.nodes[i], (deg.get(w.nodes[i]) || 0) + 1);
  }
}

const nodeToVertex = new Map();
const vertices = [];
const getVertex = (nid, lat, lon) => {
  let vid = nodeToVertex.get(nid);
  if (vid === undefined) {
    vid = vertices.length;
    nodeToVertex.set(nid, vid);
    vertices.push([Number(lat.toFixed(6)), Number(lon.toFixed(6))]);
  }
  return vid;
};

const edges = [];
for (const w of ways) {
  const hw = w.tags?.highway || 'residential';
  const ow = w.tags?.oneway;
  const isRoundabout = w.tags?.junction === 'roundabout';
  let oneway = 0;
  if (ow === 'yes' || ow === '1' || ow === 'true' || isRoundabout || hw === 'motorway') oneway = 1;
  else if (ow === '-1') oneway = -1;

  const rank = hwRank(hw);
  const nodes = w.nodes;
  const geom = w.geometry;
  let segStart = 0;
  for (let i = 1; i < nodes.length; i++) {
    if ((deg.get(nodes[i]) || 0) >= 2 || i === nodes.length - 1) {
      const u = getVertex(nodes[segStart], geom[segStart].lat, geom[segStart].lon);
      const v = getVertex(nodes[i], geom[i].lat, geom[i].lon);
      if (u !== v || i - segStart >= 2) {
        const coords = [];
        let lenM = 0;
        for (let k = segStart; k <= i; k++) {
          const la = Number(geom[k].lat.toFixed(6));
          const ln = Number(geom[k].lon.toFixed(6));
          if (coords.length > 0) {
            const prev = coords[coords.length - 1];
            lenM += distM(prev[0], prev[1], la, ln);
          }
          coords.push([la, ln]);
        }
        if (lenM >= 1) {
          if (oneway >= 0) edges.push([u, v, Math.round(lenM), rank, coords]);
          if (oneway <= 0) edges.push([v, u, Math.round(lenM), rank, [...coords].reverse()]);
        }
      }
      segStart = i;
    }
  }
}

const out = {
  source: 'OpenStreetMap Bengaluru Extract (Overpass API, clipped to Bengaluru bbox)',
  bbox: BBOX,
  extractedAt: new Date().toISOString(),
  vertexCount: vertices.length,
  edgeCount: edges.length,
  vertices,
  edges
};

fs.writeFileSync(OUT_PATH, JSON.stringify(out));
console.log(`[OverpassRoads] Wrote ${OUT_PATH} (${(fs.statSync(OUT_PATH).size / 1048576).toFixed(1)} MB) | vertices=${vertices.length} directedEdges=${edges.length}`);
