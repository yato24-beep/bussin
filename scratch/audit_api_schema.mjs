import { bmtc } from '../backend/bmtcClient.js';

console.log('=== 2a. BMTC API SCHEMA AUDIT ===');

const sr = await bmtc.searchRoute('500-D');
console.log('\n1. SearchRoute_v2 (sample[0]):', sr[0] ? Object.keys(sr[0]) : 'empty');
console.log(JSON.stringify(sr[0], null, 2));

try {
  const allR = await bmtc.post('GetAllRouteList', {});
  const arr = allR?.data || allR;
  console.log('\n2. GetAllRouteList:', Array.isArray(arr) ? `len=${arr.length}, keys=${Object.keys(arr[0] || {})}` : Object.keys(allR || {}));
  if (Array.isArray(arr) && arr[0]) console.log(JSON.stringify(arr[0], null, 2));
} catch (e) {
  console.log('\n2. GetAllRouteList ERROR:', e.message);
}

const det = await bmtc.getRouteDetails(1066, 0); // 500-D
console.log('\n3a. SearchByRouteDetails_v4 route-level keys:', Object.keys(det));
console.log('3b. SearchByRouteDetails_v4 up keys:', Object.keys(det.up || {}));
const stop0 = det.up?.data?.[0];
console.log('3c. SearchByRouteDetails_v4 stop-level keys:', stop0 ? Object.keys(stop0) : 'empty');
if (stop0) {
  const copy = { ...stop0 };
  delete copy.vehicleDetails;
  console.log(JSON.stringify(copy, null, 2));
}
const md0 = det.up?.mapData?.[0];
console.log('3d. SearchByRouteDetails_v4 mapData vehicle-level keys:', md0 ? Object.keys(md0) : 'empty');
if (md0) console.log(JSON.stringify(md0, null, 2));
const vd0 = stop0?.vehicleDetails?.[0];
console.log('3e. SearchByRouteDetails_v4 vehicleDetails-level keys:', vd0 ? Object.keys(vd0) : 'empty');
if (vd0) console.log(JSON.stringify(vd0, null, 2));

if (det.up?.data?.length >= 2) {
  const sA = det.up.data[0].stationid;
  const sB = det.up.data[det.up.data.length - 1].stationid;
  const fr = await bmtc.getFareRoutes(sA, sB);
  console.log('\n4. GetFareRoutes keys:', fr[0] ? Object.keys(fr[0]) : 'empty');
  if (fr[0]) console.log(JSON.stringify(fr[0], null, 2));
  if (fr[0]?.source_code && fr[0]?.destination_code) {
    const mf = await bmtc.getMobileFareDataV2({
      routeid: fr[0].routeid,
      routeno: fr[0].routeno,
      route_direction: 'UP',
      source_code: fr[0].source_code,
      destination_code: fr[0].destination_code
    });
    console.log('\n5. GetMobileFareData_v2 keys:', mf ? (Array.isArray(mf) ? Object.keys(mf[0] || {}) : Object.keys(mf)) : 'null');
    console.log(JSON.stringify(Array.isArray(mf) ? mf[0] : mf, null, 2));
  }
}
