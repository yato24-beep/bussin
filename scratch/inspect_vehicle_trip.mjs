const res = await fetch('https://bmtcmobileapi.karnataka.gov.in/WebAPI/VehicleTripDetails_v2', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'lan': 'en', 'deviceType': 'WEB', 'User-Agent': 'bussin/1.0 (community project)' },
  body: JSON.stringify({ vehicleId: 28577 })
});
const d = await res.json();
console.log('VehicleTripDetails_v2 keys:', Object.keys(d));
if (d.RouteDetails?.[0]) console.log('RouteDetails[0]:', JSON.stringify(d.RouteDetails[0]));
if (d.LiveLocation?.[0]) console.log('LiveLocation[0]:', JSON.stringify(d.LiveLocation[0]));
