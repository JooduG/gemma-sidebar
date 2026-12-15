// @Tab autocomplete popover (extracted from chat.js). Owns the mention query
// state, the local-then-semantic-cache lookup, and the composer key handling
// for the open popover. The attached-tabs map lives in the composer
// controller and is shared by reference; picked tabs are handed back through
// onAttach.

import { isRestrictedUrl, truncate } from "./core.js";
import { semanticSearchTabs } from "./semantic.js";
import { isTabInactive, queryTabs } from "./tabs.js";

export function createMentionController({
  composerInput,
  popoverEl,
  headerEl,
  listEl,
  attachedTabs,
  onAttach,
  onResize,
}) {
  const mentionState = {
    open: false,
    startIndex: -1,
    endIndex: -1,
    query: "",
    items: [],
    selectedIndex: 0,
    semanticTimer: null,
    requestSeq: 0,
  };

  function isMentionOpen() {
    return mentionState.open;
  }

  function syncMentionGeometry() {
    // Pin the inline row to the pill rect: vertical placement rides the
    // CSS anchor (block-start + 8px gap); rects are viewport coords, so
    // this holds however the footer reflows (drawer, textarea growth).
    const pillRect = popoverEl.parentElement?.getBoundingClientRect();
    if (!pillRect) return;
    // State via custom properties (css.md §9): geometry stays in the
    // stylesheet (left/width read the vars), JS only supplies the numbers.
    popoverEl.style.setProperty("--mention-x", `${pillRect.left}px`);
    popoverEl.style.setProperty("--mention-w", `${pillRect.width}px`);
  }

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (mentionState.open) syncMentionGeometry();
    }).observe(composerInput);
  }

  function closeMentionPopover() {
    clearTimeout(mentionState.semanticTimer);
    mentionState.open = false;
    mentionState.items = [];
    mentionState.selectedIndex = 0;
    if (popoverEl.matches(":popover-open")) popoverEl.hidePopover();
  }

  function renderMentionList(headerText = "Open tabs") {
    headerEl.textContent = headerText;
    listEl.replaceChildren();

    if (!mentionState.items.length) {
      const empty = document.createElement("small");
      empty.className = "truncate";
      empty.textContent = "No matching open tabs.";
      listEl.appendChild(empty);
      return;
    }

    let activeEl = null;
    mentionState.items.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "option";
      const isSelected = idx === mentionState.selectedIndex;
      btn.className = "ui-panel stack mention-item";
      btn.setAttribute("aria-selected", String(isSelected));
      if (isSelected) activeEl = btn;

      const top = document.createElement("div");
      top.className = "bar";

      const titleSpan = document.createElement("strong");
      titleSpan.className = "truncate";
      titleSpan.textContent = item.title;
      top.appendChild(titleSpan);

      if (item.isInactive || item.semanticScore) {
        const b = document.createElement("span");
        b.className = `ui-badge ${item.isInactive ? "is-warn" : "is-zero"}`;
        b.textContent = item.isInactive
          ? "inactive"
          : `semantic ${item.semanticScore}`;
        top.appendChild(b);
      }

      const urlSpan = document.createElement("small");
      urlSpan.className = "truncate";
      urlSpan.textContent = item.url;
      btn.append(top, urlSpan);
      btn.onmousedown = (e) => {
        e.preventDefault();
        selectMentionItem(idx);
      };
      listEl.appendChild(btn);
    });

    activeEl?.scrollIntoView({ block: "nearest" });
  }

  function selectMentionItem(index) {
    const item = mentionState.items[index];
    if (!item) return;

    const val = composerInput.value;
    const before = val.slice(0, mentionState.startIndex);
    const after = val.slice(mentionState.endIndex);
    composerInput.value = `${before}${after}`.replace(/^\s+/, "");
    composerInput.setSelectionRange(before.length, before.length);
    onResize();

    onAttach(item);
    closeMentionPopover();
    composerInput.focus();
  }

  async function updateMentionPopover() {
    const val = composerInput.value;
    const caret = composerInput.selectionStart ?? val.length;
    const match = val.slice(0, caret).match(/(^|\s)@([^\s@]*)$/);
    if (!match) {
      closeMentionPopover();
      return;
    }

    const query = match[2] || "";
    mentionState.open = true;
    mentionState.startIndex = caret - query.length - 1;
    mentionState.endIndex = caret;
    mentionState.query = query;
    mentionState.selectedIndex = 0;

    clearTimeout(mentionState.semanticTimer);
    const seq = ++mentionState.requestSeq;

    const tabs = await queryTabs({ currentWindowOnly: false, query });
    if (seq !== mentionState.requestSeq || !mentionState.open) return;

    mentionState.items = tabs
      .filter((t) => t.id && !isRestrictedUrl(t.url) && !attachedTabs.has(t.id))
      .slice(0, 12)
      .map((t) => ({
        tabId: t.id,
        title: truncate(t.title || "(untitled)", 56),
        url: truncate(t.url || "", 70),
        isInactive: isTabInactive(t),
      }));
    if (!popoverEl.matches(":popover-open")) popoverEl.showPopover();
    syncMentionGeometry();

    if (mentionState.items.length || query.length < 2) {
      renderMentionList(query ? `Matching "${query}"` : "Open tabs");
      return;
    }

    renderMentionList(`Searching open-tab cache for "${query}"…`);
    mentionState.semanticTimer = setTimeout(async () => {
      try {
        const sem = await semanticSearchTabs({
          query,
          currentWindowOnly: false,
          limit: 6,
          cacheOnly: true,
        });
        if (seq !== mentionState.requestSeq || !mentionState.open) return;
        mentionState.items = (sem.results || [])
          .filter((r) => !attachedTabs.has(r.tabId))
          .map((r) => ({
            tabId: r.tabId,
            title: truncate(r.title, 56),
            url: truncate(r.url, 70),
            isInactive: r.isInactive,
            semanticScore: r.cosineScore,
          }));
        mentionState.selectedIndex = 0;
        renderMentionList(
          mentionState.items.length
            ? `Semantic matches for "${query}"`
            : `No matches for "${query}"`,
        );
      } catch {
        if (seq === mentionState.requestSeq && mentionState.open) {
          renderMentionList(`No matches for "${query}"`);
        }
      }
    }, 240);
  }

  // Returns true when the keystroke was consumed by the open popover.
  function handleMentionKeydown(e) {
    if (!mentionState.open) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (mentionState.items.length) {
        const delta = e.key === "ArrowDown" ? 1 : -1;
        mentionState.selectedIndex =
          (mentionState.selectedIndex + delta + mentionState.items.length) %
          mentionState.items.length;
        renderMentionList(headerEl.textContent);
      }
      return true;
    }
    if ((e.key === "Enter" || e.key === "Tab") && mentionState.items.length) {
      e.preventDefault();
      selectMentionItem(mentionState.selectedIndex);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeMentionPopover();
      return true;
    }
    return false;
  }

  // Native light-dismiss (outside click, Esc) closes the popover; the
  // toggle listener keeps controller state in sync without its own closer.
  popoverEl.addEventListener("toggle", (e) => {
    if (e.newState === "closed" && mentionState.open) {
      clearTimeout(mentionState.semanticTimer);
      mentionState.open = false;
      mentionState.items = [];
      mentionState.selectedIndex = 0;
    }
  });

  return {
    isMentionOpen,
    closeMentionPopover,
    renderMentionList,
    selectMentionItem,
    updateMentionPopover,
    handleMentionKeydown,
  };
}
