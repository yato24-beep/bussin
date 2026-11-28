/**
 * Benchmarking Suite for Render Strategies A, B, and C
 * Evaluates under identical load (3,000 buses, 4x CPU throttle)
 */
import { MapboxOverlay } from '@deck.gl/mapbox';
import { IconLayer, TextLayer } from '@deck.gl/layers';

export class RenderBenchmark {
  constructor(map, buses) {
    this.map = map;
    this.buses = buses; // Array of 3000 mock/real buses
  }

  // Strategy A: GeoJSON source.setData every frame (60fps)
  async runStrategyA(durationMs = 5000) {
    const map = this.map;
    let frameCount = 0;
    const intervals = [];
    let lastTime = performance.now();
    let animId = null;
    let running = true;
    let longTasks = 0;

    const obs = new PerformanceObserver((list) => {
      longTasks += list.getEntries().length;
    });
    try { obs.observe({ entryTypes: ['longtask'] }); } catch {}

    const source = map.getSource('buses');
    const geoJson = {
      type: 'FeatureCollection',
      features: this.buses.map(b => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [b.lng, b.lat] },
        properties: { route: b.route, heading: b.heading, isExpress: b.isExpress }
      }))
    };

    const startTime = performance.now();
    await new Promise(resolve => {
      const loop = (now) => {
        if (!running) return;
        const dt = now - lastTime;
        lastTime = now;
        intervals.push(dt);
        frameCount++;

        // Jitter coordinates slightly to simulate movement
        for (let i = 0; i < geoJson.features.length; i++) {
          geoJson.features[i].geometry.coordinates[0] += 0.00001;
        }

        if (source) source.setData(geoJson);

        if (now - startTime >= durationMs) {
          running = false;
          resolve();
          return;
        }
        animId = requestAnimationFrame(loop);
      };
      animId = requestAnimationFrame(loop);
    });

    try { obs.disconnect(); } catch {}
    intervals.sort((a, b) => a - b);
    return {
      strategy: 'A (GeoJSON setData 60fps)',
      fps: Math.round((frameCount * 1000) / durationMs),
      p95FrameMs: intervals[Math.floor(intervals.length * 0.95)]?.toFixed(1) || '0',
      maxFrameMs: intervals[intervals.length - 1]?.toFixed(1) || '0',
      longTasks
    };
  }

  // Strategy B: GeoJSON source.setData throttled to 20fps with viewport bbox cull
  async runStrategyB(durationMs = 5000) {
    const map = this.map;
    let frameCount = 0;
    const intervals = [];
    let lastTime = performance.now();
    let lastSetDataTime = 0;
    let running = true;
    let longTasks = 0;

    const obs = new PerformanceObserver((list) => {
      longTasks += list.getEntries().length;
    });
    try { obs.observe({ entryTypes: ['longtask'] }); } catch {}

    const source = map.getSource('buses');
    const startTime = performance.now();

    await new Promise(resolve => {
      const loop = (now) => {
        if (!running) return;
        const dt = now - lastTime;
        lastTime = now;
        intervals.push(dt);
        frameCount++;

        // Throttle setData to ~20fps (every 50ms) and cull to viewport bbox + margin
        if (now - lastSetDataTime >= 50) {
          lastSetDataTime = now;
          const bounds = map.getBounds();
          const margin = 0.05; // degree buffer
          const west = bounds.getWest() - margin;
          const east = bounds.getEast() + margin;
          const south = bounds.getSouth() - margin;
          const north = bounds.getNorth() + margin;

          const visibleBuses = this.buses.filter(b => 
            b.lng >= west && b.lng <= east &&
            b.lat >= south && b.lat <= north
          );

          const geoJson = {
            type: 'FeatureCollection',
            features: visibleBuses.map(b => ({
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [b.lng + 0.00001, b.lat] },
              properties: { route: b.route, heading: b.heading, isExpress: b.isExpress }
            }))
          };
          if (source) source.setData(geoJson);
        }

        if (now - startTime >= durationMs) {
          running = false;
          resolve();
          return;
        }
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });

    try { obs.disconnect(); } catch {}
    intervals.sort((a, b) => a - b);
    return {
      strategy: 'B (GeoJSON setData 20fps + bbox cull)',
      fps: Math.round((frameCount * 1000) / durationMs),
      p95FrameMs: intervals[Math.floor(intervals.length * 0.95)]?.toFixed(1) || '0',
      maxFrameMs: intervals[intervals.length - 1]?.toFixed(1) || '0',
      longTasks
    };
  }

  // Strategy C: deck.gl MapboxOverlay (IconLayer + TextLayer)
  async runStrategyC(durationMs = 5000) {
    const map = this.map;
    let frameCount = 0;
    const intervals = [];
    let lastTime = performance.now();
    let running = true;
    let longTasks = 0;

    const obs = new PerformanceObserver((list) => {
      longTasks += list.getEntries().length;
    });
    try { obs.observe({ entryTypes: ['longtask'] }); } catch {}

    const overlay = new MapboxOverlay({
      interleaved: false
    });
    map.addControl(overlay);

    const busData = this.buses.map(b => ({ ...b }));
    const startTime = performance.now();

    await new Promise(resolve => {
      const loop = (now) => {
        if (!running) return;
        const dt = now - lastTime;
        lastTime = now;
        intervals.push(dt);
        frameCount++;

        for (let i = 0; i < busData.length; i++) {
          busData[i].lng += 0.00001;
        }

        overlay.setProps({
          layers: [
            new IconLayer({
              id: 'bus-icons',
              data: busData,
              getPosition: d => [d.lng, d.lat],
              getIcon: d => ({
                url: '/icon-192.svg',
                width: 48,
                height: 24,
                anchorY: 12
              }),
              getSize: 28,
              getAngle: d => 360 - d.heading,
              updateTriggers: {
                getPosition: frameCount
              }
            }),
            new TextLayer({
              id: 'bus-labels',
              data: busData,
              getPosition: d => [d.lng, d.lat],
              getText: d => d.route,
              getSize: 12,
              getColor: [255, 255, 255, 255],
              fontFamily: 'Barlow Semi Condensed, sans-serif',
              fontWeight: 600,
              updateTriggers: {
                getPosition: frameCount
              }
            })
          ]
        });

        if (now - startTime >= durationMs) {
          running = false;
          resolve();
          return;
        }
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });

    try { obs.disconnect(); } catch {}
    map.removeControl(overlay);

    intervals.sort((a, b) => a - b);
    return {
      strategy: 'C (deck.gl MapboxOverlay)',
      fps: Math.round((frameCount * 1000) / durationMs),
      p95FrameMs: intervals[Math.floor(intervals.length * 0.95)]?.toFixed(1) || '0',
      maxFrameMs: intervals[intervals.length - 1]?.toFixed(1) || '0',
      longTasks
    };
  }
}
