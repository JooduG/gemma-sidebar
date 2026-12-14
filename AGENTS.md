# Varde (On-Device Browser Cockpit)

Chrome Manifest V3 side-panel extension powered by Chrome's built-in on-device Gemma 4 (`LanguageModel`), zero-token Task APIs (`Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator`, `LanguageDetector`), `SemanticEmbedder`, `TextDetector` OCR, and `WebMCP`.

## Architecture & UI Standards

- **Zero-Framework Vanilla Stack**: Strictly vanilla HTML, CSS, and ES-module JavaScript — no Tailwind, Svelte, React, or bundler required.
- **Browser Support Policy**: Modern Chrome M138+ (Manifest V3 side panel). Native platform APIs (`appearance: base-select`, `field-sizing: content`, Popover API, CSS Anchor Positioning, `details::details-content`, `document.startViewTransition`, `<dialog>`) are used directly with lightweight progressive-enhancement guards and zero polyfills.
- **Visual Language**: Nordic Cockpit Terminal anchored in RPGlitch's OKLCH token palette (`panel.css`), offline variable fonts (`fonts/*.woff2`: Inter, Ubuntu Sans, JetBrains Mono), XOR masked glass hairlines, and dynamic `--color-signature` shifting (`--color-blue` for Gemma 4, `--color-teal` for 0-token Task APIs & WebMCP).
- **Single-Source Brand Config**: `BRAND` in `src/core.js` centralizes the display name and subtitle for easy rebranding.
- **Security**: Zero `innerHTML` across the entire extension; all Markdown and diff rendering uses safe `DocumentFragment` DOM builders (`src/render.js`, `src/ui.js`).
- **No Invented Entries or Linter Hacks**: Never invent unrequested tokens, components, classes, abstractions, or dummy entries (including to silence linter warnings) unless explicitly instructed by the user. If a linter warns about something that would require inventing fake entries, report the warning instead of fabricating entries to suppress it.
