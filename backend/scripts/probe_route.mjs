import { BmtcAdapter } from '../dist/src/sources/bmtcAdapter.js';

const routeParentId = Number(process.argv[2] || 0);
if (!routeParentId) {
  console.error('Usage: node backend/scripts/probe_route.mjs <routeParentId>');
  process.exit(1);
}

const adapter = new BmtcAdapter();
try {
  const res = await adapter.fetchRoute(routeParentId, 1);
  const raw = [
    ...(res.raw?.up?.mapData || []),
    ...(res.raw?.down?.mapData || [])
  ];
  const out = raw.map(v => ({
    id: v.vehicleid,
    plate: v.vehiclenumber,
    lat: v.centerlat ?? v.currlatitude ?? v.latitude,
    lng: v.centerlong ?? v.currlongitude ?? v.longitude,
    lastrefreshon: v.lastrefreshon
  }));
  console.log(`routeParentId=${routeParentId} count=${out.length}`);
  console.log(JSON.stringify(out, null, 2));
} finally {
  await adapter.close();
}
