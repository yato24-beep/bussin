import fs from 'fs';

console.log('=== 1. SEARCH QUALITY: 40 QUERIES (TOP-3 ASSERTION) ===');
const cases = [
  ['banashankari', 'banashankari'],
  ['banashnkari', 'banashankari'], // typo
  ['hsr', 'hsr'],
  ['hsr layout', 'hsr'],
  ['jain', 'jain'],
  ['Jain University', 'jain university'],
  ['Kanakapura', 'kanakapura'],
  ['Silk Board', 'silk board'],
  ['Banashankari TTMC', 'banashankari'],
  ['Majestic', 'kempegowda'],
  ['Hebbal', 'hebbal'],
  ['Hebbala', 'hebbal'],
  ['ITPL', 'itpl'],
  ['Indiranagar', 'indiranagar'],
  ['indranagar', 'indiranagar'], // typo
  ['Indiranagara', 'indiranagar'],
  ['Koramangala', 'koramangala'],
  ['kormangala', 'koramangala'], // typo
  ['Electronic City', 'electronic city'],
  ['Marathahalli', 'marathahalli'],
  ['marathalli', 'marathahalli'], // typo
  ['Yelahanka', 'yelahanka'],
  ['Whitefield', 'whitefield'],
  ['Yeshwanthpur', 'yesh'],
  ['yeshwantpur', 'yesh'], // typo
  ['Jayanagar', 'jayanagar'],
  ['Jayanagara', 'jayanagar'],
  ['KR Puram', 'kr puram'],
  ['Bellandur', 'bellandur'],
  ['Bellanduru', 'bellandur'],
  ['Kengeri', 'kengeri'],
  ['Domlur', 'domlur'],
  ['Tin Factory', 'tin factory'],
  ['Agara jn', 'agara'],
  ['Agara', 'agara'],
  ['Shivajinagar', 'shivajinagar'],
  ['Malleshwaram', 'malleshwaram'],
  ['Mekhri Circle', 'mekhri'],
  ['Dairy Circle', 'dairy'],
  ['Ecospace', 'ecospace']
];

let searchPassed = 0;
const searchFailures = [];
for (const [q, expectedSub] of cases) {
  const r = await (await fetch(`http://localhost:3001/api/stops?q=${encodeURIComponent(q)}`)).json();
  const top3 = (r.stops || []).slice(0, 3);
  const ok = top3.some(s => s.name.toLowerCase().includes(expectedSub));
  if (ok) searchPassed++;
  else searchFailures.push({ q, expectedSub, got: top3.map(s => s.name) });
}
console.log(`Search top-3 correctness: ${searchPassed}/${cases.length} (${Math.round(searchPassed * 100 / cases.length)}%)`);
if (searchFailures.length) console.log('Search failures:', searchFailures);

console.log('\n=== 2. 10 JOURNEY BREAKDOWNS ===');
async function stopId(q) {
  const r = await (await fetch(`http://localhost:3001/api/stops?q=${encodeURIComponent(q)}`)).json();
  return r.stops?.[0]?.id || null;
}
const jpPairs = [
  ['HSR Layout', 'Jain University'],
  ['Banashankari', 'Kanakapura'],
  ['Whitefield', 'Majestic'],
  ['Yeshwanthpur', 'Majestic'],
  ['Kengeri', 'Majestic'],
  ['HSR Layout', 'Banashankari'],
  ['Majestic', 'Electronic City'],
  ['Silk Board', 'Hebbal'],
  ['Indiranagar', 'ITPL'],
  ['Marathahalli', 'Jayanagar']
];
for (const [a, b] of jpPairs) {
  const idA = await stopId(a);
  const idB = await stopId(b);
  const p = await (await fetch(`http://localhost:3001/api/directions?from=${idA}&to=${idB}`)).json();
  const o0 = p.options?.[0];
  if (o0) {
    console.log(`  ${a} -> ${b}: ${o0.totalMin} min (${o0.transfers} tr) | ${o0.legs.map(l => `${l.routeNo}[${l.scheduleType}: w=${l.waitMin}m, r=${l.rideMin}m, ${l.distKm}km]`).join(' -> ')}`);
  } else {
    console.log(`  ${a} -> ${b}: FAIL err=${p.error} routes=${p.routes?.length}`);
  }
}

console.log('\n=== 3. 200 MOST-SERVED STOPS -> MAJESTIC ===');
const stopsCache = JSON.parse(fs.readFileSync('backend/data/stops_cache.json', 'utf8'));
const top200 = [...stopsCache].sort((a, b) => (b.routes?.length || 0) - (a.routes?.length || 0)).slice(0, 200);
const majesticId = await stopId('Majestic');
let jpOk = 0;
const jpFails = [];
for (const s of top200) {
  if (s.id === majesticId) { jpOk++; continue; }
  const p = await (await fetch(`http://localhost:3001/api/directions?from=${s.id}&to=${majesticId}`)).json();
  if (p.options?.length > 0 || p.routes?.length > 0) jpOk++;
  else jpFails.push({ id: s.id, name: s.name, routes: s.routes?.length });
}
console.log(`200 most-served stops -> Majestic: ${jpOk}/${top200.length} succeeded, ${jpFails.length} failed`);
if (jpFails.length) console.log('Failed stops:', jpFails.slice(0, 15));
