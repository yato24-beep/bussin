import fs from 'fs';

const routesRaw = JSON.parse(fs.readFileSync('backend/data/routes_cache.json', 'utf8'));
const routes = Array.isArray(routesRaw) ? routesRaw : (routesRaw.routes || Object.values(routesRaw));

async function post(endpoint, body) {
  const res = await fetch(`https://bmtcmobileapi.karnataka.gov.in/WebAPI/${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'lan': 'en',
      'deviceType': 'WEB',
      'User-Agent': 'bussin/1.0 (community project)'
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// 1. Check SearchRoute_v2 for "EX", "MF", "KIA", "500"
console.log('=== SearchRoute_v2 sample ===');
for (const q of ['EX', 'MF-', 'KIA', '500']) {
  const r = await post('SearchRoute_v2', { routetext: q });
  const list = r.data || [];
  console.log(`Query "${q}": ${list.length} results. Sample keys:`, list[0] ? Object.keys(list[0]).join(',') : 'none');
  const types = new Set(list.map(x => `${x.servicetype || x.servicetypeid || x.bustype || x.bus_type || 'none'}`));
  console.log(`  Distinct type fields:`, Array.from(types).slice(0, 10));
  if (list[0]) console.log(`  First item:`, JSON.stringify(list[0]));
}

// 2. Check SearchByRouteDetails_v4 on EX, MF-, G-, V- routes specifically
const exRoutes = routes.filter(r => /EX|EXP|-E$/i.test(r.routeNo || r.routeno || '')).slice(0, 40);
const mfRoutes = routes.filter(r => /^MF-/i.test(r.routeNo || r.routeno || '')).slice(0, 40);
const gRoutes = routes.filter(r => /^G-/i.test(r.routeNo || r.routeno || '')).slice(0, 20);
const testRoutes = [...exRoutes, ...mfRoutes, ...gRoutes];

const stMap = new Map();
const idMap = new Map();
const uniqueVehicles = new Map();

for (const r of testRoutes) {
  const rid = r.routeParentId || r.routeparentid;
  const rno = r.routeNo || r.routeno;
  try {
    const d = await post('SearchByRouteDetails_v4', { routeid: Number(rid), servicetypeid: 0 });
    for (const dir of ['up', 'down']) {
      const list = d[dir]?.mapData || [];
      for (const v of list) {
        if (!v.vehicleid) continue;
        uniqueVehicles.set(v.vehicleid, { ...v, parentRouteNo: rno });
        const st = `${v.servicetype} (id:${v.servicetypeid})`;
        if (!stMap.has(st)) stMap.set(st, { count: 0, routes: new Set() });
        stMap.get(st).count++;
        if (stMap.get(st).routes.size < 6) stMap.get(st).routes.add(v.routeno || rno);
      }
    }
  } catch {}
  await new Promise(res => setTimeout(res, 60));
}

console.log('\n=== EX / MF / G routes mapData servicetype ===');
for (const [k, v] of stMap.entries()) {
  console.log(`  ${k}: ${v.count} buses (routes: ${Array.from(v.routes).join(', ')})`);
}

// 3. Measure real fix intervals on 6 busy routes over 30s (poll every 5s)
const busy = routes.filter(r => /^(500-D|KIA-8|335-E|201|G-4|MF-1)/i.test(r.routeNo || '')).slice(0, 6);
console.log('\n=== Measuring real fix intervals (lastrefreshon) over 30s on 6 routes ===');
const fixHistory = new Map(); // vehicleid -> [{ ts, lastrefreshon, lat, lng }]

for (let round = 0; round < 6; round++) {
  const t0 = Date.now();
  for (const r of busy) {
    const rid = r.routeParentId || r.routeparentid;
    try {
      const d = await post('SearchByRouteDetails_v4', { routeid: Number(rid), servicetypeid: 0 });
      for (const dir of ['up', 'down']) {
        for (const v of (d[dir]?.mapData || [])) {
          if (!v.vehicleid) continue;
          if (!fixHistory.has(v.vehicleid)) fixHistory.set(v.vehicleid, []);
          const hist = fixHistory.get(v.vehicleid);
          const prev = hist[hist.length - 1];
          if (!prev || prev.lastrefreshon !== v.lastrefreshon || prev.lat !== v.centerlat) {
            hist.push({ pollAt: t0, lastrefreshon: v.lastrefreshon, lat: v.centerlat, lng: v.centerlong });
          }
        }
      }
    } catch {}
  }
  if (round < 5) await new Promise(res => setTimeout(res, 5000));
}

const deltas = [];
for (const [vid, hist] of fixHistory.entries()) {
  if (hist.length >= 2) {
    for (let i = 1; i < hist.length; i++) {
      // parse DD-MM-YYYY HH:MM:SS
      const parseDt = (s) => {
        const m = String(s || '').match(/(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})/);
        if (!m) return NaN;
        return Date.parse(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}+05:30`);
      };
      const t1 = parseDt(hist[i-1].lastrefreshon);
      const t2 = parseDt(hist[i].lastrefreshon);
      if (!isNaN(t1) && !isNaN(t2) && t2 > t1) {
        deltas.push((t2 - t1) / 1000);
      }
    }
  }
}
deltas.sort((a, b) => a - b);
console.log(`Tracked ${fixHistory.size} vehicles across 6 polls (5s apart). Observed ${deltas.length} fix transitions.`);
if (deltas.length > 0) {
  console.log(`Fix interval deltas (sec): min=${deltas[0]}, p50=${deltas[Math.floor(deltas.length*0.5)]}, p95=${deltas[Math.floor(deltas.length*0.95)]}, max=${deltas[deltas.length-1]}`);
}
