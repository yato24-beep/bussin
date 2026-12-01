import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CONFIG } from './src/config.js';

/**
 * Secure backend map proxy for CARTO (default) and OpenFreeMap (opt-in fallback).
 * Every style URL explicitly prefixes assets with /api/map/carto/... or /api/map/ofm/...
 * so style, tiles, sprites, and glyphs always route to the same upstream.
 * CARTO API key is kept strictly server-side.
 */

class MapProxyService {
  constructor(maxCacheBytes = 40 * 1024 * 1024) {
    this.maxCacheBytes = maxCacheBytes;
    this.currentCacheBytes = 0;
    this.cache = new Map();
    this.inFlight = new Map();
    this.defaultProvider = (CONFIG.BASEMAP_PROVIDER || 'carto').toLowerCase() === 'openfreemap' ? 'ofm' : 'carto';
    this.ofmTileTemplate = null;
    this.cartoAssets = {}; // theme -> { spriteBase, glyphsTemplate, tileTemplate }

    this.currentMonth = new Date().toISOString().slice(0, 7);
    this.monthlyTileRequests = 0;
    this.loadTileUsage();
  }

  loadTileUsage() {
    try {
      if (fs.existsSync(CONFIG.TILE_USAGE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CONFIG.TILE_USAGE_FILE, 'utf8'));
        if (raw.month === this.currentMonth) {
          this.monthlyTileRequests = raw.tileRequests || 0;
        }
      }
    } catch {}
  }

  saveTileUsage() {
    try {
      const dir = path.dirname(CONFIG.TILE_USAGE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CONFIG.TILE_USAGE_FILE, JSON.stringify({
        month: this.currentMonth,
        tileRequests: this.monthlyTileRequests,
        lastSaved: new Date().toISOString()
      }, null, 2));
    } catch {}
  }

  recordTileRequest() {
    const nowMonth = new Date().toISOString().slice(0, 7);
    if (nowMonth !== this.currentMonth) {
      this.currentMonth = nowMonth;
      this.monthlyTileRequests = 0;
    }
    this.monthlyTileRequests++;
    if (this.monthlyTileRequests % 50 === 0) {
      this.saveTileUsage();
    }
    if (this.defaultProvider === 'carto' && this.monthlyTileRequests >= 900000) {
      console.warn(`[MapProxy] Monthly CARTO tile threshold reached (${this.monthlyTileRequests}). Switching default to OpenFreeMap.`);
      this.defaultProvider = 'ofm';
    }
  }

  getProvider() {
    return this.defaultProvider === 'ofm' ? 'openfreemap' : 'carto';
  }

  getMonthlyTileRequests() {
    return this.monthlyTileRequests;
  }

  getCache(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    entry.lastAccessed = Date.now();
    return entry;
  }

  setCache(key, data, contentType) {
    const size = data.length || data.byteLength || 0;
    if (size > 3 * 1024 * 1024) return;

    while (this.currentCacheBytes + size > this.maxCacheBytes && this.cache.size > 0) {
      const oldestKey = this.cache.keys().next().value;
      const oldestEntry = this.cache.get(oldestKey);
      if (oldestEntry) this.currentCacheBytes -= oldestEntry.size;
      this.cache.delete(oldestKey);
    }

    const hash = crypto.createHash('md5').update(data).digest('hex').slice(0, 16);
    this.cache.set(key, { data, contentType, etag: `W/"${hash}"`, size, lastAccessed: Date.now() });
    this.currentCacheBytes += size;
  }

  async fetchUpstream(upstreamUrl, isBinary = true, timeoutMs = 8000) {
    if (this.inFlight.has(upstreamUrl)) {
      return this.inFlight.get(upstreamUrl);
    }

    const promise = (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = {
          'User-Agent': CONFIG.MAP_USER_AGENT,
          'Accept': isBinary ? '*/*' : 'application/json'
        };
        if (CONFIG.CARTO_REFERER) headers['Referer'] = CONFIG.CARTO_REFERER;

        const res = await fetch(upstreamUrl, { headers, signal: controller.signal });
        if (!res.ok) {
          throw new Error(`Upstream HTTP ${res.status}`);
        }

        const contentType = res.headers.get('content-type') || (isBinary ? 'application/octet-stream' : 'application/json');
        const body = isBinary ? Buffer.from(await res.arrayBuffer()) : await res.text();
        return { body, contentType };
      } catch (err) {
        const sanitized = (err.message || 'Upstream fetch failed').replace(/([?&](api_)?key=)[^&]+/gi, '$1[REDACTED]');
        throw new Error(sanitized);
      } finally {
        clearTimeout(timeoutId);
        this.inFlight.delete(upstreamUrl);
      }
    })();

    this.inFlight.set(upstreamUrl, promise);
    return promise;
  }

  async resolveOfmTileTemplate(style) {
    if (this.ofmTileTemplate) return this.ofmTileTemplate;
    const tjUrl = style?.sources?.openmaptiles?.url;
    if (tjUrl) {
      try {
        const { body } = await this.fetchUpstream(tjUrl, false, 8000);
        const tj = JSON.parse(body);
        if (tj?.tiles?.[0]) {
          this.ofmTileTemplate = tj.tiles[0];
          return this.ofmTileTemplate;
        }
      } catch {}
    }
    return 'https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf';
  }

  rewriteStyle(rawJson, baseProxyUrl, provider, theme = 'light') {
    const style = JSON.parse(rawJson);
    const prefix = `${baseProxyUrl}/${provider}`;

    style.sprite = `${prefix}/sprite?theme=${theme}`;
    style.glyphs = `${prefix}/fonts/{fontstack}/{range}.pbf`;

    if (style.sources) {
      for (const [, sVal] of Object.entries(style.sources)) {
        if (sVal.type === 'vector') {
          delete sVal.url;
          sVal.tiles = [`${prefix}/tiles/{z}/{x}/{y}.mvt`];
        }
      }
    }

    return JSON.stringify(style);
  }
}

export const mapProxyService = new MapProxyService();

export function createMapProxyRouter(express) {
  const router = express.Router();

  const handleStyle = async (req, res, explicitProvider) => {
    const theme = (req.query.theme || 'light').toLowerCase() === 'dark' ? 'dark' : 'light';
    let provider = explicitProvider === 'ofm' || explicitProvider === 'openfreemap' ? 'ofm' : 'carto';

    if (provider === 'carto' && !CONFIG.CARTO_API_KEY) {
      console.warn('[MapProxy] CARTO_API_KEY missing; falling back to OpenFreeMap.');
      provider = 'ofm';
    }

    try {
      const cacheKey = `style_${provider}_${theme}.json`;
      const ifNoneMatch = req.headers['if-none-match'];
      const cached = mapProxyService.getCache(cacheKey);
      if (cached) {
        if (ifNoneMatch && ifNoneMatch === cached.etag) return res.status(304).end();
        res.setHeader('Content-Type', cached.contentType);
        res.setHeader('ETag', cached.etag);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.send(cached.data);
      }

      const upstreamUrl = provider === 'ofm'
        ? (theme === 'dark' ? 'https://tiles.openfreemap.org/styles/dark' : 'https://tiles.openfreemap.org/styles/positron')
        : `https://basemaps.cartocdn.com/gl/${theme === 'dark' ? 'dark-matter-gl-style' : 'voyager-gl-style'}/style.json?api_key=${CONFIG.CARTO_API_KEY}`;

      const { body } = await mapProxyService.fetchUpstream(upstreamUrl, false);
      const parsedStyle = JSON.parse(body);
      if (provider === 'ofm') {
        await mapProxyService.resolveOfmTileTemplate(parsedStyle);
      } else {
        const firstVec = Object.values(parsedStyle.sources || {}).find(s => s.type === 'vector');
        mapProxyService.cartoAssets[theme] = {
          spriteBase: (parsedStyle.sprite || '').split('?')[0],
          glyphsTemplate: (parsedStyle.glyphs || '').split('?')[0],
          tileTemplate: (firstVec?.tiles?.[0] || '').split('?')[0]
        };
      }

      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
      const host = req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3001';
      const baseProxyUrl = `${proto}://${host}/api/map`;
      const rewritten = mapProxyService.rewriteStyle(body, baseProxyUrl, provider, theme);

      mapProxyService.setCache(cacheKey, Buffer.from(rewritten), 'application/json; charset=utf-8');
      const fresh = mapProxyService.getCache(cacheKey);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('ETag', fresh.etag);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(rewritten);
    } catch (err) {
      res.status(502).json({ error: 'Failed to fetch map style' });
    }
  };

  router.get('/style.json', (req, res) => {
    const p = req.query.provider || mapProxyService.defaultProvider;
    return handleStyle(req, res, p);
  });

  router.get('/:provider/style.json', (req, res) => {
    if (req.params.provider !== 'carto' && req.params.provider !== 'ofm') return res.status(404).end();
    return handleStyle(req, res, req.params.provider);
  });

  router.get('/:provider/sprite:suffix', async (req, res) => {
    const provider = req.params.provider;
    const suffix = req.params.suffix || '';
    const theme = (req.query.theme || 'light').toLowerCase() === 'dark' ? 'dark' : 'light';
    if ((provider !== 'carto' && provider !== 'ofm') || !/^(@2x)?\.(json|png)$/.test(suffix)) {
      return res.status(400).end();
    }

    try {
      const cacheKey = `sprite_${provider}_${theme}${suffix}`;
      const ifNoneMatch = req.headers['if-none-match'];
      const cached = mapProxyService.getCache(cacheKey);
      if (cached) {
        if (ifNoneMatch && ifNoneMatch === cached.etag) return res.status(304).end();
        res.setHeader('Content-Type', cached.contentType);
        res.setHeader('ETag', cached.etag);
        res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
        return res.send(cached.data);
      }

      const styleSlug = theme === 'dark' ? 'dark-matter-gl-style' : 'voyager-gl-style';
      const cartoSpriteBase = mapProxyService.cartoAssets[theme]?.spriteBase || `https://tiles.basemaps.cartocdn.com/v/20261118-01/gl/${styleSlug}/sprite`;
      const upstreamUrl = provider === 'ofm'
        ? `https://tiles.openfreemap.org/sprites/ofm_f384/ofm${suffix}`
        : `${cartoSpriteBase}${suffix}?key=${CONFIG.CARTO_API_KEY}`;

      const { body, contentType } = await mapProxyService.fetchUpstream(upstreamUrl, true);
      mapProxyService.setCache(cacheKey, body, contentType);
      const fresh = mapProxyService.getCache(cacheKey);
      res.setHeader('Content-Type', contentType);
      res.setHeader('ETag', fresh.etag);
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
      res.send(body);
    } catch {
      res.status(502).end();
    }
  });

  router.get('/:provider/fonts/:fontstack/:range.pbf', async (req, res) => {
    const provider = req.params.provider;
    let { fontstack, range } = req.params;
    if ((provider !== 'carto' && provider !== 'ofm') || !/^\d+-\d+$/.test(range) || !/^[a-zA-Z0-9\s,\-_%]+$/.test(fontstack)) {
      return res.status(400).end();
    }

    const resolvedFont = fontstack.toLowerCase().includes('barlow') ? 'Open Sans Bold' : fontstack;
    try {
      const cacheKey = `fonts_${provider}_${resolvedFont}_${range}`;
      const ifNoneMatch = req.headers['if-none-match'];
      const cached = mapProxyService.getCache(cacheKey);
      if (cached) {
        if (ifNoneMatch && ifNoneMatch === cached.etag) return res.status(304).end();
        res.setHeader('Content-Type', cached.contentType);
        res.setHeader('ETag', cached.etag);
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
        return res.send(cached.data);
      }

      const encodedFont = encodeURIComponent(resolvedFont);
      const cartoGlyphs = mapProxyService.cartoAssets.light?.glyphsTemplate || mapProxyService.cartoAssets.dark?.glyphsTemplate || 'https://tiles.basemaps.cartocdn.com/v/20261118-01/fonts/{fontstack}/{range}.pbf';
      const upstreamUrl = provider === 'ofm'
        ? `https://tiles.openfreemap.org/fonts/${encodedFont}/${range}.pbf`
        : `${cartoGlyphs.replace('{fontstack}', encodedFont).replace('{range}', range)}?key=${CONFIG.CARTO_API_KEY}`;

      const { body } = await mapProxyService.fetchUpstream(upstreamUrl, true);
      mapProxyService.setCache(cacheKey, body, 'application/x-protobuf');
      const fresh = mapProxyService.getCache(cacheKey);
      res.setHeader('Content-Type', 'application/x-protobuf');
      res.setHeader('ETag', fresh.etag);
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      res.send(body);
    } catch {
      res.status(502).end();
    }
  });

  router.get('/:provider/tiles/:z/:x/:y.mvt', async (req, res) => {
    const provider = req.params.provider;
    const z = parseInt(req.params.z, 10);
    const x = parseInt(req.params.x, 10);
    const y = parseInt(req.params.y, 10);

    if ((provider !== 'carto' && provider !== 'ofm') || isNaN(z) || isNaN(x) || isNaN(y) || z < 0 || z > 22 || x < 0 || y < 0) {
      return res.status(400).end();
    }
    const maxCoord = Math.pow(2, z);
    if (x >= maxCoord || y >= maxCoord) return res.status(400).end();

    try {
      const cacheKey = `tile_${provider}_${z}_${x}_${y}`;
      const ifNoneMatch = req.headers['if-none-match'];
      const cached = mapProxyService.getCache(cacheKey);
      if (cached) {
        if (ifNoneMatch && ifNoneMatch === cached.etag) return res.status(304).end();
        res.setHeader('Content-Type', cached.contentType);
        res.setHeader('ETag', cached.etag);
        res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
        return res.send(cached.data);
      }

      if (provider === 'carto') mapProxyService.recordTileRequest();

      const cartoTile = mapProxyService.cartoAssets.light?.tileTemplate || mapProxyService.cartoAssets.dark?.tileTemplate || 'https://tiles.basemaps.cartocdn.com/v/20261118-01/vectortiles/carto.streets/v2/{z}/{x}/{y}.mvt';
      const upstreamUrl = provider === 'ofm'
        ? (mapProxyService.ofmTileTemplate || 'https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf').replace('{z}', z).replace('{x}', x).replace('{y}', y)
        : `${cartoTile.replace('{z}', z).replace('{x}', x).replace('{y}', y)}?key=${CONFIG.CARTO_API_KEY}`;

      const { body } = await mapProxyService.fetchUpstream(upstreamUrl, true);
      mapProxyService.setCache(cacheKey, body, 'application/x-protobuf');
      const fresh = mapProxyService.getCache(cacheKey);
      res.setHeader('Content-Type', 'application/x-protobuf');
      res.setHeader('ETag', fresh.etag);
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
      res.send(body);
    } catch {
      res.status(502).end();
    }
  });

  return router;
}
