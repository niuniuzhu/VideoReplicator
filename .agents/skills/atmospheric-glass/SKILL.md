---
name: atmospheric-glass
description: Apply the Atmospheric Glass design system (from google-labs-code/design.md) — frosted crystalline glassmorphism panels floating over vibrant atmospheric gradient backdrops, with monochromatic white luminosity, translucent surface hierarchy, and structured design tokens.
---

# Atmospheric Glass Design System Skill

Use this skill when designing, restyling, or implementing interfaces using the **Atmospheric Glass** visual language from Google Labs' `DESIGN.md` specification (`google-labs-code/design.md/examples/atmospheric-glass`).

## Reference Files in This Skill

Always read the bundled specification files before writing CSS, tokens, or UI components:

- `DESIGN.md` — Complete design system specification containing structured YAML design tokens (frontmatter) and human-readable style, layout, elevation, and component guidance.
- `design_tokens.json` — Design Tokens Community Group (DTCG) JSON tokens including component-level tokens.
- `tailwind.config.js` — Tailwind CSS v3 theme configuration derived from `DESIGN.md` tokens.
- `README.md` — Overview of the Atmospheric Glass design system package.

## Workflow

1. Read `DESIGN.md` in full to load the exact color roles (`surface`, `surface-container-*`, `on-surface`, `primary`, `secondary`, `outline`), typography scale (`Inter`), corner radii, backdrop blur levels, and luminous border rules.
2. Map the project's existing styling system (CSS custom properties, Tailwind, or component stylesheets) to the tokens in `DESIGN.md` / `design_tokens.json`.
3. Preserve contrast and legibility across translucent surfaces: pair frosted `backdrop-filter` panels with subtle light-catching borders and maintain readable `on-surface` foreground contrast over gradient backdrops.
4. Keep the layout airy and uncrowded so complex data feels calm and spatially layered rather than cluttered.
