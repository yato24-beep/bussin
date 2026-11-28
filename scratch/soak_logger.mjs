import fs from 'fs';

const logPath = 'scratch/soak_log.jsonl';
fs.writeFileSync(logPath, '');

async function sample(elapsedMin) {
  try {
    const r = await fetch('http://localhost:3001/health');
    if (!r.ok) return;
    const h = await r.json();
    const row = {
      tMin: elapsedMin,
      ts: h.timestamp,
      total: h.activeBuses,
      Standard: h.busTypeCounts?.Standard || 0,
      AC: h.busTypeCounts?.AC || 0,
      Express: h.busTypeCounts?.Express || 0,
      Feeder: h.busTypeCounts?.Feeder || 0,
      routesPolled: h.pollCount,
      hotRoutes: h.adaptiveTiers?.hotRoutesCount || 0,
      concurrency: h.activeConcurrency,
      p50Ms: h.latencyP50Ms,
      p95Ms: h.latencyP95Ms,
      reqPerSec: h.requestsPerSec,
      errors: h.errorCount
    };
    fs.appendFileSync(logPath, JSON.stringify(row) + '\n');
    console.log(`[Soak ${elapsedMin}m]`, JSON.stringify(row));
  } catch (e) {
    console.error(`[Soak ${elapsedMin}m] error:`, e.message);
  }
}

await sample(0);
for (let m = 5; m <= 60; m += 5) {
  await new Promise(r => setTimeout(r, 5 * 60 * 1000));
  await sample(m);
}
