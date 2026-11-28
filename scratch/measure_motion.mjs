import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const tempDir = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'bussin_mot_' + Date.now());
fs.mkdirSync(tempDir, { recursive: true });

const chromeExe = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const port = 9395;
const proc = spawn(chromeExe, [
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${tempDir}`,
  '--window-size=1440,900',
  '--no-first-run',
  '--no-default-browser-check',
  'http://localhost:5173/?debug=1'
], { stdio: 'ignore' });

async function waitCdp() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const l = await r.json();
        const page = l.find(t => t.type === 'page' && t.url.includes('5173')) || l.find(t => t.type === 'page');
        if (page) return page;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('CDP failed');
}

const durationSec = parseInt(process.argv[2] || '120', 10);

try {
  const tab = await waitCdp();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  let id = 1; const pending = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise(res => { const mid = id++; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });

  await new Promise(r => ws.onopen = r);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  await send('Runtime.evaluate', {
    expression: `new Promise(res => { const t = setInterval(() => { if (window._radarMap?.map && window._radarMap.interpolator.busTracks.size > 50) { clearInterval(t); res(); } }, 300); setTimeout(() => { clearInterval(t); res(); }, 15000); })`,
    awaitPromise: true
  });

  // Start 10 Hz in-page sampler (non-blocking, then sleep in Node)
  await send('Runtime.evaluate', {
    expression: `(() => {
      const rm = window._radarMap;
      const interp = rm.interpolator;
      const bounds = rm.map.getBounds();
      const R = 6371000;
      const hav = (lat1, lng1, lat2, lng2) => {
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLng = (lng2 - lng1) * Math.PI / 180;
        const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLng/2)**2;
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      };
      const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

      const state = new Map();
      const makeBucket = () => ({
        buses: new Set(),
        speedGt80: 0,
        stationaryGt10sTime: 0,
        movingBusTime: 0,
        dirReversals: 0,
        parkedBuses: 0,
        parkedMoveGt3m: 0,
        disappearEvents: 0,
        routeFlips: 0,
        clusterFlips: 0,
        maxStepM: 0,
        busMinutes: 0
      });
      const stats = { matched: makeBucket(), unmatched: makeBucket(), all: makeBucket() };
      const startMs = performance.now();
      const worstEvents = [];
      const causeCounts = { newFixJump: 0, noNewFixJump: 0, routeSwitch: 0, polyCurveSwitch: 0 };

      window._motionTimer = setInterval(() => {
        const now = performance.now();
        const declut = rm.cachedDeclutteredGeoJson?.features || [];
        const visibleMap = new Map();
        for (const f of declut) {
          visibleMap.set(f.properties.id, (f.properties.clusterCount || 1) > 1 ? 'cluster' : 'pill');
        }

        for (const [id, t] of interp.busTracks.entries()) {
          if (t.lng < bounds.getWest() || t.lng > bounds.getEast() || t.lat < bounds.getSouth() || t.lat > bounds.getNorth()) continue;
          const bKey = t.isSnapped ? 'matched' : 'unmatched';
          const buckets = [stats[bKey], stats.all];
          for (const bk of buckets) { bk.buses.add(id); bk.busMinutes += 0.1 / 60; }

          let st = state.get(id);
          if (!st) {
            st = {
              prevLat: t.lat, prevLng: t.lng, prevTs: now, prevRoute: t.route, prevRouteId: t.routeParentId,
              prevFixTs: t.fixTs, prevMode: t.segMode,
              prevCluster: visibleMap.get(id) || null,
              headingHist: [], stationaryMs: 0,
              parkedStartLat: t.lat, parkedStartLng: t.lng, parkedStartTs: now, parkedCounted: false,
              wasVisible: visibleMap.has(id)
            };
            state.set(id, st);
            continue;
          }

          const dtSec = Math.max(0.05, (now - st.prevTs) / 1000);
          const stepM = hav(st.prevLat, st.prevLng, t.lat, t.lng);
          const dispKmh = (stepM / dtSec) * 3.6;
          const upKmh = (t.v || 0) * 3.6;
          const fixAgeSec = t.ageSec + (now - t.lastFixReceivedTime) / 1000;

          if (dispKmh > 80 || stepM > 15) {
            const newFixArrived = t.fixTs !== st.prevFixTs;
            const routeChanged = t.routeParentId !== st.prevRouteId;
            const modeChanged = t.segMode !== st.prevMode;
            const cause = routeChanged ? 'routeSwitch' : (modeChanged ? 'polyCurveSwitch' : (newFixArrived ? 'newFixJump' : 'noNewFixJump'));
            causeCounts[cause]++;
            worstEvents.push({
              id, tSec: +((now - startMs) / 1000).toFixed(1),
              prev: [+st.prevLat.toFixed(5), +st.prevLng.toFixed(5)],
              curr: [+t.lat.toFixed(5), +t.lng.toFixed(5)],
              stepM: +stepM.toFixed(1), dispKmh: +dispKmh.toFixed(1),
              matched: !!t.isSnapped, fixTs: t.fixTs, fixAgeSec: +fixAgeSec.toFixed(1),
              newFixArrived, routeBefore: st.prevRouteId, routeAfter: t.routeParentId, cause
            });
            worstEvents.sort((a, b) => b.stepM - a.stepM);
            if (worstEvents.length > 20) worstEvents.length = 20;
          }
          st.prevFixTs = t.fixTs; st.prevRouteId = t.routeParentId; st.prevMode = t.segMode;

          for (const bk of buckets) {
            if (stepM > bk.maxStepM) bk.maxStepM = stepM;
            if (dispKmh > 80) bk.speedGt80++;
            if (t.route !== st.prevRoute) bk.routeFlips++;
          }

          const visState = visibleMap.get(id) || null;
          if (visState && st.prevCluster && visState !== st.prevCluster) {
            for (const bk of buckets) bk.clusterFlips++;
          }
          if (visState) st.prevCluster = visState;

          if (st.wasVisible && !visState && fixAgeSec < 120) {
            st.disappearedAt = now;
          } else if (!st.wasVisible && visState && st.disappearedAt && (now - st.disappearedAt > 250)) {
            for (const bk of buckets) bk.disappearEvents++;
            st.disappearedAt = 0;
          }
          st.wasVisible = !!visState;

          if (upKmh >= 8 && fixAgeSec < 60) {
            for (const bk of buckets) bk.movingBusTime += dtSec;
            if (stepM < 0.15) st.stationaryMs += dtSec * 1000;
            else st.stationaryMs = 0;
            if (st.stationaryMs > 10000) {
              for (const bk of buckets) bk.stationaryGt10sTime += dtSec;
            }
          }

          if (dispKmh > 5) {
            st.headingHist.push({ ts: now, h: t.heading });
            while (st.headingHist.length && now - st.headingHist[0].ts > 3000) st.headingHist.shift();
            for (const old of st.headingHist) {
              if (angDiff(t.heading, old.h) > 120) {
                for (const bk of buckets) bk.dirReversals++;
                st.headingHist = [{ ts: now, h: t.heading }];
                break;
              }
            }
          }

          if (upKmh < 2 && fixAgeSec < 60) {
            if (!st.parkedCounted && now - st.parkedStartTs >= 60000) {
              st.parkedCounted = true;
              const move60 = hav(st.parkedStartLat, st.parkedStartLng, t.lat, t.lng);
              for (const bk of buckets) {
                bk.parkedBuses++;
                if (move60 > 3) bk.parkedMoveGt3m++;
              }
            }
          } else {
            st.parkedStartLat = t.lat; st.parkedStartLng = t.lng; st.parkedStartTs = now; st.parkedCounted = false;
          }

          st.prevLat = t.lat; st.prevLng = t.lng; st.prevTs = now; st.prevRoute = t.route;
        }
      }, 100);

      window._motionFinish = () => {
        clearInterval(window._motionTimer);
        const fmt = b => ({
          buses: b.buses.size,
          speedGt80: b.speedGt80,
          stationaryPct: b.movingBusTime > 0 ? +((b.stationaryGt10sTime / b.movingBusTime) * 100).toFixed(2) : 0,
          dirReversals: b.dirReversals,
          parkedBuses: b.parkedBuses,
          parkedMoveGt3m: b.parkedMoveGt3m,
          disappearPer10m: b.busMinutes > 0 ? +((b.disappearEvents / b.busMinutes) * 10).toFixed(2) : 0,
          routeFlips: b.routeFlips,
          clusterFlipsPerMin: b.busMinutes > 0 ? +(b.clusterFlips / b.busMinutes).toFixed(2) : 0,
          maxStepM: +b.maxStepM.toFixed(2)
        });
        return { matched: fmt(stats.matched), unmatched: fmt(stats.unmatched), all: fmt(stats.all), causeCounts, worstEvents };
      };
    })()`
  });

  await new Promise(r => setTimeout(r, durationSec * 1000));
  const res = await send('Runtime.evaluate', { expression: `window._motionFinish()`, returnByValue: true });

  console.log('[Motion Report]:', JSON.stringify(res.result.value, null, 2));
  ws.close();
  proc.kill();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
} catch (err) {
  console.error('FAILED:', err);
  proc.kill();
  process.exit(1);
}
