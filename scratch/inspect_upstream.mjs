import fs from 'fs';
import path from 'path';

const routesRaw = JSON.parse(fs.readFileSync('backend/data/routes_cache.json', 'utf8'));
const routes = Array.isArray(routesRaw) ? routesRaw : (routesRaw.routes || Object.values(routesRaw));
console.log('Total routes in cache:', routes.length);

// Pick ~300 diverse routes (500*, KIA*, 335*, MF-*, V-*, G-*, 201*, 365*, and random others)
const priority = routes.filter(r => {
  const no = String(r.routeNo || r.routeno || '').toUpperCase();
  return no.startsWith('500') || no.startsWith('KIA') || no.startsWith('335') || no.startsWith('MF-') || no.startsWith('V-') || no.startsWith('G-') || no.includes('EX') || no.startsWith('201') || no.startsWith('365');
});
const others = routes.filter(r => !priority.includes(r)).slice(0, 150);
const sampleRoutes = [...priority.slice(0, 200), ...others].slice(0, 320);

console.log('Sampling', sampleRoutes.length, 'routes with concurrency=3...');

const serviceTypeCounts = new Map();
const servicetypeIdCounts = new Map();
const busTypeCounts = new Map();
const vehicleFieldKeys = new Set();
let totalBuses = 0;
let sampleRows = [];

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

let idx = 0;
async function worker() {
  while (idx < sampleRoutes.length) {
    const r = sampleRoutes[idx++];
    const rid = r.routeParentId || r.routeparentid || r.routeid || r.id;
    const rno = r.routeNo || r.routeno || '';
    if (!rid) continue;
    try {
      const data = await post('SearchByRouteDetails_v4', { routeid: Number(rid), servicetypeid: 0 });
      const processList = (list) => {
        if (!Array.isArray(list)) return;
        for (const v of list) {
          if (!v.vehicleid && !v.vehicleId) continue;
          totalBuses++;
          for (const k of Object.keys(v)) vehicleFieldKeys.add(k);
          const st = String(v.servicetype ?? v.serviceType ?? v.webservicetype ?? '<missing>').trim();
          const stid = String(v.servicetypeid ?? '<missing>');
          const bt = String(v.bustype ?? v.bus_type ?? '<missing>');

          const addCount = (map, key) => {
            if (!map.has(key)) map.set(key, { count: 0, examples: new Set() });
            const e = map.get(key);
            e.count++;
            if (e.examples.size < 5) e.examples.add(v.routeno || rno);
          };
          addCount(serviceTypeCounts, st);
          addCount(servicetypeIdCounts, stid);
          addCount(busTypeCounts, bt);

          if (sampleRows.length < 5) {
            sampleRows.push({
              vehicleid: v.vehicleid,
              vehiclenumber: v.vehiclenumber,
              routeno: v.routeno || rno,
              servicetype: v.servicetype,
              servicetypeid: v.servicetypeid,
              webservicetype: v.webservicetype,
              lastrefreshon: v.lastrefreshon,
              gpstime: v.gpstime,
              speed: v.speed
            });
          }
        }
      };

      if (data.up) {
        processList(data.up.mapData);
        for (const s of (data.up.data || [])) processList(s.vehicleDetails);
      }
      if (data.down) {
        processList(data.down.mapData);
        for (const s of (data.down.data || [])) processList(s.vehicleDetails);
      }
    } catch (e) {
      // ignore single route errors
    }
    await new Promise(res => setTimeout(res, 80 + Math.random() * 60));
  }
}

await Promise.all([worker(), worker(), worker()]);

console.log('\n=== TOTAL BUSES INSPECTED ===', totalBuses);
console.log('\n=== VEHICLE OBJECT KEYS ===', Array.from(vehicleFieldKeys).join(', '));
console.log('\n=== servicetype VALUES ===');
for (const [k, v] of [...serviceTypeCounts.entries()].sort((a, b) => b[1].count - a[1].count)) {
  console.log(`  "${k}": ${v.count} (examples: ${Array.from(v.examples).join(', ')})`);
}
console.log('\n=== servicetypeid VALUES ===');
for (const [k, v] of [...servicetypeIdCounts.entries()].sort((a, b) => b[1].count - a[1].count)) {
  console.log(`  "${k}": ${v.count} (examples: ${Array.from(v.examples).join(', ')})`);
}
console.log('\n=== SAMPLE RAW VEHICLES ===');
console.log(JSON.stringify(sampleRows, null, 2));
