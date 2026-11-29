import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from '../backend/dist/src/config.js';
import { BmtcAdapter } from '../backend/dist/src/sources/bmtcAdapter.js';

const bmtc = new BmtcAdapter();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = path.join(__dirname, '..', 'backend', 'data', 'recorded_replay.jsonl');

async function record(routeIds = [1066, 1067, 1085, 1102, 1125], outFile = DEFAULT_FILE) {
  const lines = [];
  for (const rid of routeIds) {
    const t0 = Date.now();
    const res = await bmtc.fetchRoute(rid, 1);
    lines.push(JSON.stringify({ ts: t0, routeId: rid, details: res.raw }));
    await new Promise(r => setTimeout(r, 350));
  }
  await bmtc.close();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, lines.join('\n') + '\n');
  console.log(JSON.stringify({ mode: 'record', file: outFile, routes: routeIds.length }));
}

function replay(inFile = DEFAULT_FILE) {
  if (!fs.existsSync(inFile)) {
    throw new Error(`Replay file not found: ${inFile}`);
  }
  const rows = fs.readFileSync(inFile, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l));

  let vehiclesTotal = 0;
  const routeIds = [];
  for (const row of rows) {
    routeIds.push(row.routeId);
    const upCount = (row.details?.up?.mapData?.length || 0) +
      (row.details?.up?.data || []).reduce((s, st) => s + (st.vehicleDetails?.length || 0), 0);
    const downCount = (row.details?.down?.mapData?.length || 0) +
      (row.details?.down?.data || []).reduce((s, st) => s + (st.vehicleDetails?.length || 0), 0);
    vehiclesTotal += upCount + downCount;
  }
  console.log(JSON.stringify({ mode: 'replay', records: rows.length, routeIds, vehiclesTotal }));
  return rows;
}

const cmd = process.argv[2] || 'replay';
if (cmd === 'record') {
  await record();
} else {
  replay();
}
