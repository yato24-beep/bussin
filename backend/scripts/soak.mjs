import fs from 'fs';
import path from 'path';

const DURATION_SEC = Number(process.env.SOAK_SEC || 60);
const INTERVAL_SEC = 10;
const OUT_FILE = path.resolve('soak_log.jsonl');
const URL = process.env.HEALTH_URL || 'http://localhost:3001/health';

console.log(`[Soak] Sampling ${URL} every ${INTERVAL_SEC}s for ${DURATION_SEC}s -> ${OUT_FILE}`);
const start = Date.now();
const samples = [];

while ((Date.now() - start) / 1000 < DURATION_SEC) {
  try {
    const t0 = performance.now();
    const r = await fetch(URL);
    const ms = Math.round(performance.now() - t0);
    const h = await r.json();
    const row = {
      ts: new Date().toISOString(),
      elapsedSec: Math.round((Date.now() - start) / 1000),
      healthMs: ms,
      activeBuses: h.activeBuses,
      storeSize: h.storeSize,
      offDutyHidden: h.offDutyHidden,
      cpuSecPerMin: h.cpuSecPerMin,
      rssMB: Number(h.memory?.rssMB || 0),
      heapUsedMB: Number(h.memory?.heapUsedMB || 0),
      polylineCacheSize: h.polylineCacheSize,
      requestsPerSec: h.requestsPerSec,
      ageAtPollP50Sec: h.ageAtPollP50Sec,
      lagSincePollP50Sec: h.lagSincePollP50Sec
    };
    samples.push(row);
    fs.appendFileSync(OUT_FILE, JSON.stringify(row) + '\n');
    console.log(`[Soak ${row.elapsedSec}s] buses=${row.activeBuses}, cpu=${row.cpuSecPerMin}s/min, rss=${row.rssMB}MB, req/s=${row.requestsPerSec}`);
  } catch (e) {
    console.error('[Soak] error:', e.message);
  }
  await new Promise(r => setTimeout(r, INTERVAL_SEC * 1000));
}

if (samples.length) {
  const avgCpu = (samples.reduce((a, b) => a + b.cpuSecPerMin, 0) / samples.length).toFixed(2);
  const maxRss = Math.max(...samples.map(s => s.rssMB)).toFixed(1);
  console.log(`[Soak Summary] samples=${samples.length}, avgCpu=${avgCpu} s/min, maxRss=${maxRss} MB`);
}
