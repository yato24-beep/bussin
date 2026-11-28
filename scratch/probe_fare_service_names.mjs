import fs from 'fs';
import { bmtc } from '../backend/bmtcClient.js';
import { normalizeRouteNo } from '../backend/routeClassifier.js';

const d = JSON.parse(await (await fetch('http://localhost:3001/api/buses')).text());
const byFam = { ex_token: new Set(), r500: new Set(), g: new Set(), kbs: new Set(), mf: new Set(), v_kia: new Set(), other: new Set() };
for (const b of (d.buses || [])) {
  const r = String(b[2] || '').trim();
  const up = r.toUpperCase();
  const norm = normalizeRouteNo(r);
  const toks = up.split(/[\s\-_/]+/).filter(Boolean);
  const pid = b[14];
  if (!pid) continue;
  if (toks.some(t => t.startsWith('MF'))) byFam.mf.add(pid);
  else if (toks.some(t => t.startsWith('EX'))) byFam.ex_token.add(pid);
  else if (norm.startsWith('500')) byFam.r500.add(pid);
  else if (up.startsWith('G-') || up.startsWith('G ')) byFam.g.add(pid);
  else if (up.startsWith('KBS-') || up.startsWith('KBS ')) byFam.kbs.add(pid);
  else if (up.startsWith('V-') || up.startsWith('KIA')) byFam.v_kia.add(pid);
  else byFam.other.add(pid);
}

for (const [fam, set] of Object.entries(byFam)) {
  const pids = Array.from(set).slice(0, 15);
  const serviceTypes = new Map();
  let sampled = 0;
  for (const pid of pids) {
    try {
      const det = await bmtc.getRouteDetails(pid, 0);
      const stops = det?.up?.data || det?.down?.data || [];
      if (stops.length < 2) continue;
      const fromId = stops[0].stationid || stops[0].stationId;
      const toId = stops[stops.length - 1].stationid || stops[stops.length - 1].stationId;
      if (!fromId || !toId) continue;
      const fares = await bmtc.getFareRoutes(fromId, toId);
      sampled++;
      for (const f of (fares || [])) {
        const st = f.servicetype || f.serviceType || f.routetype || f.servicetype_name || 'unknown';
        serviceTypes.set(st, (serviceTypes.get(st) || 0) + 1);
      }
      if (fares?.length && fares[0].source_code && fares[0].destination_code) {
        const mf = await bmtc.getMobileFareDataV2({
          routeid: fares[0].routeid || stops[0].routeid,
          routeno: fares[0].routeno || stops[0].routeno,
          route_direction: 'UP',
          source_code: fares[0].source_code,
          destination_code: fares[0].destination_code
        });
        if (mf?.servicetype) {
          const k = `mobile:${mf.servicetype}`;
          serviceTypes.set(k, (serviceTypes.get(k) || 0) + 1);
        }
      }
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  console.log(`Family ${fam} (sampled ${sampled}/${pids.length}):`, Object.fromEntries(serviceTypes));
}
