---
version: alpha
name: Varde
description: On-device Chrome AI side-panel.
colors:
  bg-1: "oklch(0.173 0.022 263.72)"
  bg-2: "oklch(0.215 0.038 273.77)"
  bg-3: "oklch(0.242 0.054 286.33)"
  bg-4: "oklch(0.26 0.048 259.93)"
  chalk: "oklch(0.205 0 0)"
  gunmetal: "oklch(0.3 0.015 240)"
  frozen: "oklch(0.6 0.03 235)"
  frisk: "oklch(0.85 0.02 245)"
  blue: "oklch(0.67 0.16 258)"
  teal: "oklch(0.75 0.13 196)"
  yellow: "oklch(0.87 0.16 90)"
  red: "oklch(0.64 0.21 25)"
  pink: "oklch(0.74 0.15 350)"
  purple: "oklch(0.73 0.15 300)"
typography:
  heading:
    fontFamily: '"Ubuntu Sans", "Inter", system-ui, sans-serif'
    fontSize: 1rem
    fontWeight: 600
    lineHeight: 1.5
  body:
    fontFamily: '"Inter", system-ui, -apple-system, "Segoe UI", sans-serif'
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.5
    fontFeature: '"cv02", "cv03", "cv04", "cv05", "cv06", "cv08", "dlig", "tnum"'
  label:
    fontFamily: '"JetBrains Mono", ui-monospace, Consolas, monospace'
    fontSize: 0.75rem
    fontWeight: 700
    lineHeight: 1.333
    letterSpacing: 0.08em
    textTransform: uppercase
  mono:
    fontFamily: '"JetBrains Mono", ui-monospace, Consolas, monospace'
    fontSize: 0.75rem
    fontWeight: 400
    lineHeight: 1.333
    fontFeature: '"zero", "ss01", "tnum"'
spacing:
  narrow: 0.25rem
  tight: 0.5rem
  standard: 1rem
rounded:
  sharp: 0.5rem
  standard: 1rem
  soft: 1.5rem
  pill: 9999px
border:
  subtle: "1px solid color-mix(in oklch, {colors.gunmetal} 45%, transparent)"
transition:
  fast: "{motion.fast}"
  standard: "{motion.standard}"
motion:
  fast:
    duration: 150ms
    timingFunction: "cubic-bezier(0.23, 1, 0.32, 1)"
  standard:
    duration: 300ms
    timingFunction: "cubic-bezier(0.32, 0.72, 0, 1)"
  slow:
    duration: 500ms
components:
  panel:
    backgroundColor: "{colors.chalk}"
    textColor: "{colors.frisk}"
    rounded: "{rounded.sharp}"
    padding: "{spacing.standard}"
  input:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.frisk}"
    typography: "{typography.body}"
    rounded: "{rounded.sharp}"
    padding: "{spacing.tight}"
  button:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.frisk}"
    typography: "{typography.label}"
    rounded: "{rounded.standard}"
    padding: "{spacing.tight}"
  badge:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.frisk}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "{spacing.tight}"
---

# Varde Design System

## Overview

Varde is a matte-obsidian edge-to-edge Chrome side panel built on native Chromium primitives (`appearance: base-select`, `details::details-content`, `[popover]`, `<dialog closedby="any">`, `commandfor`/`command`, `field-sizing: content`, View Transitions). `{colors.blue}` marks Chat (Gemma 4), `{colors.teal}` marks Summarize, `{colors.purple}` marks Write, and `{colors.pink}` marks Rewrite.

## Typography

| Role    | Token                  | Job                                |
| :------ | :--------------------- | :--------------------------------- |
| Heading | `{typography.heading}` | Section and panel titles           |
| Body    | `{typography.body}`    | Prose, AI Markdown, composer input |
| Label   | `{typography.label}`   | Uppercase badges, tabs, eyebrows   |
| Mono    | `{typography.mono}`    | Telemetry, code, diffs, timestamps |

## Layout

- **Feed (`<main>`)**: Scrollable conversation stream (`{typography.body}`) with `{components.panel}` AI bubbles, hover-only copy actions, and `{typography.mono}` code/trace blocks.
- **Console Footer (`<footer>`)**: RPGlitch-style `{components.panel}` console pill (upward-expanding non-modal Workspace drawer + borderless auto-growing `<textarea>`), roll-out mode options row (`{components.input}` + anchored `[popover]` context/capture menu), and bottom edge-to-edge mode tabs + `<meter>` telemetry bar.
- **Lightbox (`<dialog closedby="any">`)**: Native top-layer capture inspector styled as `{components.panel}` with `{components.button}` actions.

## Do's and Don'ts

- **Do**: Derive all tinted surfaces and borders from `{colors.chalk}` + `color-mix()` rather than inventing new neutrals.
- **Do**: Pair solid `{colors.blue}` and `{colors.teal}` fills with `{colors.chalk}` ink for WCAG AA contrast.
- **Do**: Gate narrow-panel reflows with `@container` queries and respect `prefers-reduced-motion: reduce`.
- **Do**: Lighten `:hover` surfaces via `color-mix()` and highlight `:focus-visible` rings with `{colors.blue}`.
- **Don't**: Paint pure `#000` shadows or wrap nested list/trace rows in bordered mini-cards.
- **Don't**: Use `ease-in` curves or bouncy overshoots.
- **Don't**: Use `{colors.bg-1}`–`{colors.bg-4}` anywhere outside `body`'s background gradient.
