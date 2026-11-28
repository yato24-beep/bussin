# Self-Hosting a Bengaluru PMTiles Basemap Extract

To remove the third-party OpenFreeMap dependency in production while staying free and unlimited:

1. **Extract Bengaluru bounding box** (`77.30, 12.70, 77.90, 13.25`) from a Planet/India OpenMapTiles/Protomaps `.pmtiles` build using the `pmtiles` CLI:
   ```bash
   pmtiles extract https://build.protomaps.com/<YYYYMMDD>.pmtiles bengaluru.pmtiles \
     --bbox=77.30,12.70,77.90,13.25 --maxzoom=15
   ```
   A Bengaluru extract is typically ~35–55 MB.

2. **Host `bengaluru.pmtiles` on any static object store / CDN** supporting HTTP `Range` requests (Cloudflare R2, Netlify/Cloudflare Pages static assets if `< 25 MB`, or GitHub Releases / S3) with `Access-Control-Allow-Origin: *` and `Access-Control-Expose-Headers: Content-Length, Content-Range`.

3. **Register the `pmtiles` protocol in MapLibre GL JS** (`pmtiles` npm package):
   ```js
   import { Protocol } from 'pmtiles';
   const protocol = new Protocol();
   maplibregl.addProtocol('pmtiles', protocol.tile);
   ```
   Point the MapLibre style's vector source `url` to `pmtiles://https://<your-cdn>/bengaluru.pmtiles` and self-host glyph PBFs + sprites alongside the frontend.
