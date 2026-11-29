# Verification Results Log

| Metric | Target | Phase 0 Baseline | Phase 1 (Backend) | Phase 2 (Frontend) | Phase 3 (Final) |
| --- | --- | --- | --- | --- | --- |
| Live / Delayed / Parked | Match upstream | `2413 / 557 / 284` | `1236 / 92 / 7` (32s boot) | TBD | TBD |
| Headline == Drawn | Exact match | `2414` vs `353` (clipped) | `—` | TBD | TBD |
| Backend RSS | `<= 300 MB` (< 512) | `329.6 MB` | **`242.0 MB`** | TBD | TBD |
| Event-loop delay p99 | `< 50 ms` | `25.2 ms` | **`24.15 ms`** | TBD | TBD |
| Live-route poll p50 / p95 | `<= 45 s` / `<= 90 s` | `1 s` / `1 s` (short run) | warming (`122` polls) | TBD | TBD |
| Fix age `<= 60 s` share | Higher | `43.4%` (`1290/2970`) | **`82.6%`** (`1103/1335`) | TBD | TBD |
| Speed ratio p90 | `<= 1.15` | `1.15` (pre-rebuild) | `—` | TBD | TBD |
| Hidden-tab non-fade jumps | `0` | `0` | `—` | TBD | TBD |
| SSE bytes / client / min | Measured | `0` (not yet SSE) | `154,200 B` snapshot | TBD | TBD |
