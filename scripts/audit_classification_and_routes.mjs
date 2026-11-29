import { bmtc } from '../backend/bmtcClient.js';
import { routeStore } from '../backend/routeStore.js';
import { classifyBusType } from '../backend/routeClassifier.js';

routeStore.loadFromDisk();

// 1. Routes with EXP anywhere in routeNo
const expRoutes = [];
for (const r of routeStore.routes.values()) {
  if (/EXP/i.test(r.routeNo)) {
    const cls = classifyBusType('', r.routeNo, '', 0);
    expRoutes.push({ pid: r.routeParentId, routeNo: r.routeNo, typeCode: cls.typeCode, subFamily: cls.subFamily });
  }
}
const expByType = {};
for (const e of expRoutes) {
  const k = `${e.typeCode}:${e.subFamily || ''}`;
  expByType[k] = (expByType[k] || 0) + 1;
}
console.log('EXP routes total:', expRoutes.length, 'by classification:', expByType);
console.log('EXP sample (15):', expRoutes.slice(0, 15));

// 2. Check target routes in store vs live BMTC upstream
const targetQueries = ['V-213VJ', 'KANAKAPURA', 'KBS-5H', 'VV-EXP KNP-1', 'KNP-1'];
const targetPids = new Map();
for (const r of routeStore.routes.values()) {
  const no = r.routeNo.toUpperCase();
  if (targetQueries.some(q => no.includes(q))) {
    targetPids.set(r.routeParentId, r.routeNo);
  }
}
console.log('Target routes in catalog:', Array.from(targetPids.entries()));

const apiRes = await (await fetch('http://127.0.0.1:3001/api/buses')).json();
const apiBuses = apiRes.buses || [];

// Aggregate upstream servicetype values from /api/buses + live probes
const stCounts = {};
for (const b of apiBuses) {
  const k = `${b[20]}:${b[21] || ''}`;
  stCounts[k] = (stCounts[k] || 0) + 1;
}
console.log('Current /api/buses category:subFamily counts:', stCounts);

for (const [pid, rno] of targetPids.entries()) {
  const d = await bmtc.getRouteDetails(pid, 0, 0).catch(() => null);
  const upV = (d?.up?.data || []).flatMap(s => s.vehicleDetails || []);
  const dnV = (d?.down?.data || []).flatMap(s => s.vehicleDetails || []);
  const upMap = new Map();
  for (const v of [...upV, ...dnV]) {
    if (v.vehicleid) upMap.set(v.vehicleid, v);
  }
  const inApi = apiBuses.filter(b => b[14] === pid || b[2].toUpperCase() === rno.toUpperCase());
  console.log(`\nRoute ${rno} (pid=${pid}): upstreamUnique=${upMap.size}, inApi=${inApi.length}`);
  for (const [vid, v] of upMap.entries()) {
    const match = inApi.find(b => b[0] === vid);
    console.log(`  vid=${vid} plate=${v.vehiclenumber} stid=${v.servicetypeid} st=${v.servicetype} lat=${v.centerlat} lng=${v.centerlong} ts=${v.lastrefreshon} | inApi=${match ? `cat=${match[20]}/${match[21]} age=${match[10]}s parked=${match[27]}` : 'MISSING'}`);
  }
}
