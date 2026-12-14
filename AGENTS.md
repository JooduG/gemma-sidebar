# Varde (On-Device Browser Cockpit)

Chrome Manifest V3 side-panel extension powered by Chrome's built-in on-device Gemma 4 (`LanguageModel`), zero-token Task APIs (`Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator`, `LanguageDetector`), `SemanticEmbedder`, `TextDetector` OCR, and `WebMCP`.

## Architecture & UI Standards

- **Zero-Framework Vanilla Stack**: Strictly vanilla HTML, CSS, and ES-module JavaScript — no Tailwind, Svelte, React, or bundler required.
- **Browser Support Policy**: Modern Chrome M138+ (Manifest V3 side panel). Native platform APIs (`appearance: base-select`, `field-sizing: content`, Popover API, CSS Anchor Positioning, `details::details-content`, `document.startViewTransition`, `<dialog>`) are used directly with lightweight progressive-enhancement guards and zero polyfills.
- **Visual Language**: Edge-to-edge RPGlitch-inspired console pill (`panel.css`), offline variable fonts (`fonts/*-latin.woff2`: Inter, Ubuntu Sans, JetBrains Mono), and 4-mode `--mode-accent` theming (`--color-blue` Chat, `--color-teal` Summarize, `--color-purple` Write, `--color-pink` Rewrite).
- **Background Gradient Quarantine**: Never use `--color-bg-1`–`--color-bg-4` anywhere outside `body`'s background gradient.
- **Single-Source `DESIGN.md` Primitives**: `DESIGN.md` → `npm run sync:tokens` (`tokens.css`) owns `.ui-panel`, `.ui-input`, `.ui-button`, and `.ui-badge`. Never duplicate base layers in `panel.css`; keep only explicitly agreed overrides, and unify semantic/mode tints on `.is-*` (`--tint`, `var(--tint, var(--mode-accent))`).
- **Native HTML & CSS-First Anti-Bloat**: Audit `panel.html`, `panel.css`, and `src/*.js` together. Prefer semantic HTML (`main`, `dialog`, `details`, `output`, `meter`, `small`, `kbd`, `strong`) and native CSS (`:empty`, `:has()`, `:not(:open)`, `[aria-pressed="true"]`, `::after`, native nesting) over wrapper elements or JS state-class toggling. Use `inline-size`/`block-size` with `padding`/`border` to keep `boxModel` clean, and invoke `npm run lint:design` (`designmd`) rather than `npx @google/design.md` on Windows.
- **Single-Source Brand Config**: `BRAND` in `src/core.js` centralizes the display name and subtitle for easy rebranding.
- **Security**: Zero `innerHTML` across the entire extension; all Markdown and diff rendering uses safe `DocumentFragment` DOM builders (`src/render.js`, `src/ui.js`).
- **No Invented Entries or Linter Hacks**: Never invent unrequested tokens, components, classes, abstractions, or dummy entries (including to silence linter warnings) unless explicitly instructed by the user. If a linter warns about something that would require inventing fake entries, report the warning instead of fabricating entries to suppress it.
