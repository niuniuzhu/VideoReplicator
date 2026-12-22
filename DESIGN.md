# Design System: VideoReplicator
**Project ID:** `videoreplicator-local-studio`

## 1. Visual Theme & Atmosphere

VideoReplicator is a **dark-first, utilitarian-precision non-linear video editing (NLE) and AI music-video director desk** paired with an optional crisp gallery-light theme (`[data-theme="light"]`).

- **Color-Accurate Neutral Workbench**: Base chrome and workspace surfaces use cool, desaturated graphite neutrals so reference photography, storyboards, and video grading are judged without chromatic bias. Every media stage, thumbnail tray, candidate tile, and screening-room timeline sits on pure dark backing (`#000000` in dark mode; `#111114` in light mode).
- **Single-Accent Discipline**: Warm Signal Amber (`#f2a23a` fill / `#f6b357` text in dark; `#ec9416` fill / `#985700` text in light) is reserved strictly for the single primary call-to-action per view, active selection rings, and timeline playheads.
- **Atmospheric Glass Floating Elevation**: Transient layers floating above the editing plane—`<dialog>` modals (including the shot regeneration studio, asset picker, and curtain compare), the docked `.activity-drawer`, `[popover]` action menus, `select::picker(select)` dropdowns, dependency-canvas HUDs, sticky footers, and `#notice` toasts—act as frosted crystalline lenses (`backdrop-filter: blur(20px)` to `blur(36px)`) rimmed by a `1px` light-catching border and top inner shine over whisper-soft diffused shadows.

## 2. Color Palette & Roles

All color tokens are defined in `src/videoreplicator/static/tokens.css`. Feature stylesheets and scripts never hardcode hex colors.

### Base Surfaces & Neutrals
- **Obsidian Chrome (`#0e0e10` dark / `#e5e5e9` Cool Silver Chrome light — `--app`)**: Fixed navigation sidebar, collapsed icon rail, and full-bleed project header bar.
- **Graphite Canvas (`#141417` dark / `#efeff2` Studio Paper light — `--bg`)**: Primary scrolling workspace background and recessed input wells.
- **Slate Panel (`#1b1b1f` dark / `#ffffff` Crisp White Card light — `--card`)**: Content panels, data tables, shot cards, and side inspectors.
- **Raised Charcoal (`#232328` dark / `#f4f4f7` Soft Alabaster light — `--surface-subtle`)**: Secondary buttons, table headers, segmented track wells, and timeline clip blocks.
- **Lifted Graphite (`#2b2b31` dark / `#e9e9ee` Mist Hover light — `--hover-bg`)**: Interactive row, menu item, and secondary control hover states.
- **Cinema Blackout (`#000000` dark / `#111114` Deep Charcoal Stage light — `--media-bg`)**: Dedicated neutral dark backing behind all video players, keyframes, candidate tiles, and reference thumbnails.
- **Hairline Graphite (`#29292f` dark / `#dcdce2` Crisp Rule light — `--line`)**: `1px` structural panel borders and row dividers.
- **Control Steel (`#3a3a42` dark / `#c6c6ce` Muted Slate Border light — `--control-line`)**: Form input outlines, secondary button borders, and unselected track ticks.

### Typography Ink
- **Luminous Chalk (`#ececef` dark / `#18181c` Carbon Ink light — `--ink`)**: Primary headings, body copy, and active control labels.
- **Pewter Gray (`#b1b1b9` dark / `#484851` Slate Charcoal light — `--muted`)**: Supporting descriptions, form labels, and inactive navigation items.
- ** balanced Ash (`#9696a1` dark / `#63636d` Weathered Pewter light — `--faint`)**: Timestamps, counts, and helper metadata (calibrated to `>= 4.8:1` WCAG AA contrast even over `--hover-bg`).

### Brand Accent & Semantic Status
- **Signal Amber Fill (`#f2a23a` dark / `#ec9416` Burnished Amber light — `--brand-fill`)**: Primary CTA button fill, active playhead, and adopted-take badges, paired with **Deep Espresso Ink (`#1d1305` — `--on-brand`)**.
- **Warm Gold Outline (`#f6b357` dark / `#985700` Deep Ochre light — `--brand`)**: Accent links, active tab labels, and `14%` translucent **Amber Wash (`--tint`)** selection highlights.
- **Media Accent (`#f6b357` in both themes — `--media-accent`)**: Accent text and icons drawn over pictures, which stay dark in the light theme.
- **Emerald Ready (`#4cc38a` dark / `#146c43` Forest Jade light — `--success`)**: Completed jobs and ready footage, paired with `--on-success` (`#062014` dark / `#ffffff` light) and `--success-bg`.
- **Cerulean Pulse (`#62a9ff` dark / `#1455b0` Cobalt Signal light — `--pending`)**: Queued or running jobs and downstream lineage badges, paired with `--on-pending` (`#081c36` dark / `#ffffff` light) and `--pending-bg`.
- **Iris Interrupted (`#b8a1f2` dark / `#5f3dc4` Royal Violet light — `--warning`)**: Interrupted or stale states (deliberately kept off yellow/amber so status never collides with the brand accent).
- **Coral Alert (`#f06b6b` dark / `#b42323` Crimson Danger light — `--danger`)**: Destructive actions and validation errors, paired with `--on-danger` (`#1f0b0b` dark / `#ffffff` light) and `--danger-bg`.

### Atmospheric Glass Stack
- **Standard Frosted Lens (`rgba(27, 27, 31, 0.80)` dark / `rgba(255, 255, 255, 0.82)` light — `--glass-bg`)**: Right-docked `.activity-drawer` (`--glass-blur-heavy: blur(36px)`) and sticky delivery export bars.
- **Elevated Crystal Modal (`rgba(35, 35, 40, 0.86)` dark / `rgba(255, 255, 255, 0.90)` light — `--glass-elevated-bg`)**: All `<dialog>` modals, `[popover]` menus, `select::picker(select)`, `.v2-canvas-hud`, sticky picker bars, and `#notice` toasts (`--glass-blur: blur(20px)`).
- **Refractive Rim & Top Shine (`--glass-border` + `--glass-shine`)**: `1px` translucent edge (`rgba(255, 255, 255, 0.12)` dark / `rgba(24, 24, 28, 0.12)` light) combined with an inner `1px` top highlight and diffused elevation shadow (`0 16px 44px`).

## 3. Typography Rules

- **Primary Sans (`--font-ui`)**: `"Inter", "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif` — neutral geometric legibility across Latin and CJK scripts.
- **Technical Monospace (`--font-mono`)**: `"JetBrains Mono", "Cascadia Mono", ui-monospace, Consolas, monospace` — timecodes, frame dimensions, model IDs, and prompt code blocks, with `font-variant-numeric: tabular-nums` on all numeric columns and counters.
- **Strict Type Hierarchy**:
  - `--text-micro` (`11px` / `0.6875rem`): Strictly limited to timeline track labels, stepper numerals, and badges overlaid directly on media thumbnails. Never used for form controls, checkboxes, or helper prose.
  - `--text-small` (`12px` / `0.75rem`): Status badges, timestamps, captions, and compact helper hints.
  - `--text-label` (`13px` / `0.8125rem`): Buttons, inputs, selects, table cells, and navigation links.
  - `--text-body` / `--text-card` (`14px` / `0.875rem`, weight `400` / `600`): Reading copy, card titles, and compact studio workspace headers.
  - `--text-section` (`16px` / `1rem`, weight `600`): Panel, dialog, and section headings.
  - `--text-title` (`20px` / `1.25rem`, weight `600`): Top-level list page titles (`视频库`, `MV 导演台`, `资产库`, `调用记录`).
  - `--text-story-title` (`24px` / `1.5rem`, weight `600`): Long-form story, direction, and script titles.
- **Rhythm & Measure**: Interface controls use `--line-ui: 1.45`; multi-sentence reading prose and prompts use `--line-prose: 1.75` bounded to `65ch` (`42em`) for effortless scanning.

## 4. Component Stylings

- **Buttons**:
  - Subtly crisp `4px` corners (`--radius-control`), `30px` standard height (`32px` `--target` in step headers; `44px` on coarse touch pointers), `500` medium weight, and uniform `16px` inline SVG icons.
  - `.primary` (Signal Amber fill, maximum **one** primary CTA per active view), `.secondary` (Slate card/subtle fill with `1px` border and lifted hover), `.destructive` (Coral/Crimson fill with brightened hover).
  - Busy buttons (`[aria-busy="true"]`) spin `#i-refresh` icons in place or prepend a crisp `13px` circular spinner ring without rotating directional/tool icons.
- **Cards & Panels**:
  - Subtly rounded `6px` corners (`--radius`), `1px solid var(--line)` border, flat zero-shadow surface hierarchy inside grids, `12px 16px` (`--card-padding`, `12px` at `<= 40rem`) padding, `0px` margin, and `12px` (`--card-gap`) grid gaps. Avoid multi-level nested bordered boxes inside cards.
- **Inputs & Selects**:
  - `4px` corners (`--radius-control`), `1px solid var(--control-line)` stroke brightening to `--faint` on hover, and a `2px` Amber focus ring (`--brand-fill` + `3px` `--tint` halo).
- **Floating Dialogs & Popovers**:
  - Generously rounded `10px` modal corners (`--radius-dialog`) with `24px` (`--space-6`) base padding on the 4px grid, frosted `--glass-elevated-bg` + `backdrop-filter: var(--glass-blur)`, and brisk `140ms cubic-bezier(0.22, 1, 0.36, 1)` `@starting-style` entrance transitions. Every dialog uses `.dialog-heading` with a right-aligned close button and right-aligned `[Cancel] [Primary]` footer actions.

## 5. Layout Principles

- **4px Spatial Grid**: `--space-1` (`4px`), `--space-2` (`8px`), `--space-3` (`12px`), `--space-4` (`16px`), `--space-5` (`20px`), `--space-6` (`24px`), `--space-8` (`32px`).
- **Adaptive Workspace Shell**: Fixed `216px` left sidebar (`56px` collapsed rail on studio pages) converts into a `48px` sticky top bar at `<= 54rem` (`864px`), retaining the `22px` amber brand mark down to `32.5rem` phones. Right-hand inspectors (`clamp(360px, 22vw, 480px)`) collapse cleanly at `<= 70rem` (`1120px`).
- **Full-Bleed Studio Header Contract**: `#detail-view` and `#mv2-view.studio-project` pull their studio headers flush to the shell edges using `calc(-1 * var(--main-pad-top))` and `calc(-1 * var(--main-pad-x))`; responsive overrides to `main` always update those custom properties in lockstep.
- **Locked Breakpoint Scale**: Only `32.5rem` (`520px`), `40rem` (`640px`), `48rem` (`768px`), `54rem` (`864px`), `70rem` (`1120px`), `80rem` (`1280px`), and `100rem` (`1600px`) are permitted across CSS `@media` and JS `matchMedia`.
