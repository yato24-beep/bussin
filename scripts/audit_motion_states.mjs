import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

function findChrome() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ].find(p => fs.existsSync(p));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const DURATION_MS = Number(process.argv[2] || 60000);
const WARM_WAIT_MS = Number(process.argv[3] || 15000);

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 30000 });
  if (WARM_WAIT_MS > 0) await sleep(WARM_WAIT_MS);

  await page.evaluate(() => {
    window._motionAudit = new Map();
    window._auditRunning = true;
    const tick = () => {
      const now = performance.now();
      for (const tr of window.radarMap.interpolator.busTracks.values()) {
        if (tr.isParkedAge) continue;
        const age = tr.ageSec || 0;
        const spdMs = tr.lastMovingSpeedMs || tr.v || 0;
        const cohort = tr.isStopped ? 'S'
          : ((age >= 120 && age <= 300) ? 'D'
          : ((spdMs > 1.4 && age < 120) ? 'E' : 'other'));
        const state = tr.isStopped ? 'stopped'
          : (tr.lowConfidence ? 'lowConfidence'
          : (tr.isDetour ? 'detour'
          : (age >= 120 ? 'age_2_5m' : 'matched')));
        let rec = window._motionAudit.get(tr.id);
        if (!rec) {
          rec = {
            cohort,
            state,
            initLat: tr.lat,
            initLng: tr.lng,
            lastLat: tr.lat,
            lastLng: tr.lng,
            stillSince: now,
            maxPlateauMs: 0,
            maxDriftM: 0,
            jumpsGt15m: 0,
            fadeJumps: 0,
            endV: tr.v || 0
          };
          window._motionAudit.set(tr.id, rec);
        }
        rec.endV = tr.v || 0;
        const dy = (tr.lat - rec.lastLat) * 110574;
        const dx = (tr.lng - rec.lastLng) * 111320 * 0.974;
        const stepM = Math.hypot(dx, dy);
        const driftM = Math.hypot((tr.lng - rec.initLng) * 111320 * 0.974, (tr.lat - rec.initLat) * 110574);
        if (driftM > rec.maxDriftM) rec.maxDriftM = driftM;

        if (stepM > 15) {
          if (tr.isRespawnFrame || (tr.respawnFadeAt && (now - tr.respawnFadeAt < 400))) rec.fadeJumps++;
          else rec.jumpsGt15m++;
        }
        if (stepM < 0.02) {
          const plat = now - rec.stillSince;
          if (plat > rec.maxPlateauMs) rec.maxPlateauMs = plat;
        } else {
          rec.stillSince = now;
        }
        rec.lastLat = tr.lat;
        rec.lastLng = tr.lng;
      }
      if (window._auditRunning) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await sleep(DURATION_MS);

  const summary = await page.evaluate(() => {
    window._auditRunning = false;
    const group = (keyFn) => {
      const buckets = {};
      for (const rec of window._motionAudit.values()) {
        const k = keyFn(rec);
        if (!buckets[k]) buckets[k] = { count: 0, plateauGt2s: 0, maxPlateauMsList: [], jumpsGt15m: 0, fadeJumps: 0, driftGt3m: 0, dDecayed: 0 };
        const s = buckets[k];
        s.count++;
        if (rec.maxPlateauMs > 2000) s.plateauGt2s++;
        s.maxPlateauMsList.push(Math.round(rec.maxPlateauMs));
        s.jumpsGt15m += rec.jumpsGt15m;
        s.fadeJumps += rec.fadeJumps;
        if (rec.maxDriftM > 3) s.driftGt3m++;
        if (rec.endV < 0.2) s.dDecayed++;
      }
      const out = {};
      for (const [k, v] of Object.entries(buckets)) {
        v.maxPlateauMsList.sort((a, b) => a - b);
        const p = q => v.maxPlateauMsList[Math.min(v.maxPlateauMsList.length - 1, Math.floor(v.maxPlateauMsList.length * q))] || 0;
        out[k] = {
          buses: v.count,
          plateauGt2s: v.plateauGt2s,
          pctNeverStillGt2s: Number((((v.count - v.plateauGt2s) / Math.max(1, v.count)) * 100).toFixed(1)),
          plateauP50Ms: p(0.5),
          plateauP90Ms: p(0.9),
          jumpsGt15m: v.jumpsGt15m,
          fadeJumps: v.fadeJumps,
          driftGt3m: v.driftGt3m,
          decayedToStop: v.dDecayed
        };
      }
      return out;
    };
    return {
      byCohort: group(r => r.cohort),
      byState: group(r => r.state)
    };
  });
  console.log(JSON.stringify({ durationMs: DURATION_MS, ...summary }, null, 2));
} finally {
  await browser.close();
}
