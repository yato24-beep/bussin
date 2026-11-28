import fs from 'fs';
import path from 'path';

const outFile = 'C:/Users/akars/.gemini/antigravity/brain/45e9349f-5694-46e4-847c-b9a2812a9274/scratch/phase0_upstream_proof.json';

async function callBmtc(endpoint, body) {
  const url = `https://bmtcmobileapi.karnataka.gov.in/WebAPI/${endpoint}`;
  const t0 = Date.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'lan': 'en',
      'deviceType': 'WEB',
      'User-Agent': 'bussin/1.0 (community project)'
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  return {
    endpoint,
    requestBody: body,
    latencyMs: Date.now() - t0,
    status: res.status,
    statusText: res.statusText,
    headers: Object.fromEntries(res.headers.entries()),
    bodyLength: text.length,
    bodySnippet: text.slice(0, 1000),
    parsed: (() => { try { return JSON.parse(text); } catch { return null; } })()
  };
}

const r1 = await callBmtc('SearchRoute_v2', { routetext: '500' });
const sampleRoute = r1.parsed?.data?.find(r => r.routeno === '500-D') || r1.parsed?.data?.[0];
const pid = sampleRoute?.routeparentid || 1026;

const r2 = await callBmtc('SearchByRouteDetails_v4', { routeid: pid, servicetypeid: 0 });
const r3 = await callBmtc('RoutePoints', { routeid: pid });

const report = {
  testedAt: new Date().toISOString(),
  userAgent: 'bussin/1.0 (community project)',
  sampleRoute,
  results: [
    { ...r1, parsed: undefined, dataCount: r1.parsed?.data?.length || 0 },
    { ...r2, parsed: undefined, upStops: r2.parsed?.up?.data?.length || 0, upMapData: r2.parsed?.up?.mapData?.length || 0, downStops: r2.parsed?.down?.data?.length || 0, downMapData: r2.parsed?.down?.mapData?.length || 0 },
    { ...r3, parsed: undefined, pointsCount: r3.parsed?.data?.length || 0, rowCountField: r3.parsed?.RowCount ?? r3.parsed?.rowCount }
  ]
};

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
