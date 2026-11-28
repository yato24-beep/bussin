const res = await fetch('https://bmtcmobileapi.karnataka.gov.in/WebAPI/GetAllRouteList', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'lan': 'en', 'deviceType': 'WEB', 'User-Agent': 'bussin/1.0 (community project)' },
  body: JSON.stringify({})
});
const d = await res.json();
const list = d.data || [];
console.log('GetAllRouteList count:', list.length, 'sample keys:', list[0] ? Object.keys(list[0]).join(',') : 'none');
const bustypes = new Map();
for (const r of list) {
  const k = [r.bustype, r.servicetype, r.servicetypeid].join(' | ');
  if (!bustypes.has(k)) bustypes.set(k, { count: 0, ex: [] });
  const e = bustypes.get(k);
  e.count++;
  if (e.ex.length < 4) e.ex.push(r.routeno);
}
for (const [k, v] of bustypes.entries()) console.log(' ', k, ':', v.count, 'examples:', v.ex.join(', '));
if (list[0]) console.log('First item:', JSON.stringify(list[0]));
