import { bmtc } from '../backend/bmtcClient.js';

function parseBmtcTs(raw) {
  const m = String(raw || '').trim().match(/^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return NaN;
  const [, dd, mm, yyyy, hh, mi, ss] = m;
  return new Date(`${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+05:30`).getTime();
}

const sampleRoutes = ['500-D', 'V-500CA', '201', '401-M', '378', 'KIA-9', 'G-3', '600-F', '258-C', '226-N'];
const pids = [];
for (const rn of sampleRoutes) {
  try {
    const sr = await bmtc.searchRoute(rn);
    if (sr?.[0]?.routeparentid) pids.push(sr[0].routeparentid);
  } catch {}
}

console.log(`Polling ${pids.length} routes every 5s for 60s to measure distinct lastrefreshon update gaps...`);
const lastTsByVid = new Map();
const gapsSec = [];

for (let round = 0; round < 12; round++) {
  for (const pid of pids) {
    try {
      const det = await bmtc.getRouteDetails(pid, 0);
      for (const dir of ['up', 'down']) {
        for (const v of (det?.[dir]?.mapData || [])) {
          const ts = parseBmtcTs(v.lastrefreshon);
          if (!ts || isNaN(ts)) continue;
          const prev = lastTsByVid.get(v.vehicleid);
          if (prev && ts > prev) {
            const gap = Math.round((ts - prev) / 1000);
            if (gap > 0 && gap <= 600) gapsSec.push(gap);
          }
          if (!prev || ts > prev) lastTsByVid.set(v.vehicleid, ts);
        }
      }
    } catch {}
  }
  await new Promise(r => setTimeout(r, 5000));
}

gapsSec.sort((a, b) => a - b);
const pct = (p) => gapsSec.length ? gapsSec[Math.min(gapsSec.length - 1, Math.floor(gapsSec.length * p))] : null;
console.log('FRESHNESS GAP DISTRIBUTION (distinct lastrefreshon deltas):', {
  vehiclesTracked: lastTsByVid.size,
  observedTransitions: gapsSec.length,
  p10: pct(0.1),
  p25: pct(0.25),
  p50: pct(0.5),
  p75: pct(0.75),
  p90: pct(0.9),
  p95: pct(0.95),
  max: gapsSec[gapsSec.length - 1] ?? null
});
