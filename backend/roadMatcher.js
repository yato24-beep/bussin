import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_FILE = path.join(__dirname, 'data', 'bengaluru_roads.bin');

const METERS_PER_LAT = 110574;
const METERS_PER_LNG = 111320 * Math.cos(12.97 * (Math.PI / 180));
const GRID_STEP = 0.002;

function distM(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  return Math.hypot(dx, dy);
}

function computeHeading(lat1, lng1, lat2, lng2) {
  const dy = (lat2 - lat1) * METERS_PER_LAT;
  const dx = (lng2 - lng1) * METERS_PER_LNG;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return 0;
  return (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
}

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(node) {
    const a = this.a;
    a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      const n = a.length;
      while (true) {
        let best = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && a[l].f < a[best].f) best = l;
        if (r < n && a[r].f < a[best].f) best = r;
        if (best === i) break;
        [a[i], a[best]] = [a[best], a[i]];
        i = best;
      }
    }
    return top;
  }
}

class RoadMatcher {
  constructor() {
    this.loaded = false;
    this.vertexCount = 0;
    this.edgeCount = 0;
    this.vertexLat = null;
    this.vertexLng = null;
    this.adjHead = null;
    this.adjEdges = null;
    this.edgeU = null;
    this.edgeV = null;
    this.edgeLenM = null;
    this.edgeRank = null;
    this.edgeCoordOffset = null;
    this.allCoords = null;
    this.gridHead = null;
    this.gridEdges = null;
    this.gridIndex = new Map(); // cellKey -> gridCellIdx

    // Match cache keyed by `${busId}:${prevTs}:${currTs}`
    this.matchCache = new Map();
    this.maxCacheSize = 15000;

    // Telemetry
    this.loadMs = 0;
    this.graphMemoryMB = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.stoppedSkips = 0;
    this.matchTimestamps = [];
    this.matchCpuUsWindow = [];
    this.failureReasons = {
      gap_gt_60s: 0,
      off_network: 0,
      no_path: 0,
      ambiguous_path: 0
    };
    this.totalMatched = 0;
    this.totalFailed = 0;
  }

  init() {
    if (this.loaded) return true;
    if (!fs.existsSync(BIN_FILE)) {
      console.warn('[RoadMatcher] bengaluru_roads.bin not found, road matching disabled.');
      return false;
    }
    const t0 = Date.now();
    const buf = fs.readFileSync(BIN_FILE);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const align8 = (n) => (n + 7) & ~7;

    const header = new Int32Array(ab, 0, 8);
    if (header[0] !== 0x42475244) throw new Error('Invalid bengaluru_roads.bin magic');
    const V = header[2];
    const E = header[3];
    const totalCoords = header[4];
    const G = header[5];
    const totalGridEntries = header[6];

    let off = 32;
    const take = (TypedArr, count) => {
      const view = new TypedArr(ab, off, count);
      off += align8(count * TypedArr.BYTES_PER_ELEMENT);
      return view;
    };

    this.vertexCount = V;
    this.edgeCount = E;
    this.vertexLat = take(Float32Array, V);
    this.vertexLng = take(Float32Array, V);
    this.adjHead = take(Int32Array, V + 1);
    this.adjEdges = take(Int32Array, E);
    this.edgeU = take(Int32Array, E);
    this.edgeV = take(Int32Array, E);
    this.edgeLenM = take(Uint16Array, E);
    this.edgeRank = take(Uint8Array, E);
    this.edgeCoordOffset = take(Int32Array, E + 1);
    this.allCoords = take(Float32Array, totalCoords * 2);
    const gridKeys = take(Float64Array, G);
    this.gridHead = take(Int32Array, G + 1);
    this.gridEdges = take(Int32Array, totalGridEntries);

    for (let i = 0; i < G; i++) {
      this.gridIndex.set(gridKeys[i], i);
    }

    this.loadMs = Date.now() - t0;
    this.graphMemoryMB = Number((buf.byteLength / 1048576).toFixed(1));
    this.loaded = true;
    console.log(`[RoadMatcher] Loaded binary CSR road graph: ${V} vertices, ${E} edges in ${this.loadMs}ms (${this.graphMemoryMB}MB buffer)`);
    return true;
  }

  projectOntoEdge(e, lat, lng) {
    const startPt = this.edgeCoordOffset[e];
    const endPt = this.edgeCoordOffset[e + 1];
    const nPts = endPt - startPt;
    const coords = this.allCoords;

    let bestDistSq = Infinity;
    let bestLat = lat;
    let bestLng = lng;
    let bestSeg = 0;
    let bestOffsetM = 0;
    let accM = 0;

    for (let i = 0; i < nPts - 1; i++) {
      const idxA = (startPt + i) * 2;
      const idxB = idxA + 2;
      const aLat = coords[idxA];
      const aLng = coords[idxA + 1];
      const bLat = coords[idxB];
      const bLng = coords[idxB + 1];
      const dy = (bLat - aLat) * METERS_PER_LAT;
      const dx = (bLng - aLng) * METERS_PER_LNG;
      const segLenSq = dx * dx + dy * dy;
      const segLen = Math.sqrt(segLenSq);
      if (segLenSq > 0) {
        const py = (lat - aLat) * METERS_PER_LAT;
        const px = (lng - aLng) * METERS_PER_LNG;
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / segLenSq));
        const pLat = aLat + t * (bLat - aLat);
        const pLng = aLng + t * (bLng - aLng);
        const ey = (lat - pLat) * METERS_PER_LAT;
        const ex = (lng - pLng) * METERS_PER_LNG;
        const dSq = ex * ex + ey * ey;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestLat = pLat;
          bestLng = pLng;
          bestSeg = i;
          bestOffsetM = accM + t * segLen;
        }
      }
      accM += segLen;
    }

    const pIdx = (startPt + bestSeg) * 2;
    const heading = computeHeading(coords[pIdx], coords[pIdx + 1], coords[pIdx + 2], coords[pIdx + 3]);

    return {
      edgeIdx: e,
      u: this.edgeU[e],
      v: this.edgeV[e],
      edgeLenM: this.edgeLenM[e],
      rank: this.edgeRank[e],
      perpDistM: Math.sqrt(bestDistSq),
      snapLat: bestLat,
      snapLng: bestLng,
      segIdx: bestSeg,
      offsetM: bestOffsetM,
      heading
    };
  }

  findNearestCandidates(lat, lng, radiusM = 85, limit = 6, routePriorCheck = null) {
    if (!this.loaded) return [];
    const gx = Math.floor(lng / GRID_STEP);
    const gy = Math.floor(lat / GRID_STEP);
    const seen = new Set();
    const candidates = [];

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const key = (gx + dx + 50000) * 100000 + (gy + dy + 50000);
        const gIdx = this.gridIndex.get(key);
        if (gIdx === undefined) continue;
        const gStart = this.gridHead[gIdx];
        const gEnd = this.gridHead[gIdx + 1];
        for (let i = gStart; i < gEnd; i++) {
          const e = this.gridEdges[i];
          if (seen.has(e)) continue;
          seen.add(e);
          const proj = this.projectOntoEdge(e, lat, lng);
          if (proj.perpDistM <= radiusM) {
            let cost = proj.perpDistM + proj.rank * 2.5;
            if (routePriorCheck && routePriorCheck(proj.snapLat, proj.snapLng) <= 40) {
              cost -= 35;
            }
            proj.emissionCost = cost;
            candidates.push(proj);
          }
        }
      }
    }

    candidates.sort((a, b) => a.emissionCost - b.emissionCost);
    return candidates.slice(0, limit);
  }

  runAStar(startV, targetU, maxCostM, penalizedEdges = null) {
    const tLat = this.vertexLat[targetU];
    const tLng = this.vertexLng[targetU];
    const pq = new MinHeap();
    const gScore = new Map();
    const parent = new Map();
    gScore.set(startV, 0);
    pq.push({ v: startV, g: 0, f: distM(this.vertexLat[startV], this.vertexLng[startV], tLat, tLng) });

    let expanded = 0;
    while (pq.size > 0 && expanded < 3500) {
      const cur = pq.pop();
      if (cur.v === targetU) {
        const edges = [];
        let node = targetU;
        while (node !== startV) {
          const p = parent.get(node);
          if (!p) break;
          edges.push(p.edgeIdx);
          node = p.prevV;
        }
        edges.reverse();
        return { cost: cur.g, edges };
      }
      if (cur.g > (gScore.get(cur.v) ?? Infinity)) continue;
      expanded++;

      const eStart = this.adjHead[cur.v];
      const eEnd = this.adjHead[cur.v + 1];
      for (let i = eStart; i < eEnd; i++) {
        const e = this.adjEdges[i];
        const w = this.edgeLenM[e] * (penalizedEdges && penalizedEdges.has(e) ? 2.2 : 1.0);
        const ng = cur.g + w;
        if (ng > maxCostM) continue;
        const nv = this.edgeV[e];
        if (ng < (gScore.get(nv) ?? Infinity)) {
          gScore.set(nv, ng);
          parent.set(nv, { prevV: cur.v, edgeIdx: e });
          const h = distM(this.vertexLat[nv], this.vertexLng[nv], tLat, tLng);
          if (ng + h <= maxCostM * 1.1) {
            pq.push({ v: nv, g: ng, f: ng + h });
          }
        }
      }
    }
    return null;
  }

  extractPartialEdgeCoords(e, fromOffsetM, toOffsetM) {
    const startPt = this.edgeCoordOffset[e];
    const endPt = this.edgeCoordOffset[e + 1];
    const nPts = endPt - startPt;
    const all = this.allCoords;
    const coords = [];
    let accM = 0;
    let started = false;

    for (let i = 0; i < nPts - 1; i++) {
      const idxA = (startPt + i) * 2;
      const idxB = idxA + 2;
      const aLat = all[idxA];
      const aLng = all[idxA + 1];
      const bLat = all[idxB];
      const bLng = all[idxB + 1];
      const segLen = distM(aLat, aLng, bLat, bLng);
      const segEnd = accM + segLen;

      if (!started && segEnd >= fromOffsetM) {
        const t = segLen > 0 ? Math.max(0, Math.min(1, (fromOffsetM - accM) / segLen)) : 0;
        coords.push([Number((aLat + t * (bLat - aLat)).toFixed(6)), Number((aLng + t * (bLng - aLng)).toFixed(6))]);
        started = true;
      }
      if (started) {
        if (segEnd >= toOffsetM) {
          const t = segLen > 0 ? Math.max(0, Math.min(1, (toOffsetM - accM) / segLen)) : 1;
          coords.push([Number((aLat + t * (bLat - aLat)).toFixed(6)), Number((aLng + t * (bLng - aLng)).toFixed(6))]);
          break;
        } else {
          coords.push([Number(bLat.toFixed(6)), Number(bLng.toFixed(6))]);
        }
      }
      accM = segEnd;
    }
    return coords;
  }

  buildMatchedPathCoords(startCand, midEdges, endCand) {
    const coords = [];
    if (startCand.edgeIdx === endCand.edgeIdx && midEdges.length === 0) {
      return this.extractPartialEdgeCoords(startCand.edgeIdx, startCand.offsetM, endCand.offsetM);
    }
    coords.push(...this.extractPartialEdgeCoords(startCand.edgeIdx, startCand.offsetM, startCand.edgeLenM));
    for (const e of midEdges) {
      const startPt = this.edgeCoordOffset[e];
      const endPt = this.edgeCoordOffset[e + 1];
      const all = this.allCoords;
      for (let k = startPt + 1; k < endPt; k++) {
        coords.push([Number(all[k * 2].toFixed(6)), Number(all[k * 2 + 1].toFixed(6))]);
      }
    }
    const endPart = this.extractPartialEdgeCoords(endCand.edgeIdx, 0, endCand.offsetM);
    for (let k = 1; k < endPart.length; k++) {
      coords.push(endPart[k]);
    }
    return coords;
  }

  matchFixPair({ busId, prevFix, currFix, routePriorCheck = null }) {
    if (!this.loaded) {
      return { matched: false, lowConfidence: true, reason: 'graph_unloaded' };
    }

    const now = Date.now();
    this.matchTimestamps.push(now);
    while (this.matchTimestamps.length > 0 && now - this.matchTimestamps[0] > 10000) {
      this.matchTimestamps.shift();
    }

    const cacheKey = `${busId}:${prevFix ? prevFix.ts : 0}:${currFix.ts}`;
    if (this.matchCache.has(cacheKey)) {
      this.cacheHits++;
      return this.matchCache.get(cacheKey);
    }
    this.cacheMisses++;

    const cpuT0 = process.hrtime.bigint();
    const recordCpu = () => {
      const us = Number(process.hrtime.bigint() - cpuT0) / 1000;
      this.matchCpuUsWindow.push(us);
      if (this.matchCpuUsWindow.length > 500) this.matchCpuUsWindow.shift();
    };

    const endCands = this.findNearestCandidates(currFix.lat, currFix.lng, 85, 5, routePriorCheck);
    if (endCands.length === 0) {
      this.totalFailed++;
      this.failureReasons.off_network++;
      const res = { matched: false, lowConfidence: true, reason: 'off_network', snapLat: currFix.lat, snapLng: currFix.lng, roadDistM: 999, rawRoadDistM: 999, heading: null };
      this._putCache(cacheKey, res);
      recordCpu();
      return res;
    }

    const bestEnd = endCands[0];
    const rawRoadDistM = Math.round(bestEnd.perpDistM);

    // Skip A* if stationary (moved < 5m)
    if (!prevFix || distM(prevFix.lat, prevFix.lng, currFix.lat, currFix.lng) < 5) {
      if (prevFix) this.stoppedSkips++;
      const res = {
        matched: true,
        lowConfidence: false,
        snapLat: bestEnd.snapLat,
        snapLng: bestEnd.snapLng,
        roadDistM: rawRoadDistM,
        rawRoadDistM,
        heading: bestEnd.heading,
        pathCoords: [[bestEnd.snapLat, bestEnd.snapLng]],
        pathLenM: 0
      };
      this.totalMatched++;
      this._putCache(cacheKey, res);
      recordCpu();
      return res;
    }

    const gapMs = currFix.ts - prevFix.ts;
    if (gapMs > 60000) {
      this.totalFailed++;
      this.failureReasons.gap_gt_60s++;
      const res = {
        matched: false,
        lowConfidence: true,
        reason: 'gap_gt_60s',
        snapLat: bestEnd.snapLat,
        snapLng: bestEnd.snapLng,
        roadDistM: rawRoadDistM,
        rawRoadDistM,
        heading: bestEnd.heading
      };
      this._putCache(cacheKey, res);
      recordCpu();
      return res;
    }

    const startCands = this.findNearestCandidates(prevFix.lat, prevFix.lng, 85, 4, routePriorCheck);
    if (startCands.length === 0) {
      this.totalFailed++;
      this.failureReasons.off_network++;
      const res = {
        matched: false,
        lowConfidence: true,
        reason: 'off_network',
        snapLat: bestEnd.snapLat,
        snapLng: bestEnd.snapLng,
        roadDistM: rawRoadDistM,
        rawRoadDistM,
        heading: bestEnd.heading
      };
      this._putCache(cacheKey, res);
      recordCpu();
      return res;
    }

    const directM = distM(prevFix.lat, prevFix.lng, currFix.lat, currFix.lng);
    const maxCostM = Math.max(800, directM * 2.5 + 300);

    let bestResult = null;
    for (const sc of startCands) {
      for (const ec of endCands) {
        if (sc.edgeIdx === ec.edgeIdx && ec.offsetM >= sc.offsetM - 10) {
          const segLen = Math.max(0, ec.offsetM - sc.offsetM);
          const totalCost = segLen + sc.emissionCost + ec.emissionCost;
          if (!bestResult || totalCost < bestResult.totalCost) {
            bestResult = { sc, ec, midEdges: [], pathLenM: segLen, totalCost };
          }
          continue;
        }
        const astar = this.runAStar(sc.v, ec.u, maxCostM);
        if (astar) {
          const pathLenM = (sc.edgeLenM - sc.offsetM) + astar.cost + ec.offsetM;
          const totalCost = pathLenM + sc.emissionCost + ec.emissionCost;
          if (!bestResult || totalCost < bestResult.totalCost) {
            bestResult = { sc, ec, midEdges: astar.edges, pathLenM, totalCost };
          }
        }
      }
    }

    if (!bestResult) {
      this.totalFailed++;
      this.failureReasons.no_path++;
      const res = {
        matched: false,
        lowConfidence: true,
        reason: 'no_path',
        snapLat: bestEnd.snapLat,
        snapLng: bestEnd.snapLng,
        roadDistM: rawRoadDistM,
        rawRoadDistM,
        heading: bestEnd.heading
      };
      this._putCache(cacheKey, res);
      recordCpu();
      return res;
    }

    if (bestResult.midEdges.length >= 2 && bestResult.pathLenM > 150) {
      const penalized = new Set(bestResult.midEdges);
      const alt = this.runAStar(bestResult.sc.v, bestResult.ec.u, bestResult.pathLenM * 1.1, penalized);
      if (alt) {
        const altLen = (bestResult.sc.edgeLenM - bestResult.sc.offsetM) + alt.cost + bestResult.ec.offsetM;
        if (altLen <= bestResult.pathLenM * 1.05 && Math.abs(altLen - bestResult.pathLenM) < 40) {
          this.totalFailed++;
          this.failureReasons.ambiguous_path++;
          const res = {
            matched: false,
            lowConfidence: true,
            reason: 'ambiguous_path',
            snapLat: bestEnd.snapLat,
            snapLng: bestEnd.snapLng,
            roadDistM: rawRoadDistM,
            rawRoadDistM,
            heading: bestEnd.heading
          };
          this._putCache(cacheKey, res);
          recordCpu();
          return res;
        }
      }
    }

    const pathCoords = this.buildMatchedPathCoords(bestResult.sc, bestResult.midEdges, bestResult.ec);
    this.totalMatched++;
    const res = {
      matched: true,
      lowConfidence: false,
      snapLat: bestResult.ec.snapLat,
      snapLng: bestResult.ec.snapLng,
      roadDistM: Math.round(bestResult.ec.perpDistM),
      rawRoadDistM,
      heading: bestResult.ec.heading,
      pathCoords,
      pathLenM: Math.round(bestResult.pathLenM)
    };
    this._putCache(cacheKey, res);
    recordCpu();
    return res;
  }

  shortestRoadDistance(fromLat, fromLng, toLat, toLng, maxCostM = 12000) {
    if (!this.loaded) return null;
    const sc = this.findNearestCandidates(fromLat, fromLng, 100, 1)[0];
    const ec = this.findNearestCandidates(toLat, toLng, 100, 1)[0];
    if (!sc || !ec) return null;
    if (sc.edgeIdx === ec.edgeIdx && ec.offsetM >= sc.offsetM) {
      return Math.round(ec.offsetM - sc.offsetM);
    }
    const astar = this.runAStar(sc.v, ec.u, maxCostM);
    if (!astar) return null;
    return Math.round((sc.edgeLenM - sc.offsetM) + astar.cost + ec.offsetM);
  }

  _putCache(key, val) {
    if (this.matchCache.size >= this.maxCacheSize) {
      const oldest = this.matchCache.keys().next().value;
      this.matchCache.delete(oldest);
    }
    this.matchCache.set(key, val);
  }

  getStats() {
    const now = Date.now();
    while (this.matchTimestamps.length > 0 && now - this.matchTimestamps[0] > 10000) {
      this.matchTimestamps.shift();
    }
    const total = this.totalMatched + this.totalFailed;
    const avgCpuUs = this.matchCpuUsWindow.length
      ? Math.round(this.matchCpuUsWindow.reduce((a, b) => a + b, 0) / this.matchCpuUsWindow.length)
      : 0;
    return {
      loaded: this.loaded,
      vertices: this.vertexCount,
      directedEdges: this.edgeCount,
      loadMs: this.loadMs,
      graphMemoryMB: this.graphMemoryMB,
      matchesPerSec: Number((this.matchTimestamps.length / 10).toFixed(1)),
      avgCpuUsPerMatch: avgCpuUs,
      stoppedSkips: this.stoppedSkips,
      matchedPct: total > 0 ? Number(((this.totalMatched / total) * 100).toFixed(1)) : 0,
      totalMatched: this.totalMatched,
      totalFailed: this.totalFailed,
      failureReasons: { ...this.failureReasons },
      cacheSize: this.matchCache.size,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses
    };
  }
}

export const roadMatcher = new RoadMatcher();
