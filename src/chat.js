// Main Feed, Staged Capture Tray, @Tab Autocomplete (with scroll follow),
// 4-Tab Symmetric Composer (Chat | Summarize | Write | Rewrite),
// Flipping Scope/Source Slot, Live Selection Updates, and Drawer Proofread Runner.

import {
  extractTextFromBlob,
  isUserGestureError,
  warmSwedishTranslators,
} from "./bridge.js";
import {
  assetFromPastedImage,
  captureActiveTabAsset,
  captureDisplayWindowAsset,
  captureFullPageAsset,
  classifyCaptureResolution,
  extractCaptureContext,
  releaseCaptureAsset,
} from "./capture.js";
import {
  formatTokenCount,
  isRestrictedUrl,
  LLM_CONTEXT_QUOTA_DEFAULT,
  truncate,
} from "./core.js";
import { isCrashBreakerError } from "./llm.js";
import {
  renderMarkdownToFragment,
  renderProofreadDiffToFragment,
} from "./render.js";
import { getTabTopChunks, semanticSearchTabs } from "./semantic.js";
import {
  focusTab,
  getActiveSelectionText,
  getActiveTabInfo,
  getPageText,
  getTabGroupById,
  isTabInactive,
  openUrlInNewTab,
  queryTabs,
  readMultipleTabs,
} from "./tabs.js";
import { ocrToWriting, runDedicatedTask } from "./writing.js";

const SUMMARIZE_LABELS = {
  "key-points": "Key Points",
  tldr: "TL;DR",
  headline: "Headline",
  teaser: "Teaser",
};

const REWRITE_TONE_LABELS = {
  "more-formal": "More formal",
  "as-is": "Same tone",
  "more-casual": "More casual",
};

const LENGTH_LABELS = {
  shorter: "Shorter",
  "as-is": "Same length",
  longer: "Longer",
  short: "Short",
  medium: "Medium",
  long: "Long",
};

function collectSourceTabsFromToolData(toolName, data, targetMap) {
  if (!data || typeof data !== "object") return;

  const pushTab = (entry) => {
    const id = Number(entry?.tabId ?? entry?.id);
    if (!Number.isInteger(id)) return;
    if (!targetMap.has(id)) {
      targetMap.set(id, {
        tabId: id,
        title: truncate(entry.title || entry.url || `Tab #${id}`, 42),
        isInactive: Boolean(entry.isInactive),
      });
    }
  };

  if (toolName === "search_memory" && Array.isArray(data.tabs?.results)) {
    for (const r of data.tabs.results) {
      if (!r.weakMatch) pushTab(r);
    }
  } else if (toolName === "read_tabs" && Array.isArray(data.tabs)) {
    for (const t of data.tabs) {
      if (!t.missing && !t.restricted) pushTab(t);
    }
  } else if (toolName === "organize_tabs") {
    if (Array.isArray(data.clusters)) {
      for (const c of data.clusters) {
        for (const t of c.tabs || []) pushTab(t);
      }
    }
    if (Array.isArray(data.pairs)) {
      for (const p of data.pairs) {
        if (p.tabA) pushTab(p.tabA);
        if (p.tabB) pushTab(p.tabB);
      }
    }
  } else if (toolName === "manage_tabs" && data.focusedTabId) {
    pushTab({
      tabId: data.focusedTabId,
      title: data.title,
      isInactive: Boolean(data.wasInactive),
    });
  }
}

export function createChatController({
  llm,
  onQuotaChange = null,
  onIndexMutated = null,
  onWebMcpMutated = null,
}) {
  // DOM references
  const statusStrip = document.getElementById("statusStrip");
  const chatFeed = document.getElementById("chatFeed");
  const emptyState = document.getElementById("emptyState");

  const captureTray = document.getElementById("captureTray");
  const captureThumbBtn = document.getElementById("captureThumbBtn");
  const captureThumbImg = document.getElementById("captureThumbImg");
  const captureTitle = document.getElementById("captureTitle");
  const captureSourceBadge = document.getElementById("captureSourceBadge");
  const captureResBadge = document.getElementById("captureResBadge");
  const captureDismissBtn = document.getElementById("captureDismissBtn");
  const captureSaveBtn = document.getElementById("captureSaveBtn");
  const captureCopyImgBtn = document.getElementById("captureCopyImgBtn");
  const captureCopyOcrBtn = document.getElementById("captureCopyOcrBtn");
  const captureSummarizeBtn = document.getElementById("captureSummarizeBtn");
  const captureAskBtn = document.getElementById("captureAskBtn");

  const mentionPopover = document.getElementById("mentionPopover");
  const mentionHeader = document.getElementById("mentionHeader");
  const mentionList = document.getElementById("mentionList");

  const modeTabBtns = [...document.querySelectorAll(".mode-tab")];
  const scopePickerWrap = document.getElementById("scopePickerWrap");
  const scopeSelect = document.getElementById("scopeSelect");
  const sourcePill = document.getElementById("sourcePill");
  const sourcePillText = document.getElementById("sourcePillText");
  const sourcePillClearBtn = document.getElementById("sourcePillClearBtn");

  const chatControls = document.getElementById("chatControls");
  const toolsToggleBtn = document.getElementById("toolsToggleBtn");
  const greedyToggleBtn = document.getElementById("greedyToggleBtn");

  const summarizeControls = document.getElementById("summarizeControls");
  const sumTypeSelect = document.getElementById("sumTypeSelect");
  const sumLengthSelect = document.getElementById("sumLengthSelect");

  const writeControls = document.getElementById("writeControls");
  const writeToneSelect = document.getElementById("writeToneSelect");
  const writeLengthSelect = document.getElementById("writeLengthSelect");

  const rewriteControls = document.getElementById("rewriteControls");
  const rewriteToneSelect = document.getElementById("rewriteToneSelect");
  const rewriteLengthSelect = document.getElementById("rewriteLengthSelect");

  const attachedChipsEl = document.getElementById("attachedChips");
  const composerInput = document.getElementById("composerInput");
  const captureMenuBtn = document.getElementById("captureMenuBtn");
  const captureMenuPopover = document.getElementById("captureMenuPopover");
  const captureSeeTabBtn = document.getElementById("captureSeeTabBtn");
  const captureFullPaneBtn = document.getElementById("captureFullPaneBtn");
  const captureWindowBtn = document.getElementById("captureWindowBtn");
  const captureAbortBtn = document.getElementById("captureAbortBtn");
  const runBtn = document.getElementById("runBtn");

  // Controller state
  let mode = "chat"; // "chat" | "summarize" | "write" | "rewrite"
  let isBusy = false;
  let activeAbortController = null;
  let activePickerCancel = null;
  let activeStitchController = null;
  let clearSourceAction = null;

  let stagedCapture = null;
  const chatObjectUrls = [];
  const attachedTabs = new Map(); // tabId -> { tabId, title, url, isInactive }

  let activeTabState = {
    tabId: null,
    title: "",
    url: "",
    groupId: -1,
    groupTitle: "",
    hasSelection: false,
    selectionChars: 0,
    selectionSig: "",
  };
  let dismissedSelectionSig = "";

  // @Mention autocomplete state
  let mentionState = {
    open: false,
    startIndex: -1,
    endIndex: -1,
    query: "",
    items: [],
    selectedIndex: 0,
    semanticTimer: null,
    requestSeq: 0,
  };

  function hasActiveSelectionOverride() {
    return (
      activeTabState.hasSelection &&
      Boolean(activeTabState.selectionSig) &&
      activeTabState.selectionSig !== dismissedSelectionSig
    );
  }

  // ---------- Status Strip & Feed Helpers ----------

  function setStatus(message = "") {
    if (!message) {
      statusStrip.textContent = "";
      statusStrip.classList.add("hidden");
      return;
    }
    statusStrip.textContent = message;
    statusStrip.classList.remove("hidden");
  }

  function hideEmptyState() {
    emptyState.classList.add("hidden");
  }

  function scrollFeedToBottom() {
    chatFeed.scrollTop = chatFeed.scrollHeight;
  }

  function appendMessage({
    role = "ai",
    engine = "gemma",
    badge = "",
    text = "",
    imageUrl = null,
    copyLabel = "Copy",
    meta = "",
    showCopy = role !== "notice",
  }) {
    hideEmptyState();

    const msgEl = document.createElement("article");
    const classes = ["msg", role];
    if (role === "ai") {
      classes.push(engine === "zero-token" ? "zero-token" : "gemma");
    }
    msgEl.className = classes.join(" ");

    let badgeEl = null;
    let bridgeTagEl = null;
    if (badge) {
      const headerEl = document.createElement("div");
      headerEl.className = "msg-header";

      badgeEl = document.createElement("span");
      badgeEl.className = `msg-kind-badge ${
        engine === "zero-token" ? "is-zero"
        : engine === "notice" ? "is-notice"
        : "is-gemma"
      }`;
      badgeEl.textContent = badge;
      headerEl.appendChild(badgeEl);

      bridgeTagEl = document.createElement("span");
      bridgeTagEl.className = "msg-bridge-tag hidden";
      bridgeTagEl.textContent = "sv↔en";
      bridgeTagEl.title = "Bridged locally via EN↔SV Translator";
      headerEl.appendChild(bridgeTagEl);

      msgEl.appendChild(headerEl);
    }

    let traceEl = null;
    if (role === "ai") {
      traceEl = document.createElement("div");
      traceEl.className = "tool-trace hidden";
      msgEl.appendChild(traceEl);
    }

    const bodyEl = document.createElement("div");
    bodyEl.className = "msg-body";
    bodyEl.textContent = text;
    msgEl.appendChild(bodyEl);

    if (imageUrl) {
      const img = document.createElement("img");
      img.src = imageUrl;
      img.className = "msg-preview";
      img.alt = "Attached capture";
      msgEl.appendChild(img);
    }

    const sourcesEl = document.createElement("div");
    sourcesEl.className = "source-chips hidden";
    msgEl.appendChild(sourcesEl);

    const actionRowEl = document.createElement("div");
    actionRowEl.className = "notice-actions hidden";
    msgEl.appendChild(actionRowEl);

    let rawText = text;
    const footerEl = document.createElement("div");
    footerEl.className = "msg-footer";

    const metaEl = document.createElement("span");
    metaEl.className = "msg-meta";
    metaEl.textContent = meta;
    footerEl.appendChild(metaEl);

    let copyBtn = null;
    if (showCopy) {
      copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "copy-btn";
      copyBtn.textContent = copyLabel;
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(rawText);
          copyBtn.textContent = "Copied ✓";
          setTimeout(() => {
            copyBtn.textContent = copyLabel;
          }, 1400);
        } catch {
          copyBtn.textContent = "Failed";
          setTimeout(() => {
            copyBtn.textContent = copyLabel;
          }, 1400);
        }
      };
      footerEl.appendChild(copyBtn);
    }

    if (meta || showCopy) {
      msgEl.appendChild(footerEl);
    }

    chatFeed.appendChild(msgEl);
    scrollFeedToBottom();

    return {
      el: msgEl,
      body: bodyEl,
      setMarkdown(md) {
        rawText = String(md ?? "");
        bodyEl.replaceChildren(renderMarkdownToFragment(rawText));
        scrollFeedToBottom();
      },
      setProofreadDiff(diffSegments, cleanCopyText) {
        rawText = String(cleanCopyText ?? "");
        bodyEl.replaceChildren(renderProofreadDiffToFragment(diffSegments));
        scrollFeedToBottom();
      },
      setText(plain) {
        rawText = String(plain ?? "");
        bodyEl.textContent = rawText;
        scrollFeedToBottom();
      },
      setBridged(bridged) {
        if (bridgeTagEl) {
          bridgeTagEl.classList.toggle("hidden", !bridged);
        }
      },
      setMeta(nextMeta) {
        metaEl.textContent = nextMeta || "";
      },
      setSources(tabs = []) {
        sourcesEl.replaceChildren();
        if (!tabs.length) {
          sourcesEl.classList.add("hidden");
          return;
        }
        sourcesEl.classList.remove("hidden");
        for (const tab of tabs) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = `source-chip${tab.isInactive ? " is-inactive" : ""}`;
          btn.textContent = tab.title;
          btn.title =
            tab.isInactive ?
              `Focus & reload inactive tab: ${tab.title}`
            : `Focus tab: ${tab.title}`;
          btn.onclick = async () => {
            try {
              await focusTab(tab.tabId);
            } catch (err) {
              setStatus(`Could not focus tab: ${err.message}`);
              setTimeout(() => setStatus(""), 2200);
            }
          };
          sourcesEl.appendChild(btn);
        }
        scrollFeedToBottom();
      },
      addActionButton(label, onClick, variant = "btn-zero") {
        actionRowEl.classList.remove("hidden");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `btn btn-compact ${variant}`;
        btn.textContent = label;
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await onClick(btn);
          } finally {
            btn.disabled = false;
          }
        };
        actionRowEl.appendChild(btn);
        scrollFeedToBottom();
        return btn;
      },
      addToolStep(toolName, args) {
        if (!traceEl) return null;
        traceEl.classList.remove("hidden");

        const details = document.createElement("details");
        details.className = "tool-step";

        const summary = document.createElement("summary");
        const iconSpan = document.createElement("span");
        iconSpan.textContent = "⏳";
        const nameSpan = document.createElement("span");
        nameSpan.className = "tool-name";
        nameSpan.textContent = toolName;
        const resultSpan = document.createElement("span");
        resultSpan.className = "tool-summary";
        resultSpan.textContent = "running…";

        summary.append(iconSpan, nameSpan, resultSpan);
        details.appendChild(summary);

        const pre = document.createElement("pre");
        pre.textContent = `args: ${JSON.stringify(args ?? {}, null, 2)}`;
        details.appendChild(pre);

        traceEl.appendChild(details);
        scrollFeedToBottom();

        return {
          finish({ ok, found = true, summary: summaryText, data, error }) {
            if (!ok || error) {
              details.classList.add("is-err");
              iconSpan.textContent = "✕";
              resultSpan.textContent = error || summaryText || "error";
              pre.textContent = `args: ${JSON.stringify(args ?? {}, null, 2)}\n\nerror: ${error || summaryText}`;
              return;
            }
            details.classList.add(found ? "is-ok" : "is-empty");
            iconSpan.textContent = found ? "✓" : "○";
            resultSpan.textContent = summaryText || "ok";
            pre.textContent = `args: ${JSON.stringify(args ?? {}, null, 2)}\n\nresult: ${JSON.stringify({ ok, found, summary: summaryText, data }, null, 2)}`;
          },
        };
      },
      askConfirmation(
        title,
        items = [],
        { confirmLabel = "Confirm", danger = true, signal = null } = {},
      ) {
        return new Promise((resolve) => {
          const host = traceEl || bodyEl;
          if (traceEl) traceEl.classList.remove("hidden");

          const card = document.createElement("div");
          card.className = "confirm-card";

          const titleEl = document.createElement("div");
          titleEl.className = "confirm-title";
          titleEl.textContent = title;
          card.appendChild(titleEl);

          if (items.length) {
            const ul = document.createElement("ul");
            ul.className = "confirm-list";
            for (const item of items) {
              const li = document.createElement("li");
              li.textContent = item;
              ul.appendChild(li);
            }
            card.appendChild(ul);
          }

          const actions = document.createElement("div");
          actions.className = "confirm-actions";

          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "btn btn-compact";
          cancelBtn.textContent = "Cancel";

          const okBtn = document.createElement("button");
          okBtn.type = "button";
          okBtn.className = `btn btn-compact ${danger ? "btn-danger" : "btn-zero"}`;
          okBtn.textContent = confirmLabel;

          const settle = (approved) => {
            signal?.removeEventListener("abort", onAbort);
            card.remove();
            resolve(approved);
          };
          const onAbort = () => settle(false);

          cancelBtn.onclick = () => settle(false);
          okBtn.onclick = () => settle(true);
          signal?.addEventListener("abort", onAbort, { once: true });

          actions.append(cancelBtn, okBtn);
          card.appendChild(actions);
          host.appendChild(card);
          scrollFeedToBottom();
        });
      },
    };
  }

  function postNotice(
    text,
    {
      badge = "Notice",
      retryAction = null,
      retryLabel = "Download language pack",
    } = {},
  ) {
    const msg = appendMessage({
      role: "notice",
      engine: "notice",
      badge,
      text,
      showCopy: false,
    });
    if (typeof retryAction === "function") {
      msg.addActionButton(retryLabel, async () => {
        await retryAction();
      });
    }
    return msg;
  }

  function postZeroTokenCard({
    badge,
    markdown,
    meta = "0 chat tokens",
    sources = [],
    bridged = false,
  }) {
    const msg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge,
      text: "",
      meta,
      copyLabel: "Copy",
    });
    msg.setBridged(bridged);
    msg.setMarkdown(markdown);
    if (sources.length) msg.setSources(sources);
    return msg;
  }

  function postConfirmationCard({
    badge = "Confirm",
    title,
    items = [],
    confirmLabel = "Apply",
    danger = false,
    sources = [],
    onConfirm,
  }) {
    const msg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge,
      text: "",
      meta: "0 chat tokens",
      showCopy: false,
    });
    if (sources.length) msg.setSources(sources);

    const card = document.createElement("div");
    card.className = "confirm-card";

    const titleEl = document.createElement("div");
    titleEl.className = "confirm-title";
    titleEl.textContent = title;
    card.appendChild(titleEl);

    if (items.length) {
      const ul = document.createElement("ul");
      ul.className = "confirm-list";
      for (const item of items) {
        const li = document.createElement("li");
        li.textContent = item;
        ul.appendChild(li);
      }
      card.appendChild(ul);
    }

    const actions = document.createElement("div");
    actions.className = "confirm-actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-compact";
    cancelBtn.textContent = "Cancel";

    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = `btn btn-compact ${danger ? "btn-danger" : "btn-zero"}`;
    okBtn.textContent = confirmLabel;

    cancelBtn.onclick = () => {
      card.remove();
      msg.setText("Cancelled.");
    };

    okBtn.onclick = async () => {
      okBtn.disabled = true;
      cancelBtn.disabled = true;
      okBtn.textContent = "Applying…";
      try {
        const resultMd = await onConfirm();
        card.remove();
        msg.setMarkdown(resultMd || "Done.");
      } catch (err) {
        card.remove();
        msg.setText(`Failed: ${err?.message || String(err)}`);
      }
    };

    actions.append(cancelBtn, okBtn);
    card.appendChild(actions);
    msg.body.appendChild(card);
    scrollFeedToBottom();
    return msg;
  }

  // ---------- Auto-Growing Textarea & Attached @Tab Chips ----------

  function autoResizeInput() {
    composerInput.style.height = "auto";
    composerInput.style.height = `${Math.min(132, Math.max(22, composerInput.scrollHeight))}px`;
  }

  function renderAttachedChips() {
    attachedChipsEl.replaceChildren();
    if (!attachedTabs.size) {
      attachedChipsEl.classList.add("hidden");
      return;
    }

    attachedChipsEl.classList.remove("hidden");
    for (const tab of attachedTabs.values()) {
      const chip = document.createElement("span");
      chip.className = "tab-chip";

      const label = document.createElement("span");
      label.className = "tab-chip-text";
      label.textContent = `@${tab.title}`;
      label.title = tab.url || tab.title;

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "tab-chip-remove";
      removeBtn.textContent = "×";
      removeBtn.title = "Remove attached tab";
      removeBtn.onclick = () => {
        attachedTabs.delete(tab.tabId);
        renderAttachedChips();
        updateComposerUI();
      };

      chip.append(label, removeBtn);
      attachedChipsEl.appendChild(chip);
    }
  }

  function attachTab(tab) {
    if (!tab?.tabId) return;
    attachedTabs.set(tab.tabId, {
      tabId: tab.tabId,
      title: truncate(tab.title || tab.url || `Tab #${tab.tabId}`, 40),
      url: tab.url || "",
      isInactive: Boolean(tab.isInactive),
    });
    renderAttachedChips();
    updateComposerUI();
  }

  // ---------- Active Tab / Live Selection / Flipping Scope ↔ Source Slot ----------

  function applySelectionSnapshot(tabId, selText = "", totalChars = null) {
    const clean = String(selText || "").trim();
    const charLen =
      typeof totalChars === "number" && totalChars > 0 ?
        totalChars
      : clean.length;
    const selectionSig =
      charLen > 0 ? `${tabId ?? 0}:${charLen}:${clean.slice(0, 60)}` : "";

    if (selectionSig !== dismissedSelectionSig) {
      dismissedSelectionSig = "";
    }

    const changed =
      activeTabState.selectionSig !== selectionSig ||
      activeTabState.hasSelection !== charLen > 0;

    activeTabState.hasSelection = charLen > 0;
    activeTabState.selectionChars = charLen;
    activeTabState.selectionSig = selectionSig;

    if (changed) {
      updateComposerUI();
    }
  }

  function applyLiveSelection(tab, selText, totalChars) {
    if (!tab?.id) return;
    if (activeTabState.tabId && activeTabState.tabId !== tab.id) {
      activeTabState.tabId = tab.id;
      activeTabState.title = tab.title || activeTabState.title;
      activeTabState.url = tab.url || activeTabState.url;
    }
    applySelectionSnapshot(tab.id, selText, totalChars);
  }

  async function refreshActiveTabContext() {
    const tab = await getActiveTabInfo();
    let groupTitle = "";
    const groupId = tab?.groupId ?? -1;

    if (groupId > -1) {
      try {
        const g = await chrome.tabGroups.get(groupId);
        groupTitle = g?.title || "Active Group";
      } catch {
        groupTitle = "Active Group";
      }
    }

    let selText = "";
    if (tab?.id && !isRestrictedUrl(tab.url) && !isTabInactive(tab)) {
      const sel = await getActiveSelectionText(400);
      selText = sel.text || "";
    }

    activeTabState.tabId = tab?.id ?? null;
    activeTabState.title = tab?.title || "";
    activeTabState.url = tab?.url || "";
    activeTabState.groupId = groupId;
    activeTabState.groupTitle = groupTitle;

    const groupOption = scopeSelect.querySelector('option[value="group"]');
    if (groupOption) {
      const inGroup = groupId > -1;
      groupOption.disabled = !inGroup;
      groupOption.textContent =
        inGroup ? `Group (${truncate(groupTitle, 14)})` : "Group (ungrouped)";
      if (!inGroup && scopeSelect.value === "group") {
        scopeSelect.value = "tab";
      }
    }

    applySelectionSnapshot(tab?.id ?? null, selText, selText.length);
    updateComposerUI();
  }

  function isZeroTokenMode() {
    return mode !== "chat";
  }

  // Returns { kind: "scope" } OR { kind: "source", label, clearable, onClear }
  function resolveScopeSlotState() {
    const supportsScope = mode === "chat" || mode === "summarize";

    if (stagedCapture) {
      return {
        kind: "source",
        label:
          mode === "chat" ?
            `Source: ${stagedCapture.label} capture`
          : "Source: Capture (OCR)",
        clearable: true,
        onClear: () => releaseStagedCapture(),
      };
    }

    if (attachedTabs.size) {
      const count = attachedTabs.size;
      const single = count === 1 ? [...attachedTabs.values()][0] : null;
      return {
        kind: "source",
        label:
          single ?
            `Source: @${truncate(single.title, 16)}`
          : `Source: ${count} @Tabs`,
        clearable: true,
        onClear: () => {
          attachedTabs.clear();
          renderAttachedChips();
          updateComposerUI();
        },
      };
    }

    if (hasActiveSelectionOverride()) {
      return {
        kind: "source",
        label: `Source: Selection (${activeTabState.selectionChars}c)`,
        clearable: true,
        onClear: () => {
          dismissedSelectionSig = activeTabState.selectionSig;
          updateComposerUI();
        },
      };
    }

    if (supportsScope) {
      return { kind: "scope" };
    }

    if (mode === "write") {
      return {
        kind: "source",
        label: "Source: Prompt",
        clearable: false,
        onClear: null,
      };
    }

    return {
      kind: "source",
      label: composerInput.value.trim() ? "Source: Typed text" : "Source: Text",
      clearable: false,
      onClear: null,
    };
  }

  function syncChatTogglesUI() {
    const info = llm.getSessionInfo();
    toolsToggleBtn.classList.toggle("is-on", info.agentEnabled);
    toolsToggleBtn.setAttribute("aria-pressed", String(info.agentEnabled));
    greedyToggleBtn.classList.toggle("is-on", info.mtpEnabled);
    greedyToggleBtn.setAttribute("aria-pressed", String(info.mtpEnabled));
  }

  function updateComposerUI() {
    // 4-tab active state
    for (const btn of modeTabBtns) {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    }

    // Left slot: Scope dropdown vs Source pill
    const slot = resolveScopeSlotState();
    if (slot.kind === "scope") {
      scopePickerWrap.classList.remove("hidden");
      sourcePill.classList.add("hidden");
      clearSourceAction = null;
    } else {
      scopePickerWrap.classList.add("hidden");
      sourcePill.classList.remove("hidden");
      sourcePill.classList.toggle("is-gemma", !isZeroTokenMode());
      sourcePillText.textContent = slot.label;
      sourcePillClearBtn.classList.toggle("hidden", !slot.clearable);
      clearSourceAction = slot.onClear;
    }

    // Right slot: exactly one pair visible per tab
    chatControls.classList.toggle("hidden", mode !== "chat");
    summarizeControls.classList.toggle("hidden", mode !== "summarize");
    writeControls.classList.toggle("hidden", mode !== "write");
    rewriteControls.classList.toggle("hidden", mode !== "rewrite");

    if (mode === "chat") {
      syncChatTogglesUI();
    }

    // Contextual textarea placeholder
    const hasExternal =
      Boolean(stagedCapture) ||
      attachedTabs.size > 0 ||
      hasActiveSelectionOverride();

    if (mode === "chat") {
      composerInput.placeholder =
        stagedCapture ?
          "Ask Gemma 4 about the staged capture (Enter to send)…"
        : "Ask Gemma 4… (@ to attach tab, Ctrl+V image)";
    } else if (mode === "summarize") {
      composerInput.placeholder =
        "Optional steering nudge (e.g. 'focus on dates & numbers') — or press Summarize…";
    } else if (mode === "write") {
      composerInput.placeholder =
        hasExternal ?
          "What should Writer draft using the attached source?…"
        : "What should Writer draft? (@ to attach reference tab)";
    } else {
      composerInput.placeholder =
        hasExternal ?
          "Optional steering note (e.g. 'keep it direct, no fluff')…"
        : "Paste or type text to rewrite…";
    }

    // Primary button styling & label
    runBtn.classList.remove("is-gemma", "is-zero", "is-stop");
    if (activeAbortController) {
      runBtn.classList.add("is-stop");
      runBtn.textContent = "Stop";
    } else if (mode === "chat") {
      runBtn.classList.add("is-gemma");
      runBtn.textContent = "Send";
    } else if (mode === "summarize") {
      runBtn.classList.add("is-zero");
      runBtn.textContent = "Summarize";
    } else if (mode === "write") {
      runBtn.classList.add("is-zero");
      runBtn.textContent = "Write";
    } else {
      runBtn.classList.add("is-zero");
      runBtn.textContent = "Rewrite";
    }
  }

  function setBusy(busy) {
    isBusy = busy;
    for (const btn of modeTabBtns) btn.disabled = busy;
    scopeSelect.disabled = busy;
    sourcePillClearBtn.disabled = busy;
    toolsToggleBtn.disabled = busy;
    greedyToggleBtn.disabled = busy;
    sumTypeSelect.disabled = busy;
    sumLengthSelect.disabled = busy;
    writeToneSelect.disabled = busy;
    writeLengthSelect.disabled = busy;
    rewriteToneSelect.disabled = busy;
    rewriteLengthSelect.disabled = busy;
    captureMenuBtn.disabled = busy;
    captureAskBtn.disabled = busy;
    captureSummarizeBtn.disabled = busy;
    updateComposerUI();
  }

  // ---------- Staged Capture Tray ----------

  function releaseStagedCapture(preserveUrl = null) {
    if (!stagedCapture) return;
    const url = stagedCapture.objectUrl;
    if (url && url !== preserveUrl && !chatObjectUrls.includes(url)) {
      releaseCaptureAsset(stagedCapture);
    }
    stagedCapture = null;
    renderCaptureTray();
    updateComposerUI();
  }

  function stageCapture(asset) {
    releaseStagedCapture();
    stagedCapture = asset;
    renderCaptureTray();
    updateComposerUI();
  }

  function renderCaptureTray() {
    if (!stagedCapture) {
      captureTray.classList.add("hidden");
      return;
    }

    captureTray.classList.remove("hidden");
    captureThumbImg.src = stagedCapture.objectUrl;
    captureTitle.textContent = `${stagedCapture.width} × ${stagedCapture.height} px`;

    const sourceNames = {
      tab: "Tab",
      full: "Full Pane",
      window: "Window",
      clipboard: "Clipboard",
    };
    captureSourceBadge.textContent =
      sourceNames[stagedCapture.source] || stagedCapture.label || "Capture";

    const resInfo = classifyCaptureResolution(stagedCapture);
    captureResBadge.className = "badge";
    if (resInfo.tier === "native") captureResBadge.classList.add("is-native");
    else if (resInfo.tier === "warn") captureResBadge.classList.add("is-warn");
    captureResBadge.textContent = resInfo.label;
  }

  function closeCaptureMenu() {
    captureMenuPopover.classList.add("hidden");
    captureMenuBtn.setAttribute("aria-expanded", "false");
  }

  // ---------- @Tab Autocomplete Popover (with Arrow-Key Scroll Follow) ----------

  function closeMentionPopover() {
    clearTimeout(mentionState.semanticTimer);
    mentionState.open = false;
    mentionState.items = [];
    mentionState.selectedIndex = 0;
    mentionPopover.classList.add("hidden");
  }

  function renderMentionList(headerText = "Open tabs") {
    mentionHeader.textContent = headerText;
    mentionList.replaceChildren();

    if (!mentionState.items.length) {
      const empty = document.createElement("div");
      empty.className = "mention-empty";
      empty.textContent = "No matching open tabs.";
      mentionList.appendChild(empty);
      return;
    }

    let activeEl = null;

    mentionState.items.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "option";
      const isSelected = idx === mentionState.selectedIndex;
      btn.className = `mention-item${isSelected ? " is-selected" : ""}`;
      btn.setAttribute("aria-selected", String(isSelected));
      if (isSelected) activeEl = btn;

      const top = document.createElement("div");
      top.className = "mention-item-top";

      const titleSpan = document.createElement("span");
      titleSpan.className = "mention-title";
      titleSpan.textContent = item.title;
      top.appendChild(titleSpan);

      if (item.isInactive) {
        const b = document.createElement("span");
        b.className = "badge is-warn";
        b.textContent = "inactive";
        top.appendChild(b);
      } else if (item.semanticScore) {
        const b = document.createElement("span");
        b.className = "badge is-zero";
        b.textContent = `semantic ${item.semanticScore}`;
        top.appendChild(b);
      }

      const urlSpan = document.createElement("span");
      urlSpan.className = "mention-url";
      urlSpan.textContent = item.url;

      btn.append(top, urlSpan);
      btn.onmousedown = (e) => {
        e.preventDefault();
        selectMentionItem(idx);
      };
      mentionList.appendChild(btn);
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
    autoResizeInput();

    attachTab(item);
    closeMentionPopover();
    composerInput.focus();
  }

  async function updateMentionPopover() {
    const val = composerInput.value;
    const caret = composerInput.selectionStart ?? val.length;
    const beforeCaret = val.slice(0, caret);
    const match = beforeCaret.match(/(^|\s)@([^\s@]*)$/);

    if (!match) {
      closeMentionPopover();
      return;
    }

    const query = match[2] || "";
    const startIndex = caret - query.length - 1;
    mentionState.open = true;
    mentionState.startIndex = startIndex;
    mentionState.endIndex = caret;
    mentionState.query = query;
    mentionState.selectedIndex = 0;

    clearTimeout(mentionState.semanticTimer);
    const seq = ++mentionState.requestSeq;

    const tabs = await queryTabs({ currentWindowOnly: false, query });
    if (seq !== mentionState.requestSeq || !mentionState.open) return;

    const lexicalItems = tabs
      .filter((t) => t.id && !isRestrictedUrl(t.url) && !attachedTabs.has(t.id))
      .slice(0, 12)
      .map((t) => ({
        tabId: t.id,
        title: truncate(t.title || "(untitled)", 56),
        url: truncate(t.url || "", 70),
        isInactive: isTabInactive(t),
      }));

    mentionState.items = lexicalItems;
    mentionPopover.classList.remove("hidden");

    if (lexicalItems.length || query.length < 2) {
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
          useDecisionRerank: false,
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
          mentionState.items.length ?
            `Semantic matches for "${query}"`
          : `No matches for "${query}"`,
        );
      } catch {
        if (seq === mentionState.requestSeq && mentionState.open) {
          renderMentionList(`No matches for "${query}"`);
        }
      }
    }, 240);
  }

  // ---------- Scope Tab Resolution Helper ----------

  async function resolveTabsForScope(scope) {
    if (attachedTabs.size) {
      const list = [];
      for (const chip of attachedTabs.values()) {
        list.push({
          id: chip.tabId,
          title: chip.title,
          url: chip.url,
          isInactive: chip.isInactive,
        });
      }
      return list;
    }

    if (scope === "group" && activeTabState.groupId > -1) {
      const tabs = await chrome.tabs.query({ groupId: activeTabState.groupId });
      return tabs.filter((t) => t.id && !isRestrictedUrl(t.url));
    }

    if (scope === "all") {
      const tabs = await chrome.tabs.query({});
      return tabs.filter((t) => t.id && !isRestrictedUrl(t.url));
    }

    const active = await getActiveTabInfo();
    return active?.id && !isRestrictedUrl(active.url) ? [active] : [];
  }

  // ---------- Execution: 1. Gemma 4 Chat ----------

  async function runGemmaChat(promptText, captureAsset = null) {
    const cleanPrompt = String(promptText || "").trim();
    if (!cleanPrompt || isBusy) return;

    let previewUrl = null;
    if (captureAsset?.objectUrl) {
      previewUrl = captureAsset.objectUrl;
      if (!chatObjectUrls.includes(previewUrl)) {
        chatObjectUrls.push(previewUrl);
      }
    }

    const scope = scopeSelect.value;
    const attachedSnapshot = [...attachedTabs.values()];
    const useSelectionOverride = hasActiveSelectionOverride();
    const chipPrefix =
      attachedSnapshot.length ?
        `${attachedSnapshot.map((t) => `[@${t.title}]`).join(" ")}\n`
      : "";

    appendMessage({
      role: "user",
      text: `${chipPrefix}${cleanPrompt}`,
      imageUrl: previewUrl,
    });

    const aiMsg = appendMessage({
      role: "ai",
      engine: "gemma",
      badge: "Gemma 4",
      text: "Thinking locally…",
      meta: "Gemma 4",
    });

    activeAbortController = new AbortController();
    const { signal } = activeAbortController;
    setBusy(true);

    let bitmap = null;
    const sourceTabMap = new Map();
    for (const chip of attachedSnapshot) {
      sourceTabMap.set(chip.tabId, {
        tabId: chip.tabId,
        title: chip.title,
        isInactive: chip.isInactive,
      });
    }

    try {
      const info = llm.getSessionInfo();
      let payload;

      if (captureAsset?.blob) {
        bitmap = await createImageBitmap(captureAsset.blob);
        const ctx = await extractCaptureContext(captureAsset, {
          maxChars: 5500,
          onStatus: (m) => setStatus(m),
        });
        const textPart =
          ctx.text ?
            `User request: ${cleanPrompt}\n\n${ctx.label} (use for exact wording of small text):\n"""\n${ctx.text}\n"""`
          : cleanPrompt;

        payload = [
          {
            role: "user",
            content: [
              { type: "text", value: textPart },
              { type: "image", value: bitmap },
            ],
          },
        ];
      } else {
        const contextBlocks = [];

        if (attachedSnapshot.length) {
          setStatus(
            `Pulling top chunks from ${attachedSnapshot.length} attached tab(s)…`,
          );
          const chunkResults = await getTabTopChunks({
            tabIds: attachedSnapshot.map((t) => t.tabId),
            query: cleanPrompt,
            maxChunksPerTab: 2,
            useDecisionRerank: true,
          });
          for (const entry of chunkResults) {
            if (!entry.chunks?.length) continue;
            const statusNote =
              entry.isInactive ?
                ` [INACTIVE/discarded, source: ${entry.indexSource}${entry.cachedAt ? `, cached ${entry.cachedAt}` : ""}]`
              : "";
            contextBlocks.push(
              `Attached tab #${entry.tabId} "${entry.title}"${statusNote}:\n${entry.chunks.map((c) => c.text).join("\n---\n")}`,
            );
          }
          setStatus("");
        } else if (useSelectionOverride) {
          const sel = await getActiveSelectionText(4500);
          if (sel.text) {
            contextBlocks.push(
              `Highlighted selection from "${sel.tab?.title || "active tab"}":\n"""\n${sel.text}\n"""`,
            );
            if (sel.tab?.id) {
              sourceTabMap.set(sel.tab.id, {
                tabId: sel.tab.id,
                title: truncate(sel.tab.title || sel.tab.url, 42),
                isInactive: false,
              });
            }
          }
        } else if (scope === "view") {
          const active = await getActiveTabInfo();
          if (active?.id && !isRestrictedUrl(active.url)) {
            const domText = await getPageText(5000);
            if (domText.length >= 200) {
              contextBlocks.push(
                `Active view ("${active.title}"):\n"""\n${domText}\n"""`,
              );
            } else {
              let tempAsset = null;
              try {
                tempAsset = await captureActiveTabAsset();
                const ctx = await extractCaptureContext(tempAsset, {
                  maxChars: 5000,
                  onStatus: (m) => setStatus(m),
                });
                if (ctx.text) {
                  contextBlocks.push(
                    `${ctx.label} ("${active.title}"):\n"""\n${ctx.text}\n"""`,
                  );
                }
              } catch {
                if (domText) {
                  contextBlocks.push(
                    `Active view ("${active.title}"):\n"""\n${domText}\n"""`,
                  );
                }
              } finally {
                releaseCaptureAsset(tempAsset);
              }
            }
          }
        } else if (scope === "group" && activeTabState.groupId > -1) {
          const groupTabs = await chrome.tabs.query({
            groupId: activeTabState.groupId,
          });
          const validIds = groupTabs
            .filter((t) => t.id && !isRestrictedUrl(t.url))
            .map((t) => t.id);
          if (validIds.length) {
            contextBlocks.push(
              `Active scope: Chrome Tab Group "${activeTabState.groupTitle}" (tabIds: [${validIds.join(", ")}]). Prefer scoping reads/searches to these tabs.`,
            );
          }
        } else if (scope === "all") {
          contextBlocks.push(
            `Active scope: All open browser tabs. Use search_memory / read_tabs as needed.`,
          );
        } else {
          const active = await getActiveTabInfo();
          if (info.agentEnabled) {
            if (active?.url) {
              contextBlocks.push(
                `Active tab context: #${active.id} "${active.title || "(untitled)"}" (${active.url})`,
              );
            }
          } else {
            const pageText = await getPageText(10000);
            if (pageText) {
              contextBlocks.push(
                `Webpage content ("${active?.title || ""}"):\n"""\n${pageText}\n"""`,
              );
            }
          }
        }

        payload =
          contextBlocks.length ?
            `${contextBlocks.join("\n\n")}\n\nUser request: ${cleanPrompt}`
          : cleanPrompt;
      }

      const turnResult = await llm.runTurn({
        payload,
        userSummaryText: cleanPrompt,
        needsImage: Boolean(bitmap),
        signal,
        onStatus: (m) => setStatus(m),
        onQuotaChange: (q) => onQuotaChange?.(q, llm.getSessionInfo()),
        onCompacted: (ev) => {
          postNotice(
            `Auto-compacted earlier context (${formatTokenCount(ev.beforeUsage)} → ${formatTokenCount(ev.afterUsage)} tokens) using 0-token Summarizer.`,
            { badge: "Context Compacted" },
          );
        },
        onChunk: (fullText) => {
          aiMsg.setMarkdown(fullText);
        },
        onToolStart: (toolName, args) => {
          const step = aiMsg.addToolStep(toolName, args);
          return { toolName, step };
        },
        onToolFinish: (token, res) => {
          token?.step?.finish({
            ok: res.ok,
            found: res.data?.found ?? res.ok,
            summary: res.summary,
            data: res.data,
            error: res.error,
          });
          if (token?.toolName) {
            collectSourceTabsFromToolData(
              token.toolName,
              res.data,
              sourceTabMap,
            );
            if (
              token.toolName === "search_memory" ||
              token.toolName === "organize_tabs"
            ) {
              onIndexMutated?.();
            }
            if (
              token.toolName === "invoke_webmcp" ||
              token.toolName === "list_tabs"
            ) {
              onWebMcpMutated?.();
            }
          }
        },
        confirmAction: (title, items) =>
          aiMsg.askConfirmation(title, items, {
            confirmLabel: "Confirm",
            danger: true,
            signal,
          }),
      });

      if (turnResult.aborted && !turnResult.text) {
        aiMsg.setText("Stopped.");
      } else if (!turnResult.text?.trim()) {
        aiMsg.setText("No response returned.");
      }

      if (sourceTabMap.size) {
        aiMsg.setSources([...sourceTabMap.values()].slice(0, 8));
      }

      const q = turnResult.quota || llm.getQuota();
      const usageStr =
        q.inputUsage !== null ?
          `Ctx ${formatTokenCount(q.inputUsage)} / ${formatTokenCount(q.inputQuota || LLM_CONTEXT_QUOTA_DEFAULT)} (${q.percent}%)`
        : "Gemma 4";
      aiMsg.setMeta(usageStr);
    } catch (err) {
      if (isCrashBreakerError(err)) {
        aiMsg.el.remove();
        postNotice(err.message, { badge: "Chrome Model Recovery" });
      } else if (signal.aborted) {
        if (
          !aiMsg.body.textContent.trim() ||
          aiMsg.body.textContent === "Thinking locally…"
        ) {
          aiMsg.setText("Stopped.");
        }
      } else {
        console.error("[Chat]", err);
        aiMsg.el.classList.remove("gemma");
        aiMsg.el.classList.add("error");
        aiMsg.setText(`Error: ${err?.message || String(err)}`);
      }
    } finally {
      bitmap?.close();
      activeAbortController = null;
      setBusy(false);
      setStatus("");
      onQuotaChange?.(llm.getQuota(), llm.getSessionInfo());
    }
  }

  // ---------- Execution: 2. Summarize (0-Token Summarizer) ----------

  async function runSummarize() {
    if (isBusy) return;

    const summaryType = sumTypeSelect.value;
    const length = sumLengthSelect.value;
    const label = SUMMARIZE_LABELS[summaryType] || "Summarize";
    const scope = scopeSelect.value;
    const typedText = composerInput.value.trim();
    const attachedSnapshot = [...attachedTabs.values()];
    const captureSnapshot = stagedCapture;
    const useSelectionOverride = hasActiveSelectionOverride();

    const retrySelf = async () => {
      setStatus("Downloading local EN↔SV translator…");
      const warm = await warmSwedishTranslators({
        onStatus: (m) => setStatus(m),
      });
      setStatus("");
      if (warm.ready) await runSummarize();
    };

    // Priority 1: Staged Capture (OCR → Summarize)
    if (captureSnapshot?.blob) {
      appendMessage({
        role: "user",
        text: `${label} · Capture (OCR)${typedText ? ` — "${typedText}"` : ""}`,
        imageUrl: captureSnapshot.objectUrl,
      });
      if (!chatObjectUrls.includes(captureSnapshot.objectUrl)) {
        chatObjectUrls.push(captureSnapshot.objectUrl);
      }

      const aiMsg = appendMessage({
        role: "ai",
        engine: "zero-token",
        badge: `${label} · 0-tok`,
        text: "Running local OCR & summarizing…",
        meta: `OCR → ${label} · 0 chat tokens`,
      });

      activeAbortController = new AbortController();
      const { signal } = activeAbortController;
      setBusy(true);

      try {
        const res = await ocrToWriting(captureSnapshot.blob, {
          task: "summarize",
          summaryType,
          length,
          context: typedText,
          signal,
          onStatus: (m) => setStatus(m),
          onChunk: (partial) => aiMsg.setMarkdown(partial),
        });

        if (res.kind === "notice") {
          aiMsg.el.remove();
          postNotice(res.text, {
            badge: res.needsUserGesture ? "Language Pack" : "Notice",
            retryAction: res.needsUserGesture ? retrySelf : null,
          });
          return;
        }

        aiMsg.setBridged(Boolean(res.bridgedFromSv));
        aiMsg.setMarkdown(res.text || "Empty summary.");
        aiMsg.setMeta(
          `OCR (${res.ocr?.blockCount || 0} blocks) → ${label} (${LENGTH_LABELS[length] || length}) · 0 chat tokens`,
        );
      } catch (err) {
        if (signal.aborted) {
          aiMsg.setText("Stopped.");
        } else {
          aiMsg.el.classList.remove("zero-token");
          aiMsg.el.classList.add("error");
          aiMsg.setText(`Error: ${err?.message || String(err)}`);
        }
      } finally {
        activeAbortController = null;
        setBusy(false);
        setStatus("");
      }
      return;
    }

    // Priority 2: Multi-tab Map-Reduce (multiple @Tabs, Group, or All Tabs)
    const multiTab =
      attachedSnapshot.length > 1 ||
      (!attachedSnapshot.length &&
        !useSelectionOverride &&
        (scope === "group" || scope === "all"));

    if (multiTab) {
      const targetTabs = (await resolveTabsForScope(scope)).slice(0, 10);
      if (!targetTabs.length) {
        postNotice("No readable open tabs found for the selected scope.");
        return;
      }

      const scopeLabel =
        attachedSnapshot.length > 1 ? `${attachedSnapshot.length} @Tabs`
        : scope === "group" ?
          `Group (${activeTabState.groupTitle || "Tab Group"})`
        : "All Open Tabs";

      appendMessage({
        role: "user",
        text: `${label} · ${scopeLabel} (${LENGTH_LABELS[length] || length})${typedText ? ` — "${typedText}"` : ""}`,
      });

      const aiMsg = appendMessage({
        role: "ai",
        engine: "zero-token",
        badge: `${label} · Map-Reduce · 0-tok`,
        text: `Summarizing ${targetTabs.length} tabs locally (0 chat tokens)…`,
        meta: `Summarizer Map-Reduce (${targetTabs.length} tabs) · 0 chat tokens`,
      });

      activeAbortController = new AbortController();
      const { signal } = activeAbortController;
      setBusy(true);

      try {
        const readTabs = await readMultipleTabs(
          targetTabs.map((t) => t.id),
          { maxCharsPerTab: 8000 },
        );

        const sections = [];
        const sourceChips = [];
        let anyBridged = false;

        for (let i = 0; i < readTabs.length; i++) {
          if (signal.aborted) break;
          const tab = readTabs[i];
          if (tab.missing || tab.restricted) continue;

          setStatus(
            `Summarizing tab ${i + 1}/${readTabs.length}: ${truncate(tab.title, 30)}…`,
          );

          let tabText = tab.text;
          let inactiveLabel = "";

          if (tab.isInactive) {
            const [cached] = await getTabTopChunks({
              tabIds: [tab.tabId],
              query: typedText,
              maxChunksPerTab: 3,
              useDecisionRerank: false,
            });
            tabText = (cached?.chunks || []).map((c) => c.text).join("\n\n");
            inactiveLabel = ` *(inactive · ${cached?.indexSource || "cached"}${cached?.cachedAt ? ` ${cached.cachedAt}` : ""})*`;
          }

          if (!tabText.trim()) continue;

          sourceChips.push({
            tabId: tab.tabId,
            title: truncate(tab.title || tab.url, 42),
            isInactive: tab.isInactive,
          });

          const res = await runDedicatedTask({
            task: "summarize",
            text: tabText,
            context: [
              `Webpage title: ${tab.title}`,
              typedText ? `Focus: ${typedText}` : "",
            ]
              .filter(Boolean)
              .join(" | "),
            summaryType,
            length: readTabs.length > 3 ? "short" : length,
            signal,
            onStatus: (m) => setStatus(m),
          });

          if (res.kind === "notice" && res.needsUserGesture) {
            aiMsg.el.remove();
            postNotice(res.text, {
              badge: "Language Pack",
              retryAction: retrySelf,
            });
            return;
          }

          if (res.bridgedFromSv) anyBridged = true;

          if (res.text?.trim()) {
            sections.push(
              `#### ${truncate(tab.title || tab.url, 72)}${inactiveLabel}\n${res.text.trim()}`,
            );
            aiMsg.setMarkdown(sections.join("\n\n"));
          }
        }

        if (!sections.length) {
          aiMsg.setText(
            signal.aborted ? "Stopped." : (
              "No readable text found across the selected tabs."
            ),
          );
        } else {
          aiMsg.setBridged(anyBridged);
          aiMsg.setSources(sourceChips);
          aiMsg.setMeta(
            `Summarizer Map-Reduce (${sections.length} tabs) · 0 chat tokens`,
          );
        }
      } catch (err) {
        if (signal.aborted) {
          if (!aiMsg.body.textContent.trim()) aiMsg.setText("Stopped.");
        } else {
          aiMsg.el.classList.remove("zero-token");
          aiMsg.el.classList.add("error");
          aiMsg.setText(`Error: ${err?.message || String(err)}`);
        }
      } finally {
        activeAbortController = null;
        setBusy(false);
        setStatus("");
      }
      return;
    }

    // Priority 3: Single source (@Tab(1) → Selection → Active Tab/View → Raw Typed Text)
    let payloadText = "";
    let steeringContext = "";
    let sourceLabel = "";
    const sourceChips = [];

    if (attachedSnapshot.length === 1) {
      const target = attachedSnapshot[0];
      sourceLabel = `@${target.title}`;
      sourceChips.push({
        tabId: target.tabId,
        title: target.title,
        isInactive: target.isInactive,
      });

      const [read] = await readMultipleTabs([target.tabId], {
        maxCharsPerTab: 11000,
      });
      if (read?.isInactive) {
        const [cached] = await getTabTopChunks({
          tabIds: [target.tabId],
          query: typedText,
          maxChunksPerTab: 4,
          useDecisionRerank: false,
        });
        payloadText = (cached?.chunks || []).map((c) => c.text).join("\n\n");
      } else {
        payloadText = read?.text || "";
      }
      steeringContext = typedText;
    } else if (useSelectionOverride) {
      const sel = await getActiveSelectionText(11000);
      if (sel.text) {
        payloadText = sel.text;
        sourceLabel = "Selection";
        steeringContext = typedText;
        if (sel.tab?.id) {
          sourceChips.push({
            tabId: sel.tab.id,
            title: truncate(sel.tab.title || sel.tab.url, 42),
            isInactive: false,
          });
        }
      }
    }

    if (!payloadText) {
      const active = await getActiveTabInfo();
      if (active?.id && !isRestrictedUrl(active.url)) {
        sourceLabel = scope === "view" ? "View" : "This Tab";
        sourceChips.push({
          tabId: active.id,
          title: truncate(active.title || active.url, 42),
          isInactive: isTabInactive(active),
        });
        let domText = await getPageText(11000);
        if (scope === "view" && domText.length < 200) {
          let tempAsset = null;
          try {
            tempAsset = await captureActiveTabAsset();
            const ctx = await extractCaptureContext(tempAsset, {
              maxChars: 8000,
              onStatus: (m) => setStatus(m),
            });
            if (ctx.text) {
              domText = ctx.text;
              sourceLabel = "View (OCR)";
            }
          } catch {
            // Keep DOM text
          } finally {
            releaseCaptureAsset(tempAsset);
          }
        }
        payloadText = domText;
        steeringContext = [
          active.title ? `Webpage title: ${active.title}` : "",
          typedText,
        ]
          .filter(Boolean)
          .join(" | ");
      }
    }

    // Fallback to raw typed text if on a restricted/blank page with no external text
    if (!payloadText.trim() && typedText) {
      payloadText = typedText;
      steeringContext = "";
      sourceLabel = "Typed text";
      sourceChips.length = 0;
    }

    if (!payloadText.trim()) {
      postNotice(
        "No readable text found on this tab. Highlight text, attach a @Tab, stage a capture, or paste text into the composer.",
      );
      return;
    }

    const noteSuffix =
      sourceLabel !== "Typed text" && typedText ? ` — "${typedText}"` : "";

    appendMessage({
      role: "user",
      text: `${label} · ${sourceLabel} (${LENGTH_LABELS[length] || length})${noteSuffix}`,
    });

    const aiMsg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge: `${label} · 0-tok`,
      text: "Summarizing locally (0 chat tokens)…",
      meta: `Summarizer (${LENGTH_LABELS[length] || length}) · 0 chat tokens`,
    });

    activeAbortController = new AbortController();
    const { signal } = activeAbortController;
    setBusy(true);

    try {
      const res = await runDedicatedTask({
        task: "summarize",
        text: payloadText,
        context: steeringContext,
        summaryType,
        length,
        signal,
        onStatus: (m) => setStatus(m),
        onChunk: (partial) => aiMsg.setMarkdown(partial),
      });

      if (res.kind === "notice") {
        aiMsg.el.remove();
        postNotice(res.text, {
          badge: res.needsUserGesture ? "Language Pack" : "Notice",
          retryAction: res.needsUserGesture ? retrySelf : null,
        });
        return;
      }

      if (signal.aborted && !res.text) {
        aiMsg.setText("Stopped.");
      } else {
        aiMsg.setBridged(Boolean(res.bridgedFromSv));
        aiMsg.setMarkdown(res.text || "Empty summary returned.");
      }

      if (sourceChips.length) aiMsg.setSources(sourceChips);
      aiMsg.setMeta(
        `${label} (${LENGTH_LABELS[length] || length})${res.trimmed ? " · trimmed" : ""} · 0 chat tokens`,
      );
    } catch (err) {
      if (isUserGestureError(err)) {
        aiMsg.el.remove();
        postNotice(err.message, {
          badge: "Language Pack",
          retryAction: retrySelf,
        });
      } else if (signal.aborted) {
        if (!aiMsg.body.textContent.trim()) aiMsg.setText("Stopped.");
      } else {
        aiMsg.el.classList.remove("zero-token");
        aiMsg.el.classList.add("error");
        aiMsg.setText(`Error: ${err?.message || String(err)}`);
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
      setStatus("");
    }
  }

  // ---------- Execution: 3. Write (0-Token Stateless Writer) ----------

  async function runWrite(briefOverride = null) {
    if (isBusy) return;
    const brief = String(
      briefOverride !== null ? briefOverride : composerInput.value,
    ).trim();

    if (!brief) {
      setStatus("Enter a short writing prompt first.");
      setTimeout(() => setStatus(""), 2000);
      return;
    }

    const tone = writeToneSelect.value;
    const length = writeLengthSelect.value;
    const attachedSnapshot = [...attachedTabs.values()];
    const captureSnapshot = stagedCapture;
    const useSelectionOverride = hasActiveSelectionOverride();

    const retrySelf = async () => {
      setStatus("Downloading local EN↔SV translator…");
      const warm = await warmSwedishTranslators({
        onStatus: (m) => setStatus(m),
      });
      setStatus("");
      if (warm.ready) await runWrite(brief);
    };

    appendMessage({
      role: "user",
      text: `Write (${tone} · ${length}): ${brief}`,
    });

    const aiMsg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge: "Write · 0-tok",
      text: "Drafting locally (0 chat tokens)…",
      meta: `Writer (${tone}, ${length}) · 0 chat tokens`,
    });

    activeAbortController = new AbortController();
    const { signal } = activeAbortController;
    setBusy(true);

    try {
      const contextParts = [];
      const sourceTabs = [];

      if (captureSnapshot?.blob) {
        setStatus("Running local OCR on staged capture for reference…");
        const ocr = await extractTextFromBlob(captureSnapshot.blob, {
          maxChars: 3000,
        });
        if (ocr.text.trim()) {
          contextParts.push(`Reference OCR text:\n${ocr.text}`);
        }
      } else if (attachedSnapshot.length) {
        const chunkResults = await getTabTopChunks({
          tabIds: attachedSnapshot.map((t) => t.tabId),
          query: brief,
          maxChunksPerTab: 2,
          useDecisionRerank: false,
        });
        for (const entry of chunkResults) {
          if (entry.chunks?.length) {
            sourceTabs.push({
              tabId: entry.tabId,
              title: entry.title,
              isInactive: entry.isInactive,
            });
            contextParts.push(
              `Reference tab "${entry.title}":\n${entry.chunks.map((c) => c.text).join("\n")}`,
            );
          }
        }
      } else if (useSelectionOverride) {
        const sel = await getActiveSelectionText(2500);
        if (sel.text) {
          contextParts.push(`Highlighted reference:\n${sel.text}`);
          if (sel.tab?.id) {
            sourceTabs.push({
              tabId: sel.tab.id,
              title: truncate(sel.tab.title || sel.tab.url, 42),
              isInactive: false,
            });
          }
        }
      }

      const res = await runDedicatedTask({
        task: "write",
        text: brief,
        context: contextParts.join("\n\n").slice(0, 3500),
        tone,
        length,
        signal,
        onStatus: (m) => setStatus(m),
        onChunk: (partial) => aiMsg.setMarkdown(partial),
      });

      if (res.kind === "notice") {
        aiMsg.el.remove();
        postNotice(res.text, {
          badge: res.needsUserGesture ? "Language Pack" : "Notice",
          retryAction: res.needsUserGesture ? retrySelf : null,
        });
        return;
      }

      if (signal.aborted && !res.text) {
        aiMsg.setText("Stopped.");
      } else {
        aiMsg.setBridged(Boolean(res.bridgedFromSv));
        aiMsg.setMarkdown(res.text || "Empty draft returned.");
        if (sourceTabs.length) aiMsg.setSources(sourceTabs);
      }
    } catch (err) {
      if (isUserGestureError(err)) {
        aiMsg.el.remove();
        postNotice(err.message, {
          badge: "Language Pack",
          retryAction: retrySelf,
        });
      } else if (signal.aborted) {
        aiMsg.setText("Stopped.");
      } else {
        aiMsg.el.classList.remove("zero-token");
        aiMsg.el.classList.add("error");
        aiMsg.setText(`Error: ${err?.message || String(err)}`);
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
      setStatus("");
    }
  }

  // ---------- Execution: 4. Rewrite (0-Token Stateless Rewriter) ----------

  async function runRewrite() {
    if (isBusy) return;

    const tone = rewriteToneSelect.value;
    const length = rewriteLengthSelect.value;
    const typedText = composerInput.value.trim();
    const attachedSnapshot = [...attachedTabs.values()];
    const captureSnapshot = stagedCapture;
    const useSelectionOverride = hasActiveSelectionOverride();

    const retrySelf = async () => {
      setStatus("Downloading local EN↔SV translator…");
      const warm = await warmSwedishTranslators({
        onStatus: (m) => setStatus(m),
      });
      setStatus("");
      if (warm.ready) await runRewrite();
    };

    // Priority 1: Staged Capture (OCR → Rewrite)
    if (captureSnapshot?.blob) {
      appendMessage({
        role: "user",
        text: `Rewrite · Capture (OCR) (${REWRITE_TONE_LABELS[tone]} · ${LENGTH_LABELS[length]})${typedText ? ` — "${typedText}"` : ""}`,
        imageUrl: captureSnapshot.objectUrl,
      });
      if (!chatObjectUrls.includes(captureSnapshot.objectUrl)) {
        chatObjectUrls.push(captureSnapshot.objectUrl);
      }

      const aiMsg = appendMessage({
        role: "ai",
        engine: "zero-token",
        badge: "Rewrite · 0-tok",
        text: "Running local OCR & rewriting…",
        meta: `OCR → Rewrite · 0 chat tokens`,
      });

      activeAbortController = new AbortController();
      const { signal } = activeAbortController;
      setBusy(true);

      try {
        const res = await ocrToWriting(captureSnapshot.blob, {
          task: "rewrite",
          tone,
          length,
          context: typedText,
          signal,
          onStatus: (m) => setStatus(m),
          onChunk: (partial) => aiMsg.setMarkdown(partial),
        });

        if (res.kind === "notice") {
          aiMsg.el.remove();
          postNotice(res.text, {
            badge: res.needsUserGesture ? "Language Pack" : "Notice",
            retryAction: res.needsUserGesture ? retrySelf : null,
          });
          return;
        }

        aiMsg.setBridged(Boolean(res.bridgedFromSv));
        aiMsg.setMarkdown(res.text || "Empty result.");
        aiMsg.setMeta(
          `OCR (${res.ocr?.blockCount || 0} blocks) → Rewrite (${REWRITE_TONE_LABELS[tone]} · ${LENGTH_LABELS[length]}) · 0 chat tokens`,
        );
      } catch (err) {
        if (signal.aborted) {
          aiMsg.setText("Stopped.");
        } else {
          aiMsg.el.classList.remove("zero-token");
          aiMsg.el.classList.add("error");
          aiMsg.setText(`Error: ${err?.message || String(err)}`);
        }
      } finally {
        activeAbortController = null;
        setBusy(false);
        setStatus("");
      }
      return;
    }

    // Priority 2/3/4: @Tab → Selection → Textarea
    let payloadText = "";
    let steeringContext = "";
    let sourceLabel = "";
    const sourceChips = [];

    if (attachedSnapshot.length) {
      const target = attachedSnapshot[0];
      sourceLabel = `@${target.title}`;
      sourceChips.push({
        tabId: target.tabId,
        title: target.title,
        isInactive: target.isInactive,
      });

      const [read] = await readMultipleTabs([target.tabId], {
        maxCharsPerTab: 4500,
      });
      if (read?.isInactive) {
        const [cached] = await getTabTopChunks({
          tabIds: [target.tabId],
          query: typedText,
          maxChunksPerTab: 3,
          useDecisionRerank: false,
        });
        payloadText = (cached?.chunks || []).map((c) => c.text).join("\n\n");
      } else {
        payloadText = read?.text || "";
      }
      steeringContext = typedText;
    } else if (useSelectionOverride) {
      const sel = await getActiveSelectionText(4500);
      if (sel.text) {
        payloadText = sel.text;
        sourceLabel = "Selection";
        steeringContext = typedText;
        if (sel.tab?.id) {
          sourceChips.push({
            tabId: sel.tab.id,
            title: truncate(sel.tab.title || sel.tab.url, 42),
            isInactive: false,
          });
        }
      }
    } else if (typedText) {
      payloadText = typedText;
      sourceLabel = "Typed text";
    }

    if (!payloadText.trim()) {
      postNotice(
        "Highlight text on the page, attach a @Tab, stage a capture, or paste text into the composer to rewrite.",
      );
      return;
    }

    const noteSuffix =
      sourceLabel !== "Typed text" && typedText ? ` — "${typedText}"` : "";

    appendMessage({
      role: "user",
      text: `Rewrite · ${sourceLabel} (${REWRITE_TONE_LABELS[tone]} · ${LENGTH_LABELS[length]})${noteSuffix}`,
    });

    const aiMsg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge: "Rewrite · 0-tok",
      text: "Rewriting locally (0 chat tokens)…",
      meta: `Rewriter (${REWRITE_TONE_LABELS[tone]} · ${LENGTH_LABELS[length]}) · 0 chat tokens`,
    });

    activeAbortController = new AbortController();
    const { signal } = activeAbortController;
    setBusy(true);

    try {
      const res = await runDedicatedTask({
        task: "rewrite",
        text: payloadText,
        context: steeringContext,
        tone,
        length,
        signal,
        onStatus: (m) => setStatus(m),
        onChunk: (partial) => aiMsg.setMarkdown(partial),
      });

      if (res.kind === "notice") {
        aiMsg.el.remove();
        postNotice(res.text, {
          badge: res.needsUserGesture ? "Language Pack" : "Notice",
          retryAction: res.needsUserGesture ? retrySelf : null,
        });
        return;
      }

      if (signal.aborted && !res.text) {
        aiMsg.setText("Stopped.");
      } else {
        aiMsg.setBridged(Boolean(res.bridgedFromSv));
        aiMsg.setMarkdown(res.text || "Empty rewrite returned.");
      }

      if (sourceChips.length) aiMsg.setSources(sourceChips);
      aiMsg.setMeta(
        `Rewrite (${REWRITE_TONE_LABELS[tone]} · ${LENGTH_LABELS[length]})${res.trimmed ? " · trimmed" : ""} · 0 chat tokens`,
      );
    } catch (err) {
      if (isUserGestureError(err)) {
        aiMsg.el.remove();
        postNotice(err.message, {
          badge: "Language Pack",
          retryAction: retrySelf,
        });
      } else if (signal.aborted) {
        if (!aiMsg.body.textContent.trim()) aiMsg.setText("Stopped.");
      } else {
        aiMsg.el.classList.remove("zero-token");
        aiMsg.el.classList.add("error");
        aiMsg.setText(`Error: ${err?.message || String(err)}`);
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
      setStatus("");
    }
  }

  // ---------- Execution: Standalone Drawer Proofread (0-Token, EN-only) ----------

  async function runProofread() {
    if (isBusy) return;

    const typedText = composerInput.value.trim();
    const attachedSnapshot = [...attachedTabs.values()];
    const captureSnapshot = stagedCapture;
    const useSelectionOverride = hasActiveSelectionOverride();

    // Priority 1: Staged Capture (OCR → Proofread)
    if (captureSnapshot?.blob) {
      appendMessage({
        role: "user",
        text: "Proofread · Capture (OCR)",
        imageUrl: captureSnapshot.objectUrl,
      });
      if (!chatObjectUrls.includes(captureSnapshot.objectUrl)) {
        chatObjectUrls.push(captureSnapshot.objectUrl);
      }

      const aiMsg = appendMessage({
        role: "ai",
        engine: "zero-token",
        badge: "Proofread · 0-tok",
        text: "Running local OCR & proofreading…",
        copyLabel: "Copy Clean",
        meta: "OCR → Proofreader · 0 chat tokens",
      });

      activeAbortController = new AbortController();
      const { signal } = activeAbortController;
      setBusy(true);

      try {
        const res = await ocrToWriting(captureSnapshot.blob, {
          task: "proofread",
          signal,
          onStatus: (m) => setStatus(m),
        });

        if (res.kind === "notice") {
          aiMsg.el.remove();
          postNotice(res.text, { badge: "Proofread" });
          return;
        }

        aiMsg.setProofreadDiff(res.diffSegments, res.text);
        aiMsg.setMeta(
          `OCR (${res.ocr?.blockCount || 0} blocks) → Proofreader · 0 chat tokens`,
        );
      } catch (err) {
        if (signal.aborted) {
          aiMsg.setText("Stopped.");
        } else {
          aiMsg.el.classList.remove("zero-token");
          aiMsg.el.classList.add("error");
          aiMsg.setText(`Error: ${err?.message || String(err)}`);
        }
      } finally {
        activeAbortController = null;
        setBusy(false);
        setStatus("");
      }
      return;
    }

    // Priority 2/3/4: @Tab → Selection → Textarea
    let payloadText = "";
    let sourceLabel = "";
    const sourceChips = [];

    if (attachedSnapshot.length) {
      const target = attachedSnapshot[0];
      sourceLabel = `@${target.title}`;
      sourceChips.push({
        tabId: target.tabId,
        title: target.title,
        isInactive: target.isInactive,
      });
      const [read] = await readMultipleTabs([target.tabId], {
        maxCharsPerTab: 4500,
      });
      if (read?.isInactive) {
        const [cached] = await getTabTopChunks({
          tabIds: [target.tabId],
          maxChunksPerTab: 3,
          useDecisionRerank: false,
        });
        payloadText = (cached?.chunks || []).map((c) => c.text).join("\n\n");
      } else {
        payloadText = read?.text || "";
      }
    } else if (useSelectionOverride) {
      const sel = await getActiveSelectionText(4500);
      if (sel.text) {
        payloadText = sel.text;
        sourceLabel = "Selection";
        if (sel.tab?.id) {
          sourceChips.push({
            tabId: sel.tab.id,
            title: truncate(sel.tab.title || sel.tab.url, 42),
            isInactive: false,
          });
        }
      }
    } else if (typedText) {
      payloadText = typedText;
      sourceLabel = "Typed text";
    }

    if (!payloadText.trim()) {
      postNotice(
        "Highlight text, attach a @Tab, stage a capture, or paste text in the composer to proofread.",
        { badge: "Proofread" },
      );
      return;
    }

    appendMessage({
      role: "user",
      text: `Proofread · ${sourceLabel} (${payloadText.length.toLocaleString()} chars)`,
    });

    const aiMsg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge: "Proofread · 0-tok",
      text: "Proofreading locally (0 chat tokens)…",
      copyLabel: "Copy Clean",
      meta: "Proofreader · 0 chat tokens",
    });

    activeAbortController = new AbortController();
    const { signal } = activeAbortController;
    setBusy(true);

    try {
      const res = await runDedicatedTask({
        task: "proofread",
        text: payloadText,
        signal,
        onStatus: (m) => setStatus(m),
      });

      if (res.kind === "notice") {
        aiMsg.el.remove();
        postNotice(res.text, { badge: "Proofread" });
        return;
      }

      if (signal.aborted && !res.text) {
        aiMsg.setText("Stopped.");
      } else {
        aiMsg.setProofreadDiff(res.diffSegments, res.text);
        if (sourceChips.length) aiMsg.setSources(sourceChips);
      }
    } catch (err) {
      if (signal.aborted) {
        aiMsg.setText("Stopped.");
      } else {
        aiMsg.el.classList.remove("zero-token");
        aiMsg.el.classList.add("error");
        aiMsg.setText(`Error: ${err?.message || String(err)}`);
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
      setStatus("");
    }
  }

  // ---------- Submit Dispatcher ----------

  async function submitComposer() {
    if (activeAbortController) {
      activeAbortController.abort();
      return;
    }
    if (isBusy) return;

    closeMentionPopover();
    closeCaptureMenu();

    if (mode === "summarize") {
      await runSummarize();
      return;
    }
    if (mode === "write") {
      await runWrite();
      return;
    }
    if (mode === "rewrite") {
      await runRewrite();
      return;
    }

    const text = composerInput.value.trim();
    if (!text) return;

    composerInput.value = "";
    autoResizeInput();

    if (stagedCapture) {
      const asset = stagedCapture;
      if (!chatObjectUrls.includes(asset.objectUrl)) {
        chatObjectUrls.push(asset.objectUrl);
      }
      releaseStagedCapture(asset.objectUrl);
      await runGemmaChat(text, asset);
      return;
    }

    await runGemmaChat(text, null);
  }

  // ---------- Event Wiring ----------

  for (const btn of modeTabBtns) {
    btn.onclick = () => {
      if (isBusy) return;
      mode = btn.dataset.mode;
      updateComposerUI();
      composerInput.focus();
    };
  }

  toolsToggleBtn.onclick = () => {
    if (isBusy) return;
    const next = !llm.getSessionInfo().agentEnabled;
    llm.setAgentEnabled(next);
    syncChatTogglesUI();
    onQuotaChange?.(llm.getQuota(), llm.getSessionInfo());
  };

  greedyToggleBtn.onclick = () => {
    if (isBusy) return;
    const next = !llm.getSessionInfo().mtpEnabled;
    llm.setMtpEnabled(next);
    syncChatTogglesUI();
    onQuotaChange?.(llm.getQuota(), llm.getSessionInfo());
  };

  sourcePillClearBtn.onclick = () => {
    if (isBusy || typeof clearSourceAction !== "function") return;
    clearSourceAction();
  };

  scopeSelect.onchange = () => updateComposerUI();

  composerInput.addEventListener("input", () => {
    autoResizeInput();
    updateMentionPopover();
    if (mode === "rewrite") {
      updateComposerUI();
    }
  });

  composerInput.addEventListener("keydown", (e) => {
    if (mentionState.open) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (mentionState.items.length) {
          mentionState.selectedIndex =
            (mentionState.selectedIndex + 1) % mentionState.items.length;
          renderMentionList(mentionHeader.textContent);
        }
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (mentionState.items.length) {
          mentionState.selectedIndex =
            (mentionState.selectedIndex - 1 + mentionState.items.length) %
            mentionState.items.length;
          renderMentionList(mentionHeader.textContent);
        }
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (mentionState.items.length) {
          e.preventDefault();
          selectMentionItem(mentionState.selectedIndex);
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeMentionPopover();
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitComposer();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && activePickerCancel) {
      e.preventDefault();
      activePickerCancel();
    }
  });

  document.addEventListener("paste", async (e) => {
    if (isBusy) return;
    const items = e.clipboardData?.items;
    if (!items) return;

    const imageItem = Array.from(items).find((item) =>
      item.type.startsWith("image/"),
    );
    if (!imageItem) return;

    e.preventDefault();
    const file = imageItem.getAsFile();
    if (!file) return;

    try {
      const asset = await assetFromPastedImage(file);
      stageCapture(asset);
      composerInput.focus();
    } catch (err) {
      postNotice(`Clipboard image paste failed: ${err.message}`);
    }
  });

  runBtn.onclick = () => submitComposer();

  // Capture Menu
  captureMenuBtn.onclick = (e) => {
    e.stopPropagation();
    const opening = captureMenuPopover.classList.toggle("hidden") === false;
    captureMenuBtn.setAttribute("aria-expanded", String(opening));
  };

  document.addEventListener("click", (e) => {
    if (
      !captureMenuPopover.classList.contains("hidden") &&
      !captureMenuPopover.contains(e.target) &&
      e.target !== captureMenuBtn
    ) {
      closeCaptureMenu();
    }
    if (
      mentionState.open &&
      !mentionPopover.contains(e.target) &&
      e.target !== composerInput
    ) {
      closeMentionPopover();
    }
  });

  captureSeeTabBtn.onclick = async () => {
    closeCaptureMenu();
    if (isBusy) return;
    setBusy(true);
    try {
      const asset = await captureActiveTabAsset();
      stageCapture(asset);
    } catch (err) {
      postNotice(`Tab screenshot failed: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  captureFullPaneBtn.onclick = async () => {
    closeCaptureMenu();
    if (isBusy) return;
    setBusy(true);
    captureAbortBtn.disabled = false;
    captureAbortBtn.classList.remove("hidden");
    captureAbortBtn.textContent = "Cancel";

    try {
      const asset = await captureFullPageAsset({
        onStatus: (m) => setStatus(m),
        onPhase: (phase) => {
          if (phase === "picking") captureAbortBtn.textContent = "Cancel";
          else if (phase === "capturing") captureAbortBtn.textContent = "Stop";
        },
        onSliceProgress: (cur, total) => {
          captureAbortBtn.textContent = `Stop (${cur}/~${total})`;
        },
        onCancelHandle: (fn) => {
          activePickerCancel = fn;
        },
        onController: (ctrl) => {
          activeStitchController = ctrl;
        },
      });
      if (asset) stageCapture(asset);
    } catch (err) {
      postNotice(`Full-pane capture failed: ${err.message}`);
    } finally {
      activePickerCancel = null;
      activeStitchController = null;
      captureAbortBtn.disabled = false;
      captureAbortBtn.classList.add("hidden");
      setBusy(false);
      setStatus("");
    }
  };

  captureWindowBtn.onclick = async () => {
    closeCaptureMenu();
    if (isBusy) return;
    setBusy(true);
    try {
      const asset = await captureDisplayWindowAsset();
      stageCapture(asset);
    } catch (err) {
      if (err?.name !== "NotAllowedError") {
        postNotice(`Window capture failed: ${err.message}`);
      }
    } finally {
      setBusy(false);
    }
  };

  captureAbortBtn.onclick = () => {
    if (activePickerCancel) {
      activePickerCancel();
    } else if (activeStitchController) {
      captureAbortBtn.disabled = true;
      captureAbortBtn.textContent = "Stopping…";
      activeStitchController.requestStop();
    }
  };

  // Staged Capture Tray Actions
  captureThumbBtn.onclick = () => {
    if (stagedCapture?.objectUrl) {
      chrome.tabs.create({ url: stagedCapture.objectUrl });
    }
  };

  captureDismissBtn.onclick = () => releaseStagedCapture();

  captureSaveBtn.onclick = () => {
    if (!stagedCapture) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const link = document.createElement("a");
    link.href = stagedCapture.objectUrl;
    link.download = `gemma-${stagedCapture.source}-${stamp}.png`;
    link.click();
  };

  captureCopyImgBtn.onclick = async () => {
    if (!stagedCapture?.blob || captureCopyImgBtn.disabled) return;
    captureCopyImgBtn.disabled = true;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": stagedCapture.blob }),
      ]);
      captureCopyImgBtn.textContent = "Copied ✓";
    } catch (err) {
      console.error("[Copy Img]", err);
      captureCopyImgBtn.textContent = "Failed";
    } finally {
      setTimeout(() => {
        captureCopyImgBtn.textContent = "Copy Img";
        captureCopyImgBtn.disabled = false;
      }, 1500);
    }
  };

  captureCopyOcrBtn.onclick = async () => {
    if (!stagedCapture?.blob || captureCopyOcrBtn.disabled) return;
    captureCopyOcrBtn.disabled = true;
    captureCopyOcrBtn.textContent = "Reading…";
    try {
      const { text } = await extractTextFromBlob(stagedCapture.blob, {
        maxChars: 20000,
      });
      if (!text) {
        captureCopyOcrBtn.textContent = "No text";
      } else {
        await navigator.clipboard.writeText(text);
        captureCopyOcrBtn.textContent = `Copied (${text.length}c)`;
      }
    } catch (err) {
      console.error("[Copy OCR]", err);
      captureCopyOcrBtn.textContent = "OCR failed";
    } finally {
      setTimeout(() => {
        captureCopyOcrBtn.textContent = "Copy OCR";
        captureCopyOcrBtn.disabled = false;
      }, 1600);
    }
  };

  captureSummarizeBtn.onclick = () => {
    if (!stagedCapture || isBusy) return;
    mode = "summarize";
    updateComposerUI();
    composerInput.focus();
  };

  captureAskBtn.onclick = async () => {
    if (!stagedCapture || isBusy) return;
    mode = "chat";
    updateComposerUI();

    const prompt =
      composerInput.value.trim() ||
      "Describe what you see in this capture and highlight the key information.";
    composerInput.value = "";
    autoResizeInput();

    const asset = stagedCapture;
    if (!chatObjectUrls.includes(asset.objectUrl)) {
      chatObjectUrls.push(asset.objectUrl);
    }
    releaseStagedCapture(asset.objectUrl);
    await runGemmaChat(prompt, asset);
  };

  // ---------- Public API for panel.js & drawers.js ----------

  function clearAll() {
    activeAbortController?.abort();
    activePickerCancel?.();
    activeStitchController?.requestStop();
    releaseStagedCapture();
    attachedTabs.clear();
    renderAttachedChips();
    dismissedSelectionSig = "";
    closeMentionPopover();
    closeCaptureMenu();

    while (chatObjectUrls.length) {
      URL.revokeObjectURL(chatObjectUrls.pop());
    }

    chatFeed.replaceChildren();
    chatFeed.appendChild(emptyState);
    emptyState.classList.remove("hidden");
    setStatus("");
    updateComposerUI();
  }

  function dispose() {
    activeAbortController?.abort();
    releaseStagedCapture();
    while (chatObjectUrls.length) {
      URL.revokeObjectURL(chatObjectUrls.pop());
    }
  }

  updateComposerUI();
  refreshActiveTabContext().catch(() => {});

  return {
    isBusy: () => isBusy,
    setStatus,
    postNotice,
    postZeroTokenCard,
    postConfirmationCard,
    refreshActiveTabContext,
    applyLiveSelection,
    runProofread,
    clearAll,
    dispose,
  };
}
