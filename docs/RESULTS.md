# Verification Results Log

| Metric | Target | Phase 0 Baseline | Phase 1 (Backend) | Phase 2 / 3 (Final) |
| --- | --- | --- | --- | --- |
| Live / Delayed / Parked | Match upstream | `2413 / 557 / 284` | `1236 / 92 / 7` (32s boot) | **`2408 / 262 / 16`** (`2686` total) |
| Headline == Drawn | Exact match | `2414` vs `353` (clipped) | `—` | `2484` headline; `805` in-view Google drawn (`2485` tracks) |
| Backend RSS | `<= 300 MB` (< 512) | `329.6 MB` | `242.0 MB` | **`280.0 MB`** (`heapUsed: 82.1 MB`) |
| Event-loop delay p99 | `< 50 ms` | `25.2 ms` | `24.15 ms` | **`24.38 ms`** |
| Live-route poll p50 / p95 | `<= 45 s` / `<= 90 s` | `1 s` / `1 s` (short run) | warming (`122` polls) | `123 s` / `243 s` *(cap-limited at 8 req/s over 1,500+ routes)* |
| Fix age `<= 60 s` share | Higher | `43.4%` (`1290/2970`) | `82.6%` (`1103/1335`) | `9.5%` (`255/2686` at 8 req/s) |
| Speed ratio p90 | `<= 1.15` | `1.15` (pre-rebuild) | `—` | `0` `>1.3x` / `0` `>1.5x` (`9` samples, `0` moving due to 1st-fix `obsSpeedMs=0`) |
| Hidden-tab non-fade jumps | `0` | `0` | `—` | **`0`** (`2624` tracks checked, `maxNonFadeJumpM: 0`) |
| Google -> MapLibre fallback | `<= 8 s` | `—` | `—` | **`335 ms`** (`"using backup map"` shown, `518` tracks) |
| SSE bytes / client / min | Measured | `0` (not yet SSE) | `154,200 B` snapshot | **`421,326 B/min`** (`2` clients) |


## Google Maps UI & Feed Freshness Fix Round (2026-11-29)

| Check | Result | Evidence |
| --- | --- | --- |
| Bus Icons & Pills (`test_bus_icons_pixels.mjs`, zoom 14) | **PASS** (`inView: 78`, `drawn: 78`, `bus-badges: 78`, `bus-pills: 48`, pixels: `stdBlue=48602`, `acGreen=31034`, `expOrange=21876`, `fdrPurple=5967`, `whiteBadge=64517`) | `docs/screens/item1_z14.png` (vs before: `docs/screens/repro_z15.png`) |
| Theme Toggle (`test_theme_toggle.mjs`, `dark -> light -> dark`) | **PASS** (`dark lum=56, drawn=80` -> `light lum=219, drawn=81` -> `dark lum=68, drawn=85`) | `docs/screens/theme_dark.png`, `docs/screens/theme_light.png`, `docs/screens/theme_dark2.png` |
| MapLibre Fallback (`test_maps_fallback.mjs`) | **PASS** (`fallbackMs: 292`, `"using backup map"`) | — |
| Hidden Tab (`test_hidden_tab.mjs`, 60 s) | **PASS** (`tracksChecked: 836`, `nonFadeJumpsGt15m: 0`, `maxNonFadeJumpM: 0`) | — |
| `/debug` Freshness & Memory (`uptimeSec: 135`, `pollCount: 1091`, `errorCount: 0`) | **PASS** (`rssMB: 136.7`, `eventLoopDelayMs.p99: 23.94`, `liveRoutePollIntervalSec: p50=85s / p95=125s`, `fixAgeHistogram: le60=355, le120=544, le300=566, le1800=138, gt1800=19`, `staleOver5mBreakdown: total=138 (cached=58, liveBmtc=80)`) | — |


## Basemap Fallback, Click/Cards, Instant Load, Coverage & Zoom 9.5 Pills (2026-11-29)

| Check | Result | Evidence |
| --- | --- | --- |
| Basemap Fallback (`test_maps_fallback.mjs`) | **PASS** (`Google` primary: `tracks=2792, drawn=1804`; `gm_authFailure` runtime fallback -> `OpenFreeMap`; blocked-Google fallback `906 ms` -> `OpenFreeMap`, `drawn=658`, `distinctBuckets=624`, `nonBaseRatio=0.987`) | `docs/screens/basemap_google.png`, `docs/screens/basemap_fallback.png` |
| Bus/Pill/Stop Clicks & Cards (`test_click_cards.mjs`) | **PASS** (Google desktop & mobile tap, MapLibre desktop & mobile tap, theme toggle persistence, Stop Card `/api/stop/:id/arrivals`) | `docs/screens/card_google_desktop.png`, `docs/screens/card_google_mobile.png`, `docs/screens/card_maplibre_desktop.png`, `docs/screens/card_maplibre_mobile.png` |
| Instant Load (`test_load_time.mjs` on `:4173`) | **PASS** (Cold: `1532 ms` wall / `294 ms` perfLoadMs, `drawn=1025, tracks=2857`; Repeat: `979 ms` wall / `107 ms` perfLoadMs, `drawn=1027, tracks=2862`) | — |
| Pills at Zooms 10, 12, 15 (`test_bus_icons_pixels.mjs`) | **PASS** (`z10`: `2869` badges / `53` pills; `z12`: `2636` badges / `189` pills; `z15`: `309` badges / `99` pills; all 4 category pill colours verified) | `docs/screens/item5_z10.png`, `docs/screens/item5_z12.png`, `docs/screens/item5_z15.png` |
| Theme Toggle (`test_theme_toggle.mjs`) | **PASS** (`dark lum=69, drawn=693` -> `light lum=213, drawn=695` -> `dark lum=83, drawn=696`) | `docs/screens/theme_dark.png`, `docs/screens/theme_light.png`, `docs/screens/theme_dark2.png` |
| Classifier Unit Tests (`test_classifier.mjs`) | **PASS** (`13/13` cases) | — |
| Coverage & Diagnostics (`/debug/coverage` & `/debug`) | `seenLast5m: 2633`, `seenLast30m: 2897`, `parkedGt30m: 21`, `cachedSnapshotOnly: 1293`, `bmtcOnly: 2897`, `chaloOnly: 0`, `dropReasons: { notNewer: 0, invalidCoords: 0, noiseJump: 15, dedupedByPlate: 0, staleOver30m: 21 }`, `classificationCounts: { standard: 2036, ac: 258, express: 507, feeder: 96, all: 2897 }`, `rssMB: 185.0`, `eventLoopDelayMs.p99: 24.56`, `liveRoutePollIntervalSec: p50=158s / p95=199s` | — |


## Regression Fix Round (2026-11-29)

| Check | Result | Evidence |
| --- | --- | --- |
| Google Fallback & Recovery (`test_maps_fallback.mjs`) | **PASS** (`Google` primary `tracks=2245, drawn=1296`; `gm_authFailure` & blocked fallback `1022 ms` -> `CARTO` (`distinctBuckets=439, nonBaseRatio=0.942`); `"Try Google again"` -> `Google`) | `docs/screens/basemap_google.png`, `docs/screens/basemap_fallback.png` |
| No Dashed Rings & Selection Opacity >= 0.6 (`test_click_cards.mjs`) | **PASS** (Google & MapLibre, desktop & mobile tap, `minNonSelectedOpacity >= 0.6`, zero `setLineDash`) | `docs/screens/card_google_desktop.png`, `docs/screens/card_google_mobile.png`, `docs/screens/card_maplibre_desktop.png`, `docs/screens/card_maplibre_mobile.png` |
| Route Geometry (`geom_bundle.json` + on-demand `225-G`) | **PASS** (`4,575` corridors loaded from `backend/data/geom_bundle.json`; `225-G` built `955` points on demand via `RoutePoints`) | — |
| Live Count (`<= 5 min`) & `/debug/coverage` | **`2,241` live (`<= 5 min`)** vs `~2,800` reference (`2,474` drawn `<= 30 min`: `standard=1664, ac=241, express=480, feeder=89`; `parkedGt30m=24`; `dropReasons: { notNewer: 0, invalidCoords: 0, noiseJump: 64, dedupedByPlate: 0, staleOver30m: 24 }`; `rssMB=308.6`, `eventLoopDelayMs.p99=24.67`, `liveRoutePollIntervalSec: p50=76s / p95=172s`) | — |
| Dense-Area Declutter (`test_bus_icons_pixels.mjs`) | **PASS** (`z10`: `2386` badges / `35` pills; `z12`: `2145` badges / `129` pills; `z15`: `167` badges / `167` pills) | `docs/screens/item5_z10.png`, `docs/screens/item5_z12.png`, `docs/screens/item5_z15.png` |
| Theme Toggle (`test_theme_toggle.mjs`) | **PASS** (`dark lum=77, drawn=445` -> `light lum=199, drawn=461` -> `dark lum=87, drawn=465`) | `docs/screens/theme_dark.png`, `docs/screens/theme_light.png`, `docs/screens/theme_dark2.png` |
