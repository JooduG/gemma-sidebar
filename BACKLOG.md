# gemma-sidepanel — Backlog & Deferred Ideas

Items below are intentionally deferred out of the current headless backend and side-panel UI rebuild. They are documented here for future phases once the core `src/` architecture and unified composer UI are wired and verified.

## Deferred Features

### 1. OCR Chunking for Tall Stitches

- **Goal:** Feed `TextDetector` OCR output from tall full-page stitches through `SemanticEmbedder`, then attach only the top query-matching OCR chunks to `LanguageModel` instead of truncating at a fixed character cap.
- **Why deferred:** Requires coupling capture-time OCR output to temporary in-memory vector retrieval per vision turn.

### 2. OCR Coordinate Map + `DecisionModel` Photo Gate

- **Goal:** Preserve compact `[x, y, text]` layout coordinates from `TextDetector` bounding boxes alongside the 768px vision input, and gate OCR behind a fast `DecisionModel` / heuristic check so pure photos skip OCR overhead.
- **Why deferred:** Needs empirical tuning of coordinate token cost against Gemma 4's 9,216-token quota.

### 3. Unified 3-Tier Local Browser Memory (Ghost-Tab RAG)

- **Goal:** Expand `search_memory` beyond live and pre-discard open tabs into a 3-tier local index:
  1. Open tabs (live + pre-discard cache)
  2. Closed-page IndexedDB archive ("ghost tabs")
  3. Lazily embedded bookmarks and history titles
  - Include a "page changed since last seen" centroid/vector diff check when a discarded tab wakes up.
- **Why deferred:** Needs cache retention policies, storage budgets, and clear provenance UX for closed vs. open pages.

### 4. `DecisionModel` Pre-Turn Intent Router

- **Goal:** Run a fast zero-GPU-contention `DecisionModel` classifier before invoking Gemma 4 to route turns into lanes (`direct_chat`, `tab_manage`, `multi_tab_research`, `webmcp_action`) and pre-hydrate relevant context.
- **Why deferred:** Should be benchmarked against direct Gemma 4 tool selection with the 6 consolidated tools first.

### 5. Pre-Aligned Cross-Tab Contradiction & Diff Radar

- **Goal:** Embed individual `Summarizer` bullet points across multiple tabs, pair matching claims via cosine similarity, and pass aligned claim pairs to Gemma 4 to produce a structured contradiction/delta matrix.
- **Why deferred:** Builds on top of multi-tab Map-Reduce (`read_tabs`) once baseline multi-tab summarization is stable.

### 6. Always-On Side-Panel "Reflex Bar" *(Shipped in v1.2)*

- **Status:** Implemented as `#reflexBar` above the floating glass console dock, driven by live selection, available-only `LanguageDetector` (Swedish tab detection), active-tab WebMCP tool counts, and exact duplicate tab checks with zero Gemma GPU contention.

### 7. OCR-Indexed External Memory ("Pinned Snips")

- **Goal:** Allow optionally saving `Window` and `Clipboard` OCR captures into IndexedDB so desktop app screenshots and snippets become semantically searchable alongside browser tabs.
- **Why deferred:** Requires explicit pin/delete lifecycle controls and a separate source type in the IndexedDB store.

### 8. Grounded Bilingual Drafting Workbench

- **Goal:** Live active-input awareness with cross-tab "fact chips", English task-API polish (`Writer`/`Rewriter`/`Proofreader`), Swedish drafting via Gemma 4, and `DecisionModel` factual-drift checks against source tabs.
- **Why deferred:** High UI surface area; depends on stable bilingual bridge behavior and finalized composer ergonomics.

### 9. Active-Tab "Newspaper Card"

- **Goal:** Cached, interruptible short `teaser`/`tldr` summary card that populates automatically via `Summarizer` when idle on an active tab.
- **Why deferred:** Needs idle-timer tuning and abort-on-interaction coordination so background summarization never competes with user-initiated runs.

### 10. Passive Auto-Proofread

- **Goal:** Debounced English-only `Proofreader` toast that triggers automatically when highlighting text inside editable inputs (`<textarea>`, `<input>`, `contenteditable`).
- **Why deferred:** Requires lightweight content-script selection listeners across frames and unobtrusive toast UX without disrupting typing.

### 11. Phase 2: Antigravity Companion Sidecar & MCP Bridge (`127.0.0.1`)

- **Goal:** Connect the Chrome side panel to Antigravity 2.0 via a lightweight localhost Companion Sidecar + MCP Plugin (mirroring the Perchance Weld bridge architecture):
  - **Antigravity → Extension**: Expose open-tab semantic search, live WebMCP tool execution, and 0-token local OCR/Summarizer as Antigravity MCP tools.
  - **Extension → Antigravity**: One-click "Escalate to Antigravity" action from the side panel to spawn or continue a workspace conversation via `ConversationService` (`CreateConversation`) with attached tab/capture context.
- **Why deferred:** Phase 2 integration after the Nordic Cockpit UI upgrade is verified in daily use.

### 12. Final Brand Identity Pass

- **Goal:** Replace the working placeholder name (`BRAND.name` in `src/core.js`, `manifest.json`, and `icons/`) once final naming and mark direction are chosen.

---

## Hard Non-Goals (Out of Scope)

- **No Voice / `SpeechRecognition`:** Excluded from both runtime features and capability probes.
- **No Right-Click Context Menus:** All workflows stay inside the side panel.
- **No `Summarizer` `preference: "speed"`:** Confirmed crash loop (`AbortError`) that trips Chrome's on-device model crash breaker (`chrome://on-device-internals/`). Let `Summarizer` use its default model.
- **No `#extensions-on-chrome-urls`:** Keep Chrome's normal extension sandbox intact; restricted URLs are skipped cleanly.
- **Languages:** English and Swedish only. Never round-trip `Proofreader` via `SV → EN → SV`.
