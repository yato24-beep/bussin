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
const DURATION_MS = Number(process.argv[2] || 45000);

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => (window.radarMap?.interpolator?.busTracks?.size || 0) > 100, { timeout: 30000 });

  await page.evaluate(() => {
    window._motionAudit = new Map(); // id -> { state, lastLat, lastLng, stillSince, maxPlateauMs, jumpsGt15m, fadeJumps, frames }
    const startTs = performance.now();
    window._auditRunning = true;
    const tick = () => {
      const now = performance.now();
      for (const tr of window.radarMap.interpolator.busTracks.values()) {
        if (tr.isParkedAge) continue;
        const state = tr.isStopped ? 'stopped'
          : (tr.lowConfidence ? 'lowConfidence'
          : (tr.isDetour ? 'detour'
          : ((tr.ageSec || 0) >= 120 ? 'age_2_5m' : 'matched')));
        let rec = window._motionAudit.get(tr.id);
        if (!rec) {
          rec = { state, lastLat: tr.lat, lastLng: tr.lng, stillSince: now, maxPlateauMs: 0, jumpsGt15m: 0, fadeJumps: 0, frames: 0, speedKmh: (tr.v || 0) * 3.6 };
          window._motionAudit.set(tr.id, rec);
        }
        rec.state = state;
        rec.frames++;
        rec.speedKmh = Math.max(rec.speedKmh, (tr.v || 0) * 3.6);
        const dy = (tr.lat - rec.lastLat) * 110574;
        const dx = (tr.lng - rec.lastLng) * 111320 * 0.974;
        const stepM = Math.hypot(dx, dy);
        if (stepM > 15) {
          if (tr.isRespawnFrame || tr.respawnFadeAt && (now - tr.respawnFadeAt < 300)) rec.fadeJumps++;
          else rec.jumpsGt15m++;
        }
        if (stepM < 0.05) {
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
    const byState = {};
    for (const rec of window._motionAudit.values()) {
      if (!byState[rec.state]) byState[rec.state] = { count: 0, plateauGt2s: 0, maxPlateauMsList: [], jumpsGt15m: 0, fadeJumps: 0 };
      const s = byState[rec.state];
      s.count++;
      if (rec.maxPlateauMs > 2000) s.plateauGt2s++;
      s.maxPlateauMsList.push(Math.round(rec.maxPlateauMs));
      s.jumpsGt15m += rec.jumpsGt15m;
      s.fadeJumps += rec.fadeJumps;
    }
    const out = {};
    for (const [k, v] of Object.entries(byState)) {
      v.maxPlateauMsList.sort((a, b) => a - b);
      const p = q => v.maxPlateauMsList[Math.min(v.maxPlateauMsList.length - 1, Math.floor(v.maxPlateauMsList.length * q))] || 0;
      out[k] = {
        buses: v.count,
        plateauGt2s: v.plateauGt2s,
        plateauP50Ms: p(0.5),
        plateauP90Ms: p(0.9),
        jumpsGt15m: v.jumpsGt15m,
        fadeJumps: v.fadeJumps
      };
    }
    return out;
  });
  console.log(JSON.stringify({ durationMs: DURATION_MS, byState: summary }, null, 2));
} finally {
  await browser.close();
}
