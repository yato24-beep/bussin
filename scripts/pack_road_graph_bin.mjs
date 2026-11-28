import fs from 'fs';
import path from 'path';

const JSON_PATH = path.resolve('backend/data/bengaluru_roads.json');
const SERVICE_PATH = path.resolve('backend/data/bengaluru_service_roads.json');
const BIN_PATH = path.resolve('backend/data/bengaluru_roads.bin');
const GRID_STEP = 0.002;

const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * (Math.PI / 180));
function distM(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  return Math.hypot(dx, dy);
}

console.log('[PackBin] Fetching terminal/depot service roads...');
try {
  const q = '[out:json][timeout:60];way["highway"="service"]["service"!~"parking_aisle|driveway"](12.75,77.35,13.20,77.85);out geom;';
  const r = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json', 'User-Agent': 'bussin/1.0' },
    body: 'data=' + encodeURIComponent(q)
  });
  if (r.ok) {
    fs.writeFileSync(SERVICE_PATH, await r.text());
    console.log('[PackBin] Saved service roads:', (fs.statSync(SERVICE_PATH).size / 1048576).toFixed(1), 'MB');
  }
} catch (e) {
  console.warn('[PackBin] Service road fetch skipped:', e.message);
}

console.log('[PackBin] Reading bengaluru_roads.json...');
const raw = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));
const vertices = raw.vertices; // [[lat, lng], ...]
const edges = raw.edges;       // [[u, v, lenM, rank, coords], ...]

// Optionally merge service roads (bus bays, terminal loops, depot access)
if (fs.existsSync(SERVICE_PATH)) {
  const sData = JSON.parse(fs.readFileSync(SERVICE_PATH, 'utf8'));
  const sWays = (sData.elements || []).filter(e => e.type === 'way' && Array.isArray(e.geometry) && e.geometry.length >= 2);
  console.log(`[PackBin] Merging ${sWays.length} service ways...`);
  const ptToVid = new Map();
  for (let i = 0; i < vertices.length; i++) {
    const k = `${Math.round(vertices[i][0] * 1e6)},${Math.round(vertices[i][1] * 1e6)}`;
    ptToVid.set(k, i);
  }
  const getVid = (lat, lon) => {
    const k = `${Math.round(lat * 1e6)},${Math.round(lon * 1e6)}`;
    let vid = ptToVid.get(k);
    if (vid === undefined) {
      vid = vertices.length;
      vertices.push([Number(lat.toFixed(6)), Number(lon.toFixed(6))]);
      ptToVid.set(k, vid);
    }
    return vid;
  };
  for (const w of sWays) {
    const g = w.geometry;
    const u = getVid(g[0].lat, g[0].lon);
    const v = getVid(g[g.length - 1].lat, g[g.length - 1].lon);
    const coords = [];
    let lenM = 0;
    for (let i = 0; i < g.length; i++) {
      const la = Number(g[i].lat.toFixed(6));
      const ln = Number(g[i].lon.toFixed(6));
      if (i > 0) lenM += distM(coords[i - 1][0], coords[i - 1][1], la, ln);
      coords.push([la, ln]);
    }
    if (lenM >= 1) {
      const ow = w.tags?.oneway;
      const rank = 5; // service road rank
      if (ow !== '-1') edges.push([u, v, Math.round(lenM), rank, coords]);
      if (ow !== 'yes' && ow !== '1' && ow !== 'true') edges.push([v, u, Math.round(lenM), rank, [...coords].reverse()]);
    }
  }
}

const V = vertices.length;
const E = edges.length;

// Build CSR adjacency list sorted by u
const outDeg = new Int32Array(V);
for (let e = 0; e < E; e++) {
  outDeg[edges[e][0]]++;
}
const adjHead = new Int32Array(V + 1);
for (let i = 0; i < V; i++) {
  adjHead[i + 1] = adjHead[i] + outDeg[i];
}
const adjWrite = new Int32Array(V);
const adjEdges = new Int32Array(E);
for (let e = 0; e < E; e++) {
  const u = edges[e][0];
  adjEdges[adjHead[u] + adjWrite[u]++] = e;
}

// Count total coord pairs & build grid CSR
let totalCoords = 0;
const gridBuckets = new Map();
for (let e = 0; e < E; e++) {
  const coords = edges[e][4];
  totalCoords += coords.length;
  let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
  for (let k = 0; k < coords.length; k++) {
    const la = coords[k][0];
    const ln = coords[k][1];
    if (la < minLat) minLat = la;
    if (la > maxLat) maxLat = la;
    if (ln < minLng) minLng = ln;
    if (ln > maxLng) maxLng = ln;
  }
  const x0 = Math.floor(minLng / GRID_STEP);
  const x1 = Math.floor(maxLng / GRID_STEP);
  const y0 = Math.floor(minLat / GRID_STEP);
  const y1 = Math.floor(maxLat / GRID_STEP);
  for (let gx = x0; gx <= x1; gx++) {
    for (let gy = y0; gy <= y1; gy++) {
      const key = (gx + 50000) * 100000 + (gy + 50000);
      let list = gridBuckets.get(key);
      if (!list) {
        list = [];
        gridBuckets.set(key, list);
      }
      list.push(e);
    }
  }
}

const G = gridBuckets.size;
let totalGridEntries = 0;
for (const list of gridBuckets.values()) totalGridEntries += list.length;

const gridKeys = new Float64Array(G);
const gridHead = new Int32Array(G + 1);
const gridEdges = new Int32Array(totalGridEntries);
let gi = 0;
let gOff = 0;
for (const [k, list] of gridBuckets.entries()) {
  gridKeys[gi] = k;
  gridHead[gi] = gOff;
  for (let i = 0; i < list.length; i++) {
    gridEdges[gOff++] = list[i];
  }
  gi++;
}
gridHead[G] = gOff;

// Pack all arrays into binary file
// Header: 8 x Int32 = 32 bytes: [magic=0x42475244, version=1, V, E, totalCoords, G, totalGridEntries, 0]
const header = new Int32Array([0x42475244, 1, V, E, totalCoords, G, totalGridEntries, 0]);
const vertexLat = new Float32Array(V);
const vertexLng = new Float32Array(V);
for (let i = 0; i < V; i++) {
  vertexLat[i] = vertices[i][0];
  vertexLng[i] = vertices[i][1];
}

const edgeU = new Int32Array(E);
const edgeV = new Int32Array(E);
const edgeLenM = new Uint16Array(E);
const edgeRank = new Uint8Array(E);
const edgeCoordOffset = new Int32Array(E + 1);
const allCoords = new Float32Array(totalCoords * 2);

let cOff = 0;
for (let e = 0; e < E; e++) {
  const [u, v, lenM, rank, coords] = edges[e];
  edgeU[e] = u;
  edgeV[e] = v;
  edgeLenM[e] = Math.min(65535, Math.max(1, lenM));
  edgeRank[e] = rank;
  edgeCoordOffset[e] = cOff;
  for (let k = 0; k < coords.length; k++) {
    allCoords[cOff * 2] = coords[k][0];
    allCoords[cOff * 2 + 1] = coords[k][1];
    cOff++;
  }
}
edgeCoordOffset[E] = cOff;

// Align byte lengths to 8-byte boundaries for zero-copy typed array views
const align8 = (n) => (n + 7) & ~7;
const chunks = [
  Buffer.from(header.buffer),
  Buffer.from(vertexLat.buffer),
  Buffer.from(vertexLng.buffer),
  Buffer.from(adjHead.buffer),
  Buffer.from(adjEdges.buffer),
  Buffer.from(edgeU.buffer),
  Buffer.from(edgeV.buffer),
  Buffer.from(edgeLenM.buffer),
  Buffer.from(edgeRank.buffer),
  Buffer.from(edgeCoordOffset.buffer),
  Buffer.from(allCoords.buffer),
  Buffer.from(gridKeys.buffer),
  Buffer.from(gridHead.buffer),
  Buffer.from(gridEdges.buffer)
];

const paddedChunks = chunks.map(buf => {
  const pad = align8(buf.length) - buf.length;
  return pad > 0 ? Buffer.concat([buf, Buffer.alloc(pad)]) : buf;
});

const outBuf = Buffer.concat(paddedChunks);
fs.writeFileSync(BIN_PATH, outBuf);
console.log(`[PackBin] Wrote ${BIN_PATH} (${(outBuf.length / 1048576).toFixed(1)} MB) | V=${V} E=${E} coords=${totalCoords} gridCells=${G}`);
