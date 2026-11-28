const STEP_MIN = Number(process.env.SOAK_STEP_MIN || 30);
const RATES = [6, 8, 10, 12];

console.log(`=== STAGED SAFE-RATE SOAK (${RATES.join(', ')} req/s @ ${STEP_MIN} min each) ===`);
let highestClean = 0;

for (const rps of RATES) {
  await fetch(`http://127.0.0.1:3001/api/debug/set-rate?rps=${rps}`);
  console.log(`--- STAGE ${rps} req/s (${STEP_MIN} min) ---`);
  let tripped = false;
  const t0 = Date.now();
  while ((Date.now() - t0) / 60000 < STEP_MIN) {
    await new Promise(r => setTimeout(r, 60000));
    const h = await fetch('http://127.0.0.1:3001/health').then(r => r.json()).catch(() => ({}));
    const min = Math.round((Date.now() - t0) / 60000);
    console.log(`rps=${rps} m=${min} | req/s=${h.requestsPerSec} empty1m=${h.emptyShare1m} empty10m=${h.emptyShare10m} latP50=${h.latencyP50Ms}ms latP95=${h.latencyP95Ms}ms active=${h.activeBuses} snapped=${h.snappedBusesCount} circuit=${h.circuitState}`);
    if ((h.emptyShare1m || 0) > 0.20 || h.circuitState !== 'CLOSED') {
      console.warn(`THROTTLE SIGN AT ${rps} req/s (empty1m=${h.emptyShare1m}, circuit=${h.circuitState})! Stopping soak immediately.`);
      tripped = true;
      break;
    }
  }
  if (tripped) break;
  highestClean = rps;
}

const recommended = Math.max(4, Math.round(highestClean * 0.7 * 10) / 10);
console.log('SOAK SUMMARY:', { highestCleanReqPerSec: highestClean, recommended70Pct: recommended });
await fetch(`http://127.0.0.1:3001/api/debug/set-rate?rps=${Math.round(recommended)}`);
