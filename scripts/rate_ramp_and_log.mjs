import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOG_FILE = path.join(ROOT, 'backend', 'data', 'one_hour_log.jsonl');
const RAMP_FILE = path.join(ROOT, 'backend', 'data', 'rate_ramp_results.json');
const API = 'http://127.0.0.1:3001';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function snap() {
  const [h, c, b] = await Promise.all([
    fetch(`${API}/health`).then(r => r.json()),
    fetch(`${API}/debug/coverage`).then(r => r.json()),
    fetch(`${API}/api/buses`).then(r => r.json())
  ]);
  const rpmArr = c.routes?.requestsPerMinute || [];
  const lastMin = rpmArr.length >= 2 ? rpmArr[rpmArr.length - 2] : (rpmArr[0] || { requests: 0, errors: 0 });
  const tStats = c.routes?.tierAgeStats || {};
  return {
    ts: new Date().toISOString(),
    uptimeSec: h.uptimeSec,
    reqPerMin: lastMin.requests,
    errors: lastMin.errors,
    live: b.counts?.live ?? 0,
    delayed: b.counts?.delayed ?? 0,
    parked: b.counts?.parked ?? 0,
    overdueViewer: tStats.viewer?.overdue2x ?? 0,
    overdueActive: tStats.active?.overdue2x ?? 0,
    overdueIdle: tStats.idle?.overdue2x ?? 0,
    rssMB: Number(h.memory?.rssMB || 0),
    tracks: (b.buses || []).length,
    routesNeverPolled: c.routes?.routesNeverPolled ?? 0,
    non200Count: c.routes?.non200Count ?? 0,
    count429: c.routes?.count429 ?? 0,
    count403: c.routes?.count403 ?? 0,
    count5xx: c.routes?.count5xx ?? 0,
    backoffEvents: c.routes?.backoffEvents ?? 0,
    latencyP50: h.latencyMs?.p50 ?? 0,
    latencyP95: h.latencyMs?.p95 ?? 0,
    admissionControl: c.routes?.admissionControl,
    tierAgeStats: tStats,
    delayedPollingGap: c.delayedPollingGap,
    ghostAudit: c.ghostAudit
  };
}

async function setRate(rps) {
  await fetch(`${API}/debug/poller/rate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rps })
  });
}

async function main() {
  fs.writeFileSync(LOG_FILE, '');
  console.log('Waiting for startup discovery (routesNeverPolled === 0)...');
  let minute = 0;
  while (true) {
    const s = await snap();
    fs.appendFileSync(LOG_FILE, JSON.stringify({ minute: minute++, phase: 'discovery', ...s }) + '\n');
    console.log(`[min ${minute - 1}] discovery neverPolled=${s.routesNeverPolled} req/min=${s.reqPerMin} live=${s.live} delayed=${s.delayed} parked=${s.parked} rss=${s.rssMB}MB`);
    if (s.routesNeverPolled === 0) break;
    await sleep(60000);
  }

  const rampResults = [];
  for (const rps of [15, 20, 25]) {
    console.log(`\n=== RATE RAMP PHASE: ${rps} req/s (10 min) ===`);
    await setRate(rps);
    const startSnap = await snap();
    for (let m = 0; m < 10; m++) {
      await sleep(60000);
      const s = await snap();
      fs.appendFileSync(LOG_FILE, JSON.stringify({ minute: minute++, phase: `ramp_${rps}`, ...s }) + '\n');
      console.log(`[min ${minute - 1} @ ${rps}rps] req/min=${s.reqPerMin} err=${s.errors} live=${s.live} del=${s.delayed} pk=${s.parked} ov(V/A/I)=${s.overdueViewer}/${s.overdueActive}/${s.overdueIdle} rss=${s.rssMB}MB`);
    }
    const endSnap = await snap();
    rampResults.push({
      rps,
      non200Delta: endSnap.non200Count - startSnap.non200Count,
      c429Delta: endSnap.count429 - startSnap.count429,
      c403Delta: endSnap.count403 - startSnap.count403,
      c5xxDelta: endSnap.count5xx - startSnap.count5xx,
      backoffDelta: endSnap.backoffEvents - startSnap.backoffEvents,
      latencyP50: endSnap.latencyP50,
      latencyP95: endSnap.latencyP95,
      admissionControl: endSnap.admissionControl,
      tierAgeStats: endSnap.tierAgeStats
    });
  }

  // Pick highest zero-error rate
  const clean = rampResults.filter(r => r.non200Delta === 0 && r.backoffDelta === 0);
  const bestRps = clean.length > 0 ? clean[clean.length - 1].rps : 15;
  console.log(`\nSetting poller rate to best clean rate: ${bestRps} req/s`);
  await setRate(bestRps);

  fs.writeFileSync(RAMP_FILE, JSON.stringify({ bestRps, rampResults }, null, 2));

  // Continue logging until 60 minutes total
  while (minute < 60) {
    await sleep(60000);
    const s = await snap();
    fs.appendFileSync(LOG_FILE, JSON.stringify({ minute: minute++, phase: `steady_${bestRps}`, ...s }) + '\n');
    console.log(`[min ${minute - 1} @ ${bestRps}rps] req/min=${s.reqPerMin} err=${s.errors} live=${s.live} del=${s.delayed} pk=${s.parked} ov=${s.overdueViewer}/${s.overdueActive}/${s.overdueIdle} rss=${s.rssMB}MB`);
  }
  console.log('1-hour continuous log complete.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
