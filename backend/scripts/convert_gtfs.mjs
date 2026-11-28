import fs from 'fs';
import path from 'path';

function parseCsv(filePath) {
  const text = fs.readFileSync(filePath, 'utf8').trim();
  const lines = text.split(/\r?\n/);
  const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = [];
    let cur = '';
    let inQuotes = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    const obj = {};
    for (let k = 0; k < headers.length; k++) {
      obj[headers[k]] = cols[k] ?? '';
    }
    rows.push(obj);
  }
  return rows;
}

const tmpDir = 'scratch/gtfs_tmp';
const routes = parseCsv(path.join(tmpDir, 'routes.csv'));
const stops = parseCsv(path.join(tmpDir, 'stops.csv'));
const trips = parseCsv(path.join(tmpDir, 'trips.csv'));
const stopTimes = parseCsv(path.join(tmpDir, 'stop_times.csv'));
const routesCoords = parseCsv(path.join(tmpDir, 'routes_with_coordinates.csv'));

console.log('GTFS CSV row counts:');
console.log('  routes.csv:', routes.length);
console.log('  stops.csv:', stops.length);
console.log('  trips.csv:', trips.length);
console.log('  stop_times.csv:', stopTimes.length);
console.log('  routes_with_coordinates.csv:', routesCoords.length);

// Build compact lookup
const routeMap = {};
for (const r of routes) {
  const id = (r.route_id || '').trim();
  if (!id) continue;
  const longName = (r.route_long_name || '').trim();
  const parts = longName.split(/\s+-\s+/);
  routeMap[id] = {
    longName,
    origin: parts[0] || '',
    destination: parts[parts.length - 1] || ''
  };
}

const stopList = [];
for (const s of stops) {
  const lat = parseFloat(s.stop_lat);
  const lng = parseFloat(s.stop_lon);
  if (!isNaN(lat) && !isNaN(lng) && s.stop_name) {
    stopList.push({
      id: s.stop_id,
      name: s.stop_name.trim(),
      lat,
      lng
    });
  }
}

const tripToRoute = new Map();
for (const t of trips) {
  if (t.trip_id && t.route_id) tripToRoute.set(t.trip_id, t.route_id);
}

const departures = {};
for (const st of stopTimes) {
  const rId = tripToRoute.get(st.trip_id);
  const dep = (st.departure_time || '').slice(0, 5);
  if (rId && dep) {
    if (!departures[rId]) departures[rId] = new Set();
    departures[rId].add(dep);
  }
}
const depObj = {};
for (const [rId, set] of Object.entries(departures)) {
  depObj[rId] = Array.from(set).sort();
}

const out = {
  generatedAt: new Date().toISOString(),
  routesCount: Object.keys(routeMap).length,
  stopsCount: stopList.length,
  departureRoutesCount: Object.keys(depObj).length,
  routes: routeMap,
  stops: stopList,
  departures: depObj
};

fs.writeFileSync('backend/data/gtfs_lookup.json', JSON.stringify(out));
console.log('Saved backend/data/gtfs_lookup.json (' + (fs.statSync('backend/data/gtfs_lookup.json').size / 1024).toFixed(1) + ' KB)');
