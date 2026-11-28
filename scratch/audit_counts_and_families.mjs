import fs from 'fs';
import { classifyBusType, normalizeRouteNo } from '../backend/routeClassifier.js';
import { CLASSIFICATION_CONFIG } from '../backend/classification.config.js';

const d = JSON.parse(await (await fetch('http://localhost:3001/api/buses')).text());
const buses = d.buses || [];
const now = Date.now();

// 1a. Audit live set
const ageBuckets = { le30: 0, le60: 0, le120: 0, le180: 0, le300: 0, gt300: 0 };
let moving = 0, stopped = 0, invalidCoords = 0;
const byId = new Map();
const byPlate = new Map();
const dupIds = [];
const dupPlates = new Map();

for (const b of buses) {
  const [id, plate, route, lat, lng, , speed, , , , ageSec] = b;
  if (!lat || !lng || lat < 11.5 || lat > 18.5 || lng < 74.0 || lng > 78.6) invalidCoords++;
  if (ageSec <= 30) ageBuckets.le30++;
  if (ageSec <= 60) ageBuckets.le60++;
  if (ageSec <= 120) ageBuckets.le120++;
  if (ageSec <= 180) ageBuckets.le180++;
  if (ageSec <= 300) ageBuckets.le300++;
  else ageBuckets.gt300++;

  if (speed > 2) moving++; else stopped++;

  if (byId.has(id)) dupIds.push({ id, plate, route });
  else byId.set(id, b);

  const pNorm = String(plate || '').toUpperCase().trim();
  if (!dupPlates.has(pNorm)) dupPlates.set(pNorm, []);
  dupPlates.get(pNorm).push({ id, plate: pNorm, route, ageSec });
}

const plateDuplicates = [];
for (const [p, arr] of dupPlates.entries()) {
  if (arr.length > 1) plateDuplicates.push({ plate: p, entries: arr });
}

console.log('=== 1a. LIVE SET AUDIT ===');
console.log('Total in /api/buses:', buses.length);
console.log('Fix age buckets (cumulative):', ageBuckets);
console.log('Moving (>2 km/h):', moving, 'Stopped (<=2 km/h):', stopped, 'Invalid coords:', invalidCoords);
console.log('Duplicate vehicleIds:', dupIds.length, dupIds.slice(0, 20));
console.log('Duplicate plates:', plateDuplicates.length);
console.log('20 duplicate plate examples:', JSON.stringify(plateDuplicates.slice(0, 20)));

// Sensitivity table
const dedupLive120 = new Set();
const dedupLive180 = new Set();
const dedupLive300 = new Set();
for (const b of buses) {
  const [id, plate, , lat, lng, , , , , , ageSec] = b;
  if (!lat || !lng || lat < 11.5 || lat > 18.5 || lng < 74.0 || lng > 78.6) continue;
  const pk = String(plate || id).toUpperCase().trim();
  if (ageSec <= 120) dedupLive120.add(pk);
  if (ageSec <= 180) dedupLive180.add(pk);
  if (ageSec <= 300) dedupLive300.add(pk);
}
console.log('Sensitivity (valid coords + plate-deduped):', {
  le120: dedupLive120.size,
  le180: dedupLive180.size,
  le300: dedupLive300.size,
  muted120to300: dedupLive300.size - dedupLive120.size
});

// 1d. Classification tokens & family audit (using <= 120s live deduped)
const live120 = [];
const seenPk = new Set();
for (const b of buses) {
  const [id, plate, route, lat, lng, , , typeCode, , , ageSec] = b;
  if (!lat || !lng || lat < 11.5 || lat > 18.5 || lng < 74.0 || lng > 78.6) continue;
  if (ageSec > 120) continue;
  const pk = String(plate || id).toUpperCase().trim();
  if (seenPk.has(pk)) continue;
  seenPk.add(pk);
  live120.push(b);
}

const exTokens = new Set();
const mfTokens = new Set();
const families = {
  ex_token: new Map(),
  r500_ac: new Map(),
  r500_nonac: new Map(),
  g_routes: new Map(),
  kbs_routes: new Map(),
  mf_routes: new Map(),
  v_kia_ac: new Map(),
  other: new Map()
};
const famTotals = { ex_token: 0, r500_ac: 0, r500_nonac: 0, g_routes: 0, kbs_routes: 0, mf_routes: 0, v_kia_ac: 0, other: 0 };

const addFam = (fam, route) => {
  famTotals[fam]++;
  families[fam].set(route, (families[fam].get(route) || 0) + 1);
};

for (const b of live120) {
  const route = String(b[2] || '').trim();
  const up = route.toUpperCase();
  const norm = normalizeRouteNo(route);
  const toks = up.split(/[\s\-_/]+/).filter(Boolean);
  const isAC = b[7] === 1;

  for (const t of toks) {
    if (t.startsWith('EX')) exTokens.add(t);
    if (t.startsWith('MF')) mfTokens.add(t);
  }

  if (toks.some(t => t.startsWith('MF'))) addFam('mf_routes', route);
  else if (toks.some(t => t.startsWith('EX'))) addFam('ex_token', route);
  else if (norm.startsWith('500')) addFam(isAC ? 'r500_ac' : 'r500_nonac', route);
  else if (up.startsWith('G-') || up.startsWith('G ')) addFam('g_routes', route);
  else if (up.startsWith('KBS-') || up.startsWith('KBS ')) addFam('kbs_routes', route);
  else if (isAC && (up.startsWith('V-') || up.startsWith('KIA'))) addFam('v_kia_ac', route);
  else addFam('other', route);
}

console.log('\n=== 1d. DISTINCT MATCHING TOKENS ===');
console.log('EX* tokens:', Array.from(exTokens));
console.log('MF* tokens:', Array.from(mfTokens));
console.log('\n=== FAMILY TOTALS (live <=120s) ===', famTotals);
for (const [fam, mp] of Object.entries(families)) {
  const top30 = Array.from(mp.entries()).sort((a, b) => b[1] - a[1]).slice(0, 30);
  console.log(`Top 30 ${fam}:`, top30.map(([r, c]) => `${r}(${c})`).join(', '));
}

// 4 flag combinations
for (const incG of [false, true]) {
  for (const incKbs of [false, true]) {
    CLASSIFICATION_CONFIG.EXPRESS_INCLUDE_G = incG;
    CLASSIFICATION_CONFIG.EXPRESS_INCLUDE_KBS = incKbs;
    const c = { Standard: 0, AC: 0, Express: 0, Feeder: 0 };
    for (const b of live120) {
      const stId = b[7] === 1 ? 73 : 72;
      const cls = classifyBusType('', b[2], b[1], stId);
      c[cls.name]++;
    }
    console.log(`Flags (G=${incG}, KBS=${incKbs}):`, c);
  }
}

// 4. Feeder grouped by route
const mfGrouped = Array.from(families.mf_routes.entries()).sort((a, b) => b[1] - a[1]);
console.log('\n=== FEEDER (MF) BY ROUTE === total:', famTotals.mf_routes, 'routes:', mfGrouped.length);
console.log(mfGrouped.map(([r, c]) => `${r}: ${c}`).join('\n'));
