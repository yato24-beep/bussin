import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { Pool } = require('../node_modules/undici');

const pool = new Pool('https://geoquery.zophop.com', { connections: 4, pipelining: 1 });

const PROBES = [
  { name: 'centre_2000', lat: '12.9716', lng: '77.5946', radius: '2000' },
  { name: 'centre_5000', lat: '12.9716', lng: '77.5946', radius: '5000' },
  { name: 'centre_10000', lat: '12.9716', lng: '77.5946', radius: '10000' },
  { name: 'centre_15000', lat: '12.9716', lng: '77.5946', radius: '15000' },
  { name: 'harohalli_5000', lat: '12.68', lng: '77.47', radius: '5000' }
];

async function main() {
  for (const p of PROBES) {
    const body = {
      metaData: {
        appVer: 1340,
        deviceId: 'bussin-server',
        locale: 'en',
        userId: ''
      },
      requiredFields: {
        nearbyBuses: {
          lat: p.lat,
          lng: p.lng,
          radius: p.radius
        }
      }
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const { statusCode, body: resBody } = await pool.request({
        path: '/nearbybus/v2/city/bengaluru',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'bussin/2.0 (community transit tracker)'
        },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      const text = await resBody.text();
      if (statusCode !== 200) {
        console.log(`${p.name}: HTTP ${statusCode} body=${text.slice(0, 300)}`);
        if (statusCode === 403 || statusCode === 429) break;
        continue;
      }
      const j = JSON.parse(text);
      const buses = j?.buses || j?.nearbyBuses || j?.data?.buses || j?.data?.nearbyBuses || (Array.isArray(j) ? j : []);
      let sample = null;
      if (buses.length > 0) {
        const b = buses[0];
        const rawTime = b.time ?? b.parameters?.time ?? b.session?.time ?? null;
        const nowMs = Date.now();
        const ageAsMs = rawTime !== null ? Math.round((nowMs - Number(rawTime)) / 1000) : null;
        const ageAsSec = rawTime !== null ? Math.round((nowMs - Number(rawTime) * 1000) / 1000) : null;
        sample = {
          topKeys: Object.keys(b),
          parameters: b.parameters,
          session: b.session,
          rawTime,
          ageIfMs_sec: ageAsMs,
          ageIfSec_sec: ageAsSec
        };
      }
      console.log(`${p.name}: HTTP ${statusCode}, busCount=${buses.length}`);
      if (sample) console.log('  sample:', JSON.stringify(sample));
    } catch (err) {
      clearTimeout(timer);
      console.log(`${p.name}: ERROR ${err.message}`);
    }
    await new Promise(r => setTimeout(r, 350));
  }
  await pool.close();
}

main();
