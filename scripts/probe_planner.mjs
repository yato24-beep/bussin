import { bmtc } from '../backend/bmtcClient.js';
import { routeStore } from '../backend/routeStore.js';

routeStore.loadFromDisk();

// Check the 2 missing GetAllRouteList route IDs
for (const [rid, no] of [[11330, 'V-MF-1K UP'], [12370, '45-D PPLO-VIDYA UP']]) {
  const d = await bmtc.getRouteDetails(rid, 0, 0).catch(() => null);
  console.log('Missing route probe:', no, rid, { up: d?.up?.data?.length || 0, dn: d?.down?.data?.length || 0 });
}

// Probe TripPlannerMSMD on 5 stop pairs
const pairs = [
  ['HSR Layout', 'Banashankari'],
  ['Kempegowda Bus Station', 'Electronic City'],
  ['HSR Layout', 'Jain University'],
  ['Banashankari', 'Kanakapura'],
  ['Whitefield', 'Kempegowda Bus Station']
];
const fromDateTime = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');

for (const [fromQ, toQ] of pairs) {
  const fs = routeStore.searchStops(fromQ, 1)[0];
  const ts = routeStore.searchStops(toQ, 1)[0];
  if (!fs || !ts) {
    console.log(fromQ, '->', toQ, 'STOP NOT FOUND');
    continue;
  }
  try {
    const r = await bmtc.post('TripPlannerMSMD', {
      fromStationId: fs.id,
      toStationId: ts.id,
      fromDateTime
    }, 10000, 0);
    console.log(fromQ, '->', toQ, `(${fs.id}->${ts.id}):`, JSON.stringify(r).slice(0, 450));
  } catch (e) {
    console.log(fromQ, '->', toQ, 'ERR:', e.message);
  }
}
