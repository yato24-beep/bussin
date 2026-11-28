import { bmtc } from '../backend/bmtcClient.js';
import { routePathService } from '../backend/routePathService.js';

const routeNames = ['V-500CA', 'V-500D', 'V-500F', '500-D', '201', 'KIA-9', 'MF-12', 'G-3', 'KBS-1K', '401-M'];
const results = [];

for (const rn of routeNames) {
  try {
    const sr = await bmtc.searchRoute(rn);
    if (!sr?.length) continue;
    const pid = sr[0].routeparentid;
    const det = await bmtc.getRouteDetails(pid, 0);
    const upId = det?.up?.data?.[0]?.routeid || 0;
    const downId = det?.down?.data?.[0]?.routeid || 0;
    routePathService.registerRouteDirections(pid, upId, downId);
    const upCoords = (det?.up?.data || []).map(s => [parseFloat(s.centerlat), parseFloat(s.centerlong)]).filter(([a, b]) => !isNaN(a) && !isNaN(b));
    const downCoords = (det?.down?.data || []).map(s => [parseFloat(s.centerlat), parseFloat(s.centerlong)]).filter(([a, b]) => !isNaN(a) && !isNaN(b));
    const geom = await routePathService.getPath(pid, upCoords, downCoords);

    const upBus = det?.up?.mapData?.[0];
    const downBus = det?.down?.mapData?.[0];
    const v = upBus || downBus;
    const upstreamDir = upBus ? 'UP' : 'DOWN';
    if (!v) continue;

    const projUp = geom?.upPath ? routePathService.projectToCorridor(geom.upPath, v.centerlat, v.centerlong, null) : null;
    const projDown = geom?.downPath ? routePathService.projectToCorridor(geom.downPath, v.centerlat, v.centerlong, null) : null;

    // Also check backend /api/bus/:id & /api/route/:id to see what card loads
    const apiRoute = await (await fetch(`http://localhost:3001/api/route/${pid}`)).json().catch(() => null);
    const apiBus = (apiRoute?.liveBuses || []).find(b => b.id === v.vehicleid);

    results.push({
      route: rn,
      pid,
      vehicleid: v.vehicleid,
      plate: v.vehiclenumber,
      upstreamArray: `${upstreamDir}.mapData`,
      upRouteId: upId,
      downRouteId: downId,
      upOriginDest: `${det?.up?.data?.[0]?.stationname} -> ${det?.up?.data?.[det.up.data.length - 1]?.stationname}`,
      downOriginDest: `${det?.down?.data?.[0]?.stationname} -> ${det?.down?.data?.[det.down.data.length - 1]?.stationname}`,
      rawHeading: v.heading,
      projUp: projUp ? { perpDist: Math.round(projUp.perpDist), s: Math.round(projUp.s), tangentHeading: projUp.heading } : null,
      projDown: projDown ? { perpDist: Math.round(projDown.perpDist), s: Math.round(projDown.s), tangentHeading: projDown.heading } : null,
      backendAssignedDir: apiBus?.direction || 'not_in_api_route',
      cardDefaultRouteLine: 'data.points (always UP!)'
    });
  } catch (e) {
    console.error(rn, e.message);
  }
}

console.log(JSON.stringify(results, null, 2));
