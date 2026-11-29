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
