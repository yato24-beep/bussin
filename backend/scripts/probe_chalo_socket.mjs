import io from 'socket.io-client';

const UA = 'bussin/2.0 (community transit tracker)';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const today = DAYS[new Date().getDay()];

async function main() {
  const acUrl = `https://production.zophop.com/scheduler_v4/v4/bengaluru/autocomplete/route?day=${today}`;
  const acRes = await fetch(acUrl, { headers: { 'User-Agent': UA } });
  console.log('autocomplete status:', acRes.status);
  if (!acRes.ok) process.exit(1);
  const routes = await acRes.json();
  console.log('total routes:', routes.length);

  const targets = ['KIA-8', '500-D', '335-E', 'G-3', '213-V'];
  const picked = [];
  for (const name of targets) {
    const found = routes.find((r) => (r.route_name || '').toUpperCase() === name);
    if (found) picked.push(found);
  }
  while (picked.length < 5 && routes.length > picked.length) {
    const r = routes[picked.length];
    if (!picked.includes(r)) picked.push(r);
  }
  console.log('picked routes:', picked.map((r) => ({ id: r.route_id, name: r.route_name })));

  const meta = encodeURIComponent(JSON.stringify({
    city: 'bengaluru',
    androidModel: 'generic-client',
    androidVersionCode: 1,
    osVersion: 35,
    language: 'en',
  }));
  const cfgUrl = `https://production.zophop.com/configuration/crts/live/v2/cities/bengaluru?meta=${meta}`;
  const cfgRes = await fetch(cfgUrl, { headers: { 'User-Agent': UA } });
  console.log('crts config status:', cfgRes.status);
  const cfg = await cfgRes.json();
  console.log('connection:', JSON.stringify(cfg.connection));

  const baseUrl = cfg.connection?.baseUrl || 'https://crtslb.chalo.com';
  const path = cfg.connection?.path || '/products/live/partitions/0';

  const socket = io(baseUrl, {
    path,
    transports: ['websocket', 'polling'],
    extraHeaders: { 'User-Agent': UA },
  });

  let printedSample = false;
  let msgCount = 0;

  socket.on('connect', () => {
    console.log('socket connected! id=', socket.id);
    picked.forEach((r, idx) => {
      const payload = JSON.stringify({
        requestId: `probe-${idx + 1}`,
        ref: `routes:${r.route_id}`,
      });
      socket.emit('once', payload);
      socket.emit('subscribe', payload);
    });
  });

  socket.on('connect_error', (err) => {
    console.error('connect_error:', err?.message || err);
  });

  socket.on('error', (err) => {
    console.error('socket error:', err);
  });

  socket.on('message', (data) => {
    msgCount++;
    if (!printedSample) {
      printedSample = true;
      console.log('FIRST MESSAGE EVENT:', typeof data === 'string' ? data : JSON.stringify(data, null, 2));
    } else if (msgCount <= 5) {
      const parsed = typeof data === 'string' ? JSON.parse(data) : data;
      console.log(`MSG #${msgCount}: ref=${parsed?.ref} resKeys=${parsed?.res ? Object.keys(parsed.res).length : 0}`);
    }
  });

  setTimeout(() => {
    console.log(`Done after 10s. Total message events received: ${msgCount}`);
    socket.disconnect();
    process.exit(0);
  }, 10000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
