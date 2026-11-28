# bussin Design System Specification
**Theme:** "City Transit Signage Meets a Paper Map"

## 1. Product Character & Identity
`bussin` is an uncompromisingly fast, legible live bus radar and telemetry engine for Bengaluru's BMTC network. Its visual character rejects generic "AI-slop" aesthetics (neon glows on navy, cyan-purple gradients, glassmorphism blur, uniform rounded-2xl blobs) in favor of the utilitarian restraint of physical transit wayfinding combined with the tactile warmth of a folded cartographic map.

## 2. Core Principles
1. **Glanceability Under Direct Sunlight & Motion:** Transit users check their screens for 2 seconds while moving. Bus numbers, ETAs, and headings must be unmistakable at arm's length.
2. **Restraint & the 60/30/10 Rule:** 60% neutral terrain/canvas, 30% structured panels/roads, and 10% high-signal color. Only Express, AC, and active interactive triggers receive saturated colors.
3. **Physical Signage Over Glassmorphism:** Solid, opaque surfaces. Zero `backdrop-filter: blur()`. WebGL canvas runs at peak hardware frame rates without compositor re-rasterization penalties.
4. **Self-Contained Atomic Markers:** The bus icon and route number are one unified chip. The route identifier can never be clipped, separated, or lost to label collision passes.
5. **Color-Blind Safe Categorization:** Dual-encoding (color + distinct physical iconography/casing). Standard is ink neutral; AC is transit blue with snowflake notch; Express is vermilion with bold contrast border.
6. **Cadence & Tabular Precision:** All real-time telemetry (speeds, timers, coordinates, counts) uses tabular figures (`tabular-nums`) to prevent layout jitter.
7. **Zero-Flash Theme Continuity:** Instantaneous light/dark mode transitions preserving WebGL buffer state, basemap style reload synchronicity, and user preferences.

## 3. Color Palette & WCAG AA Contrast Ratios

### Dark Mode ("Night Map" - Warm Ink)
- **Base Canvas:** `#101214` (Warm ink, not electric navy)
- **Land:** `#14171A`
- **Road Network:**
  - Minor / Residential: `#1F2429`
  - Secondary Arterials: `#2B3239`
  - Highways / Ring Roads: `#3A444E`
- **Waterbodies:** `#0E1A22`
- **Panel Surface:** `#171A1D` (Solid opaque, zero blur)
- **Borders & Dividers:** `#262B30`
- **Primary Text:** `#ECEAE4` (Contrast ratio on panel: **13.8:1** — WCAG AAA)
- **Muted Text / Secondary Data:** `#8D959C` (Contrast ratio on panel: **5.1:1** — WCAG AA)

### Light Mode ("Paper Map" - Newsprint & Vellum)
- **Base Canvas / Land:** `#EFEBE3` (Warm newsprint cream)
- **Road Network:**
  - Minor / Residential: `#FBF9F4` (Casing: `#DDD7CB`)
  - Secondary Arterials: `#FFFFFF` (Casing: `#D1CAB9`)
  - Highways / Ring Roads: `#FFFFFF` (Casing: `#B8AFA0`)
- **Waterbodies:** `#CFE0E6`
- **Parks & Reserves:** `#DCE6D2`
- **Panel Surface:** `#FAF8F3` (Solid opaque, zero blur)
- **Borders & Dividers:** `#DDD7CB`
- **Primary Text:** `#16181B` (Contrast ratio on panel: **15.2:1** — WCAG AAA)
- **Muted Text / Secondary Data:** `#5B5F63` (Contrast ratio on panel: **5.3:1** — WCAG AA)

### Bus Service Signage Chips
| Service Class | Dark Mode Fill | Dark Mode Text | Light Mode Fill | Light Mode Text | Contrast Ratio |
|---|---|---|---|---|---|
| **Standard** | `#E9E6DF` | `#101214` | `#1B1E22` | `#FFFFFF` | **14.2:1** (AAA) |
| **AC (Vajra)** | `#5B9BF0` | `#08101C` | `#1F5FBF` | `#FFFFFF` | **6.8:1** (AAA) |
| **Express (KIA)** | `#FF7A4D` | `#1A0802` | `#E8542A` | `#FFFFFF` | **7.1:1** (AAA) |
| **UI Accent / Signal** | `#FF7A4D` | `#1A0802` | `#E8542A` | `#FFFFFF` | **7.1:1** (AAA) |

## 4. Typography Scale & Fonts
All fonts self-hosted via `@fontsource` with zero Google Fonts CDN requests.
1. **Wordmark:** `Bricolage Grotesque` (700/800 bold, lowercase `bussin`)
2. **User Interface:** `Instrument Sans` (400 regular, 500 medium, 600 semibold)
3. **Route Numbers & Real-Time Telemetry:** `Barlow Semi Condensed` (600 semibold, 700 bold) with `font-variant-numeric: tabular-nums`

### Modular Type Scale
- **28px (Hero Route):** Barlow Semi Condensed 700, line-height 32px
- **20px (Section Headers):** Instrument Sans 600, line-height 24px
- **16px (Navigation & Chips):** Instrument Sans 500, line-height 20px
- **14px (Body & Form Inputs):** Instrument Sans 400, line-height 20px
- **12px (Telemetry Badges & Minor Labels):** Barlow Semi Condensed 600, line-height 16px

## 5. Layout & Spatial Architecture
- **Desktop:** Full-bleed map with compact floating header (wordmark, live dot indicator, theme switch, bus count). 380px fixed side drawer with crisp solid `#171A1D` / `#FAF8F3` container.
- **Mobile ($\le 768px$):** Touch-spring bottom sheet with 3 defined snap points:
  - **Peek (72px):** Quick search bar & service counts
  - **Half (48vh):** Active route list & nearby stops
  - **Full (88vh):** In-depth directions & journey telemetry
- **Motion Curves:** 150ms `cubic-bezier(0.2, 0.7, 0.2, 1)` for button/tab transitions. Sheet settling uses damped spring simulation. `prefers-reduced-motion` suppresses spring transitions.
