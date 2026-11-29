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


## Final Coverage, Saturated Icons, Pill Decluttering, Dark Reload & Card Details (2026-11-29)

| Check | Result | Evidence |
| --- | --- | --- |
| Region Coverage (`/debug/region?bbox=77.20,12.55,77.95,13.00&class=express`) | `totalInBbox: 276` (`le60=54, le300=201, le1800=21, gt1800=3`), `65` routes; `perClassStaleOver5m`: `standard shareGt5m=0.069 (avgReceiptAgeSec=403s vs avgPollAgeSec=146s)`, `ac 0.107 (263s vs 153s)`, `express 0.118 (464s vs 191s)`, `feeder 0.054 (466s vs 127s)` | BMTC's own `lastrefreshon` is already `4.4–7.8 min` old at receipt for stale fixes; `CHALO_*` missing limits polling to BMTC `<= 8 req/s` (`liveRoutePollIntervalSec: p50=41s / p95=93s`) |
| Global Coverage (`/debug/coverage`) | `seenLast5m: 2250`, `seenLast30m: 2449`, `parkedGt30m: 28`, `standard=1705, ac=272, express=416, feeder=56`, `dropReasons: { notNewer: 0, invalidCoords: 0, noiseJump: 0, dedupedByPlate: 0, staleOver30m: 28 }` | `rssMB: 441.3`, `eventLoopDelayMs.p99: 24.77` |
| Basemap Fallback & Badge (`test_maps_fallback.mjs`) | **PASS** (`Google` `tracks=2582, drawn=1693`; blocked fallback `1256 ms` -> `CARTO` `distinctBuckets=389, nonBaseRatio=0.885`; `"Try Google again"` -> `Google`) | `docs/screens/basemap_google.png`, `docs/screens/basemap_fallback.png` |
| Bus & Stop Card Details (`test_click_cards.mjs`) | **PASS** (Google desktop: `401-K`, `Mahalakshmi Layout Entrance`, `<1–2 min`, `15 km/h`, `42` stops, route line; Google mobile: `KBS-3A`, `33` stops; MapLibre desktop: `250-A`, `30` stops; MapLibre mobile: `155`, `12` stops; Stop Card `/api/stop/:id/arrivals`) | `docs/screens/card_google_desktop.png`, `docs/screens/card_google_mobile.png`, `docs/screens/card_maplibre_desktop.png`, `docs/screens/card_maplibre_mobile.png` |
| Saturated Icons & Exact Pill Collision (`test_bus_icons_pixels.mjs`) | **PASS** (`z10`: `2260` badges / `57` pills; `z12`: `2090` badges / `185` pills, `stdBlue=485005, acGreen=97037, expOrange=110679, fdrPurple=3634`; `z15`: `255` badges / `88` pills) | `docs/screens/item5_z10.png`, `docs/screens/item5_z12.png`, `docs/screens/item5_z15.png` |
| Theme Toggle & Dark Reload (`test_theme_toggle.mjs`) | **PASS** (`dark lum=78, drawn=632` -> `light lum=207, drawn=632` -> `dark lum=79, drawn=569` -> dark reload `drawn=572`) | `docs/screens/theme_dark.png`, `docs/screens/theme_light.png`, `docs/screens/theme_dark2.png` |
| Classifier Unit Tests (`test_classifier.mjs`) | **PASS** (`13/13` cases) | — |


## CARTO Primary + OpenFreeMap Fallback Migration (2026-11-29)

| Check | Result | Evidence |
| --- | --- | --- |
| CARTO Primary & OpenFreeMap Fallback (`test_maps_fallback.mjs`) | **PASS** (`CARTO`: `drawn=284`, `checked=1817`, `moved=729`, `distinctBuckets=280`, `nonBaseRatio=0.933`; `OpenFreeMap` fallback: `distinctBuckets=284`, `nonBaseRatio=0.623`) | `docs/screens/carto_primary.png`, `docs/screens/ofm_fallback.png` |
| Bus & Stop Card Clicks (`test_click_cards.mjs`) | **PASS** (Desktop `G-7`, `28` stops, `hasRouteLine=true`; Mobile `210-N`, `25` stops, `hasRouteLine=true`; Stop Card `Kempegowda Bus Station`) | — |
| Bus Icons & Pixels (`test_bus_icons_pixels.mjs`) | **PASS** (`z10`: `1908` drawn, `stdBlue=227923, acGreen=13942, expOrange=77042, fdrPurple=23512, whiteBadge=294197`; `z12`: `1137` drawn; `z15`: `51` drawn) | — |
| Theme Toggle & Dark Reload (`test_theme_toggle.mjs`) | **PASS** (`dark lum=43, drawn=117` -> `light lum=231, drawn=122` -> `dark lum=43, drawn=122` -> dark reload `provider=carto, theme=dark, drawn=332`) | — |
| Instant Load (`test_load_time.mjs` on `:4173`) | **PASS** (Cold: `1368 ms` wall / `646 ms` perfLoadMs, `drawn=203, tracks=1988`; Repeat: `577 ms` wall / `86 ms` perfLoadMs, `drawn=203, tracks=1989`) | — |
| Classifier Unit Tests (`test_classifier.mjs`) | **PASS** (`13/13` cases) | — |
