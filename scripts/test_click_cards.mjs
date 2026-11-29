import assert from 'assert';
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

function lngLatToOffsetPx(lng, lat, centerLng, centerLat, zoom, width, height) {
  const scale = 256 * Math.pow(2, zoom);
  const toWorld = (lo, la) => {
    const x = ((lo + 180) / 360) * scale;
    const s = Math.sin((la * Math.PI) / 180);
    const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale;
    return [x, y];
  };
  const [px, py] = toWorld(lng, lat);
  const [cx, cy] = toWorld(centerLng, centerLat);
  return { x: width / 2 + (px - cx), y: height / 2 + (py - cy) };
}

async function testMode(browser, { blockGoogle, mobile, screenshotPath }) {
  const page = await browser.newPage();
  const vp = mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 800 };
  await page.setViewport(vp);
  if (blockGoogle) {
    await page.setRequestInterception(true);
    page.on('request', req => {
      if (req.url().includes('maps.googleapis.com')) req.abort();
      else req.continue();
    });
  }
  await page.goto('http://127.0.0.1:5173', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(
    (exp) => window.mapProvider === exp && (window.radarMap?.declutterStats?.drawn || 0) > 5,
    { timeout: 25000 },
    blockGoogle ? 'maplibre' : 'google'
  );
  await page.evaluate(() => {
    window.radarMap.map.jumpTo({ center: [77.575, 12.976], zoom: 14 });
  });
  await sleep(2500);

  // Pick a visible bus near the center of the viewport (not under top header / left rail)
  const target = await page.evaluate((w, h) => {
    if (window.mapProvider === 'maplibre' && Array.isArray(window.radarMap?.overlayHitBoxes)) {
      for (const hb of window.radarMap.overlayHitBoxes) {
        const sx = Math.round(hb.x + hb.w / 2);
        const sy = Math.round(hb.y + hb.h / 2);
        if (sx > 120 && sx < w - 60 && sy > 180 && sy < h - 90) {
          return { id: hb.id, route: hb.label || '', sx, sy };
        }
      }
    }
    const b = window.radarMap.map.getBounds();
    const z = window.radarMap.map.getZoom();
    const cLng = (b.getWest() + b.getEast()) / 2;
    const cLat = (b.getSouth() + b.getNorth()) / 2;
    const scale = 256 * Math.pow(2, z);
    const toW = (lo, la) => {
      const s = Math.sin((la * Math.PI) / 180);
      return [((lo + 180) / 360) * scale, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale];
    };
    const [cx, cy] = toW(cLng, cLat);
    for (const tr of window.radarMap.interpolator.busTracks.values()) {
      if (tr.isParkedAge || (tr.ageSec || 0) > 1800) continue;
      const [px, py] = toW(tr.lng, tr.lat);
      const sx = w / 2 + (px - cx);
      const sy = h / 2 + (py - cy);
      if (sx > 120 && sx < w - 60 && sy > 170 && sy < h - 90) {
        return { id: tr.id, route: tr.route, sx: Math.round(sx), sy: Math.round(sy) };
      }
    }
    return null;
  }, vp.width, vp.height);

  assert(target, `No in-view bus found in ${blockGoogle ? 'maplibre' : 'google'} ${mobile ? 'mobile' : 'desktop'}`);

  if (mobile) await page.touchscreen.tap(target.sx, target.sy);
  else await page.mouse.click(target.sx, target.sy);

  await page.waitForFunction(() => Boolean(document.getElementById('bus-card-root')) && document.getElementById('drawer-panel')?.classList.contains('open'), { timeout: 6000 });
  await page.waitForFunction(() => {
    const ns = document.getElementById('bus-card-next-stop')?.textContent?.trim() || '';
    return ns.length > 0 && !ns.includes('Loading');
  }, { timeout: 8000 }).catch(() => {});
  await sleep(1200);
  await page.screenshot({ path: screenshotPath });

  const cardInfo = await page.evaluate(() => ({
    open: document.getElementById('drawer-panel')?.classList.contains('open'),
    routeBadge: document.querySelector('#bus-card-root .route-badge')?.textContent?.trim() || '',
    nextStop: document.getElementById('bus-card-next-stop')?.textContent?.trim() || '',
    nextEta: document.getElementById('bus-card-next-eta')?.textContent?.trim() || '',
    speed: document.getElementById('bus-card-speed-main')?.textContent?.trim() || '',
    stopsCount: document.querySelectorAll('#bus-stop-timeline .stop-tl-item').length,
    hasRouteLine: window.mapProvider === 'google'
      ? (window.radarMap?.routePathCoords?.length || 0) >= 2
      : Boolean(window.radarMap?.lastRouteData?.points?.length >= 2 || window.radarMap?.map?.getLayer('selected-route-line'))
  }));
  assert(cardInfo.open && cardInfo.routeBadge.length > 0, `Bus card failed to open: ${JSON.stringify(cardInfo)}`);
  assert(cardInfo.speed.length > 0, `Speed missing: ${JSON.stringify(cardInfo)}`);
  assert(cardInfo.nextStop.length > 0 && !cardInfo.nextStop.includes('Loading'), `Next stop stuck loading: ${JSON.stringify(cardInfo)}`);
  assert(cardInfo.nextEta.length > 0, `ETA missing: ${JSON.stringify(cardInfo)}`);

  // Assert non-selected buses keep opacity >= 0.6 (no blur/dimming of map)
  const minNonSelectedOpacity = await page.evaluate(() => {
    let minOp = 1;
    for (const tr of window.radarMap.interpolator.busTracks.values()) {
      if (tr.isParkedAge || (tr.ageSec || 0) > 1800) continue;
      if (Number.isFinite(tr.opacity) && tr.opacity < minOp) minOp = tr.opacity;
    }
    return minOp;
  });
  assert(minNonSelectedOpacity >= 0.6, `Non-selected bus opacity dropped below 0.6: ${minNonSelectedOpacity}`);

  // Theme toggle while card is open must keep card open
  if (!blockGoogle && !mobile) {
    await page.click('#rail-theme');
    await sleep(1500);
    const stillOpen = await page.evaluate(() => Boolean(document.getElementById('bus-card-root')) && document.getElementById('drawer-panel')?.classList.contains('open'));
    assert(stillOpen, 'Bus card closed after theme switch');
  }

  // Test Stop Card via stop click handler
  await page.evaluate(() => {
    window.radarMap?.onStopClick({ stopid: '20545', name: 'Kempegowda Bus Station', lat: 12.977, lng: 77.571 });
  });
  await page.waitForFunction(() => Boolean(document.getElementById('stop-card-root')), { timeout: 5000 });
  await sleep(800);
  const stopName = await page.evaluate(() => document.getElementById('stop-card-name')?.textContent?.trim() || '');
  assert(stopName.length > 0, 'Stop card failed to render');

  await page.close();
  return { mode: blockGoogle ? 'maplibre' : 'google', device: mobile ? 'mobile' : 'desktop', target, cardInfo, stopName };
}

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
try {
  const results = [];
  results.push(await testMode(browser, { blockGoogle: false, mobile: false, screenshotPath: 'docs/screens/card_google_desktop.png' }));
  results.push(await testMode(browser, { blockGoogle: false, mobile: true, screenshotPath: 'docs/screens/card_google_mobile.png' }));
  results.push(await testMode(browser, { blockGoogle: true, mobile: false, screenshotPath: 'docs/screens/card_maplibre_desktop.png' }));
  results.push(await testMode(browser, { blockGoogle: true, mobile: true, screenshotPath: 'docs/screens/card_maplibre_mobile.png' }));
  console.log(JSON.stringify({ results, pass: true }, null, 2));
} finally {
  await browser.close();
}
