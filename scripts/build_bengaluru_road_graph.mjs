import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { Readable } from 'stream';

const require = createRequire(path.resolve('backend/package.json'));
const parseOSM = require('osm-pbf-parser');

const PBF_URL = 'https://download.geofabrik.de/asia/india/southern-zone-latest.osm.pbf';
const PBF_PATH = path.resolve('backend/data/southern-zone-latest.osm.pbf');
const OUT_PATH = path.resolve('backend/data/bengaluru_roads.json');

// Bengaluru bounding box with margin (~50km x 55km)
const BBOX = {
  minLat: 12.75,
  maxLat: 13.20,
  minLng: 77.35,
  maxLng: 77.85
};

const DRIVABLE_HIGHWAYS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'service', 'busway',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
  'living_street'
]);

const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * (Math.PI / 180));

function distM(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  return Math.hypot(dx, dy);
}

async function downloadPbf() {
  if (fs.existsSync(PBF_PATH) && fs.statSync(PBF_PATH).size > 400_000_000) {
    console.log('[RoadGraph] Using existing PBF:', PBF_PATH);
    return;
  }
  console.log('[RoadGraph] Downloading Geofabrik southern-zone-latest.osm.pbf...');
  const res = await fetch(PBF_URL);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const fileStream = fs.createWriteStream(PBF_PATH);
  await new Promise((resolve, reject) => {
    Readable.fromWeb(res.body).pipe(fileStream);
    fileStream.on('finish', resolve);
    fileStream.on('error', reject);
  });
  console.log('[RoadGraph] Download complete:', (fs.statSync(PBF_PATH).size / 1048576).toFixed(1), 'MB');
}

async function extractGraph() {
  const t0 = Date.now();
  // Store coordinates in Int32 (scaled by 1e6) keyed by BigInt/string? Numeric OSM IDs fit in Number (< 2^53).
  const nodeCoords = new Map(); // osmNodeId -> packed BigInt or [latE6, lngE6]? Use two arrays via index!
  const lats = [];
  const lngs = [];
  const ways = [];

  await new Promise((resolve, reject) => {
    const parser = parseOSM();
    fs.createReadStream(PBF_PATH)
      .pipe(parser)
      .on('data', (items) => {
        for (const item of items) {
          if (item.type === 'node') {
            if (
              item.lat >= BBOX.minLat && item.lat <= BBOX.maxLat &&
              item.lon >= BBOX.minLng && item.lon <= BBOX.maxLng
            ) {
              const idx = lats.length;
              lats.push(Math.round(item.lat * 1e6));
              lngs.push(Math.round(item.lon * 1e6));
              nodeCoords.set(item.id, idx);
            }
          } else if (item.type === 'way' && item.tags && DRIVABLE_HIGHWAYS.has(item.tags.highway)) {
            if (!Array.isArray(item.refs) || item.refs.length < 2) continue;
            // Filter refs to nodes inside bbox
            const refs = [];
            for (const r of item.refs) {
              if (nodeCoords.has(r)) refs.push(nodeCoords.get(r));
            }
            if (refs.length >= 2) {
              const hw = item.tags.highway;
              const ow = item.tags.oneway;
              const isRoundabout = item.tags.junction === 'roundabout';
              let oneway = 0; // 0 = both, 1 = forward, -1 = reverse
              if (ow === 'yes' || ow === '1' || ow === 'true' || isRoundabout || hw === 'motorway') oneway = 1;
              else if (ow === '-1') oneway = -1;
              ways.push({ refs, oneway, hw });
            }
          }
        }
      })
      .on('end', resolve)
      .on('error', reject);
  });

  console.log(`[RoadGraph] Parsed ${lats.length} nodes in bbox, ${ways.length} drivable ways in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  nodeCoords.clear();

  // Compute node degree across ways to contract degree-2 chain nodes
  const deg = new Uint16Array(lats.length);
  for (const w of ways) {
    deg[w.refs[0]] += 2; // force endpoints as vertices
    deg[w.refs[w.refs.length - 1]] += 2;
    for (let i = 1; i < w.refs.length - 1; i++) {
      deg[w.refs[i]] += 1;
    }
  }

  // Assign vertex IDs to nodes with deg >= 2 (intersections or way endpoints)
  const nodeToVertex = new Int32Array(lats.length).fill(-1);
  const vertices = []; // [lat, lng]
  const getVertex = (nIdx) => {
    let vid = nodeToVertex[nIdx];
    if (vid === -1) {
      vid = vertices.length;
      nodeToVertex[nIdx] = vid;
      vertices.push([Number((lats[nIdx] / 1e6).toFixed(6)), Number((lngs[nIdx] / 1e6).toFixed(6))]);
    }
    return vid;
  };

  // Build contracted directed edges: [u, v, lenM, hwCode, flatCoords...]
  // hwCode: 0=motorway/trunk, 1=primary, 2=secondary, 3=tertiary, 4=unclassified/residential/service
  const hwRank = (hw) => {
    if (hw.startsWith('motorway') || hw.startsWith('trunk')) return 0;
    if (hw.startsWith('primary')) return 1;
    if (hw.startsWith('secondary')) return 2;
    if (hw.startsWith('tertiary') || hw === 'busway') return 3;
    return 4;
  };

  const edges = [];
  for (const w of ways) {
    const r = w.refs;
    const rank = hwRank(w.hw);
    let segStart = 0;
    for (let i = 1; i < r.length; i++) {
      if (deg[r[i]] >= 2 || i === r.length - 1) {
        const u = getVertex(r[segStart]);
        const v = getVertex(r[i]);
        if (u !== v || i - segStart >= 2) {
          const coords = [];
          let lenM = 0;
          for (let k = segStart; k <= i; k++) {
            const la = Number((lats[r[k]] / 1e6).toFixed(6));
            const ln = Number((lngs[r[k]] / 1e6).toFixed(6));
            if (coords.length > 0) {
              const prev = coords[coords.length - 1];
              lenM += distM(prev[0], prev[1], la, ln);
            }
            coords.push([la, ln]);
          }
          if (lenM >= 1) {
            if (w.oneway >= 0) {
              edges.push([u, v, Math.round(lenM), rank, coords]);
            }
            if (w.oneway <= 0) {
              edges.push([v, u, Math.round(lenM), rank, [...coords].reverse()]);
            }
          }
        }
        segStart = i;
      }
    }
  }

  const out = {
    source: 'Geofabrik southern-zone-latest.osm.pbf',
    bbox: BBOX,
    extractedAt: new Date().toISOString(),
    vertexCount: vertices.length,
    edgeCount: edges.length,
    vertices,
    edges
  };

  fs.writeFileSync(OUT_PATH, JSON.stringify(out));
  const outMB = (fs.statSync(OUT_PATH).size / 1048576).toFixed(1);
  console.log(`[RoadGraph] Wrote ${OUT_PATH} (${outMB} MB) | vertices=${vertices.length} directedEdges=${edges.length}`);

  // Clean up raw 534MB PBF
  if (fs.existsSync(PBF_PATH)) {
    fs.unlinkSync(PBF_PATH);
    console.log('[RoadGraph] Removed temporary PBF file.');
  }
}

await downloadPbf();
await extractGraph();
