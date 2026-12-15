// Main Feed, Staged Capture Tray, @Tab Autocomplete (with scroll follow),
// 4-Tab Pixel-Locked Composer (Chat | Summarize | Write | Rewrite),
// Unified Context + Capture + Scope Popover, and Shared Zero-Token Task Runner.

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
  BRAND,
  formatTokenCount,
  isRestrictedUrl,
  LLM_CONTEXT_QUOTA_DEFAULT,
  truncate,
} from "./core.js";
import { createCaptureTrayController } from "./chat-capture.js";
import { createFeedController } from "./chat-feed.js";
import { createMentionController } from "./chat-mention.js";
import { isCrashBreakerError } from "./llm.js";
import { getTabTopChunks } from "./semantic.js";
import {
  getActiveSelectionText,
  getActiveTabInfo,
  getPageText,
  isTabInactive,
  readMultipleTabs,
} from "./tabs.js";
import {
  comboify,
  createIcon,
  createLightbox,
  guardedTransition,
} from "./ui.js";
import { ocrToWriting, runDedicatedTask } from "./writing.js";

const SCOPE_LABELS = Object.freeze({
  tab: "This Tab",
  view: "Visible View",
  group: "Tab Group",
  all: "All Tabs",
  prompt: "Prompt / Typed",
});

const MODE_CONFIG = Object.freeze({
  chat: {
    cta: "Send",
    placeholder: "Ask Gemma… (@ tab, Ctrl+V image)",
    badgeClass: "is-gemma",
    scopes: ["tab", "view", "group", "all"],
    defaultScope: "tab",
  },
  summarize: {
    cta: "Summarize",
    placeholder: "Optional focus (e.g. dates & numbers)…",
    badgeClass: "is-zero",
    scopes: ["tab", "view", "group", "all"],
    defaultScope: "tab",
  },
  write: {
    cta: "Write",
    placeholder: "What should Writer draft? (@ reference tab)",
    badgeClass: "is-write",
    scopes: ["prompt", "tab"],
    defaultScope: "prompt",
  },
  rewrite: {
    cta: "Rewrite",
    placeholder: "Paste text or optional rewrite note…",
    badgeClass: "is-rewrite",
    scopes: ["prompt", "tab"],
    defaultScope: "prompt",
  },
});

function collectSourceTabsFromToolData(toolName, data, targetMap) {
  if (!data || typeof data !== "object") return;

  const pushTab = (entry) => {
    const id = Number(entry?.tabId ?? entry?.id);
    if (!Number.isInteger(id) || targetMap.has(id)) return;
    targetMap.set(id, {
      tabId: id,
      title: truncate(entry.title || entry.url || `Tab #${id}`, 42),
      isInactive: Boolean(entry.isInactive),
    });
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
    for (const c of data.clusters || []) {
      for (const t of c.tabs || []) pushTab(t);
    }
    for (const p of data.pairs || []) {
      if (p.tabA) pushTab(p.tabA);
      if (p.tabB) pushTab(p.tabB);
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
  onRequestSyncTabs = null,
  onOpenModeOptions = null,
  onCloseWorkspace = null,
}) {
  for (const el of document.querySelectorAll("[data-brand-name]")) {
    el.textContent = BRAND.name;
  }
  for (const el of document.querySelectorAll("[data-brand-subtitle]")) {
    el.textContent = BRAND.subtitle;
  }

  const lightbox = createLightbox();
  const statusStrip = document.getElementById("statusStrip");
  const captureAbortBtn = document.getElementById("captureAbortBtn");
  const unifiedConsole = document.getElementById("unifiedConsole");
  const chatFeed = document.getElementById("chatFeed");
  const emptyState = document.getElementById("emptyState");

  const captureTray = document.getElementById("captureTray");
  const captureThumbBtn = document.getElementById("captureThumbBtn");
  const captureThumbImg = document.getElementById("captureThumbImg");
  const captureTitle = document.getElementById("captureTitle");
  const captureDismissBtn = document.getElementById("captureDismissBtn");
  const captureSaveBtn = document.getElementById("captureSaveBtn");
  const captureCopyImgBtn = document.getElementById("captureCopyImgBtn");
  const captureCopyOcrBtn = document.getElementById("captureCopyOcrBtn");

  const mentionPopover = document.getElementById("mentionPopover");
  const mentionHeader = document.getElementById("mentionHeader");
  const mentionList = document.getElementById("mentionList");

  const modeOptionsToggleBtn = document.getElementById("modeOptionsToggleBtn");
  const modeOptionsDrawer = document.getElementById("modeOptionsDrawer");
  const modeTabBtns = [...document.querySelectorAll(".mode-tab")];
  const contextTrigger = document.getElementById("contextTrigger");
  const contextTriggerLabel = document.getElementById("contextTriggerLabel");
  const contextClearBtn = document.getElementById("contextClearBtn");
  const contextMenuPopover = document.getElementById("contextMenuPopover");
  const scopeButtons = [
    ...contextMenuPopover.querySelectorAll("[data-context-scope]"),
  ];

  const controlsByMode = {
    chat: document.getElementById("chatControls"),
    summarize: document.getElementById("summarizeControls"),
    write: document.getElementById("writeControls"),
    rewrite: document.getElementById("rewriteControls"),
  };

  const toolsToggleBtn = document.getElementById("toolsToggleBtn");
  const greedyToggleBtn = document.getElementById("greedyToggleBtn");
  const sumTypeSelect = document.getElementById("sumTypeSelect");
  const sumLengthSelect = document.getElementById("sumLengthSelect");
  const writeToneSelect = document.getElementById("writeToneSelect");
  const writeLengthSelect = document.getElementById("writeLengthSelect");
  const rewriteToneSelect = document.getElementById("rewriteToneSelect");
  const rewriteLengthSelect = document.getElementById("rewriteLengthSelect");

  for (const select of [
    sumTypeSelect,
    sumLengthSelect,
    writeToneSelect,
    writeLengthSelect,
    rewriteToneSelect,
    rewriteLengthSelect,
  ]) {
    comboify(select);
  }

  const attachedChipsEl = document.getElementById("attachedChips");
  const composerInput = document.getElementById("composerInput");
  const runBtn = document.getElementById("runBtn");

  const allControls = [
    modeOptionsToggleBtn,
    ...modeTabBtns,
    contextTrigger,
    contextClearBtn,
    toolsToggleBtn,
    greedyToggleBtn,
    sumTypeSelect,
    sumLengthSelect,
    writeToneSelect,
    writeLengthSelect,
    rewriteToneSelect,
    rewriteLengthSelect,
  ];

  let mode = "chat";
  let scope = "tab";
  let modeOptionsOpen = false;
  let isBusy = false;
  let activeAbortController = null;
  let activePickerCancel = null;
  let activeStitchController = null;
  let clearSourceAction = null;
  const chatObjectUrls = [];
  const attachedTabs = new Map();

  // Extracted controllers: feed (messages), mention (@Tab popover), and
  // staged capture tray. Same behavior, one concern per module.
  const {
    appendMessage,
    postNotice,
    postZeroTokenCard,
    askConfirmationInFeed,
    scrollFeedToBottom,
  } = createFeedController({
    feedEl: chatFeed,
    lightbox,
    onStatus: (m) => setStatus(m),
  });
  const {
    closeMentionPopover,
    selectMentionItem,
    updateMentionPopover,
    handleMentionKeydown,
  } = createMentionController({
    composerInput,
    popoverEl: mentionPopover,
    headerEl: mentionHeader,
    listEl: mentionList,
    attachedTabs,
    onAttach: (item) => attachTab(item),
    onResize: () => autoResizeInput(),
  });
  const captureCtl = createCaptureTrayController({
    trayEl: captureTray,
    thumbImgEl: captureThumbImg,
    titleEl: captureTitle,
    objectUrls: chatObjectUrls,
    onChange: () =>
      guardedTransition(() => {
        captureCtl.renderCaptureTray();
        updateComposerUI();
      }),
  });
  const { stageCapture, releaseStagedCapture } = captureCtl;

  const activeTabState = {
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

  function hasActiveSelectionOverride() {
    return (
      activeTabState.hasSelection &&
      Boolean(activeTabState.selectionSig) &&
      activeTabState.selectionSig !== dismissedSelectionSig
    );
  }

  function setStatus(message = "") {
    statusStrip.textContent = message;
  }

  // ---------- Attached @Tab Chips & Auto-Resize ----------

  function autoResizeInput() {
    if (typeof CSS !== "undefined" && CSS.supports("field-sizing", "content")) {
      return;
    }
    composerInput.style.height = "auto";
    composerInput.style.height = `${Math.min(132, Math.max(32, composerInput.scrollHeight))}px`;
  }

  function renderAttachedChips() {
    attachedChipsEl.replaceChildren();
    for (const tab of attachedTabs.values()) {
      const chip = document.createElement("span");
      chip.className = "ui-badge is-mode";

      const label = document.createElement("span");
      label.textContent = `@${tab.title}`;

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.textContent = "×";
      removeBtn.setAttribute("aria-label", "Remove attached tab");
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

  // ---------- Active Tab, Selection & Unified Context State ----------

  function applySelectionSnapshot(tabId, selText = "", totalChars = null) {
    const clean = String(selText || "").trim();
    const charLen =
      typeof totalChars === "number" && totalChars > 0
        ? totalChars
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
    if (changed) updateComposerUI();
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
    if (typeof chrome === "undefined" || !chrome.tabs) {
      updateComposerUI();
      return;
    }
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

    if (groupId < 0 && scope === "group") {
      scope = MODE_CONFIG[mode].defaultScope;
    }

    applySelectionSnapshot(tab?.id ?? null, selText, selText.length);
    updateComposerUI();
  }

  function resolveContextState() {
    if (captureCtl.staged) {
      return {
        label: `Capture · ${captureCtl.staged.label}`,
        isOverride: true,
        onClear: () => releaseStagedCapture(),
      };
    }
    if (attachedTabs.size) {
      const count = attachedTabs.size;
      const single = count === 1 ? [...attachedTabs.values()][0] : null;
      return {
        label: single ? `@${truncate(single.title, 18)}` : `${count} @Tabs`,
        isOverride: true,
        onClear: () => {
          attachedTabs.clear();
          renderAttachedChips();
          updateComposerUI();
        },
      };
    }
    if (hasActiveSelectionOverride()) {
      return {
        label: `Selection (${activeTabState.selectionChars}c)`,
        isOverride: true,
        onClear: () => {
          dismissedSelectionSig = activeTabState.selectionSig;
          updateComposerUI();
        },
      };
    }

    const allowed = MODE_CONFIG[mode].scopes;
    const effective = allowed.includes(scope)
      ? scope
      : MODE_CONFIG[mode].defaultScope;

    if (effective === "group" && activeTabState.groupId > -1) {
      return {
        label: `Group (${truncate(activeTabState.groupTitle, 14)})`,
        isOverride: false,
        onClear: null,
      };
    }
    if (
      effective === "prompt" &&
      mode === "rewrite" &&
      composerInput.value.trim()
    ) {
      return { label: "Typed text", isOverride: false, onClear: null };
    }
    return {
      label: SCOPE_LABELS[effective] || "This Tab",
      isOverride: false,
      onClear: null,
    };
  }

  function syncChatTogglesUI() {
    const info = llm.getSessionInfo();
    toolsToggleBtn.setAttribute("aria-pressed", String(info.agentEnabled));
    greedyToggleBtn.setAttribute("aria-pressed", String(info.mtpEnabled));
  }

  function updateComposerUI() {
    const cfg = MODE_CONFIG[mode];
    if (!cfg.scopes.includes(scope)) scope = cfg.defaultScope;

    unifiedConsole.dataset.mode = mode;
    unifiedConsole.dataset.busy = String(isBusy);
    document.documentElement.dataset.generating = String(isBusy);
    modeOptionsDrawer.classList.toggle("open", modeOptionsOpen);
    modeOptionsDrawer.inert = !modeOptionsOpen;
    modeOptionsToggleBtn.setAttribute("aria-expanded", String(modeOptionsOpen));
    if (!modeOptionsOpen) {
      for (const pop of modeOptionsDrawer.querySelectorAll(":popover-open")) {
        pop.hidePopover();
      }
    }

    for (const btn of modeTabBtns) {
      const active = btn.dataset.mode === mode;
      btn.setAttribute("aria-selected", String(active));
      btn.toggleAttribute("focusgroupstart", active);
    }

    for (const [key, el] of Object.entries(controlsByMode)) {
      el.hidden = key !== mode;
    }
    if (mode === "chat") syncChatTogglesUI();

    const ctx = resolveContextState();
    contextTriggerLabel.textContent = ctx.label;
    contextTrigger.classList.toggle("is-mode", ctx.isOverride);
    contextClearBtn.hidden = !ctx.isOverride;
    clearSourceAction = ctx.onClear;

    for (const btn of scopeButtons) {
      const s = btn.dataset.contextScope;
      btn.hidden = !cfg.scopes.includes(s);
      btn.classList.toggle("is-mode", !ctx.isOverride && scope === s);
      if (s === "group") {
        const inGroup = activeTabState.groupId > -1;
        btn.disabled = !inGroup;
        btn.textContent = inGroup
          ? `Tab Group (${truncate(activeTabState.groupTitle, 14)})`
          : "Tab Group (none)";
      }
    }

    composerInput.placeholder = captureCtl.staged
      ? `Ask or ${mode} staged capture…`
      : cfg.placeholder;

    const label = activeAbortController ? "Stop" : cfg.cta;
    runBtn.classList.toggle("is-danger", Boolean(activeAbortController));
    runBtn.setAttribute("aria-label", label);
    runBtn.replaceChildren(createIcon(activeAbortController ? "stop" : "send"));
  }

  function setBusy(busy) {
    isBusy = busy;
    for (const ctl of allControls) {
      if (ctl) ctl.disabled = busy;
    }
    updateComposerUI();
  }

  function closeContextMenu() {
    if (contextMenuPopover.matches(":popover-open")) {
      contextMenuPopover.hidePopover();
    }
    contextTrigger.setAttribute("aria-expanded", "false");
  }

  // ---------- Shared Tab & Source Resolution ----------

  async function resolveTabsForScope(currentScope) {
    if (attachedTabs.size) {
      return [...attachedTabs.values()].map((c) => ({
        id: c.tabId,
        title: c.title,
        url: c.url,
        isInactive: c.isInactive,
      }));
    }
    if (currentScope === "group" && activeTabState.groupId > -1) {
      const tabs = await chrome.tabs.query({ groupId: activeTabState.groupId });
      return tabs.filter((t) => t.id && !isRestrictedUrl(t.url));
    }
    if (currentScope === "all") {
      const tabs = await chrome.tabs.query({});
      return tabs.filter((t) => t.id && !isRestrictedUrl(t.url));
    }
    const active = await getActiveTabInfo();
    return active?.id && !isRestrictedUrl(active.url) ? [active] : [];
  }

  async function readSingleTabText(tabId, query, maxChars) {
    const [read] = await readMultipleTabs([tabId], {
      maxCharsPerTab: maxChars,
    });
    if (read?.isInactive) {
      const [cached] = await getTabTopChunks({
        tabIds: [tabId],
        query,
        maxChunksPerTab: 4,
      });
      return (cached?.chunks || []).map((c) => c.text).join("\n\n");
    }
    return read?.text || "";
  }

  async function resolveSingleSourceText({
    maxChars = 11000,
    allowActiveTab = true,
    allowTypedFallback = true,
    typedText = "",
    onProgress = (m) => setStatus(m),
  }) {
    const attachedSnapshot = [...attachedTabs.values()];
    const sourceChips = [];

    if (attachedSnapshot.length) {
      const target = attachedSnapshot[0];
      sourceChips.push({
        tabId: target.tabId,
        title: target.title,
        isInactive: target.isInactive,
      });
      const text = await readSingleTabText(target.tabId, typedText, maxChars);
      return {
        text,
        sourceLabel: `@${target.title}`,
        steeringContext: typedText,
        sourceChips,
      };
    }

    if (hasActiveSelectionOverride()) {
      const sel = await getActiveSelectionText(maxChars);
      if (sel.text) {
        if (sel.tab?.id) {
          sourceChips.push({
            tabId: sel.tab.id,
            title: truncate(sel.tab.title || sel.tab.url, 42),
            isInactive: false,
          });
        }
        return {
          text: sel.text,
          sourceLabel: "Selection",
          steeringContext: typedText,
          sourceChips,
        };
      }
    }

    if (allowActiveTab) {
      const active = await getActiveTabInfo();
      if (active?.id && !isRestrictedUrl(active.url)) {
        sourceChips.push({
          tabId: active.id,
          title: truncate(active.title || active.url, 42),
          isInactive: isTabInactive(active),
        });
        let domText = await getPageText(maxChars);
        let sourceLabel = scope === "view" ? "View" : "This Tab";
        if (scope === "view" && domText.length < 200) {
          let tempAsset = null;
          try {
            tempAsset = await captureActiveTabAsset();
            const ctx = await extractCaptureContext(tempAsset, {
              maxChars: Math.min(8000, maxChars),
              onStatus: (m) => onProgress(m),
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
        return {
          text: domText,
          sourceLabel,
          steeringContext: [
            active.title ? `Webpage title: ${active.title}` : "",
            typedText,
          ]
            .filter(Boolean)
            .join(" | "),
          sourceChips,
        };
      }
    }

    if (allowTypedFallback && typedText) {
      return {
        text: typedText,
        sourceLabel: "Typed text",
        steeringContext: "",
        sourceChips: [],
      };
    }

    return { text: "", sourceLabel: "", steeringContext: "", sourceChips: [] };
  }

  // ---------- 1. Gemma 4 Chat ----------

  async function runGemmaChat(promptText, captureAsset = null) {
    const cleanPrompt = String(promptText || "").trim();
    if (!cleanPrompt || isBusy) return;

    let previewUrl = null;
    if (captureAsset?.objectUrl) {
      previewUrl = captureAsset.objectUrl;
      if (!chatObjectUrls.includes(previewUrl)) chatObjectUrls.push(previewUrl);
    }

    const attachedSnapshot = [...attachedTabs.values()];
    const sendTab = getActiveTabInfo().catch(() => null);
    const chipPrefix = attachedSnapshot.length
      ? `${attachedSnapshot.map((t) => `[@${t.title}]`).join(" ")}\n`
      : "";

    appendMessage({
      role: "user",
      text: `${chipPrefix}${cleanPrompt}`,
      imageUrl: previewUrl,
    });

    const aiMsg = appendMessage({
      role: "ai",
      engine: "gemma",
      badge: "Gemma",
      text: "Thinking locally…",
    });

    activeAbortController = new AbortController();
    const { signal } = activeAbortController;
    setBusy(true);

    let bitmap = null;
    const sourceTabMap = new Map(
      attachedSnapshot.map((c) => [
        c.tabId,
        { tabId: c.tabId, title: c.title, isInactive: c.isInactive },
      ]),
    );

    try {
      const info = llm.getSessionInfo();
      const active = await sendTab;
      let payload;

      if (captureAsset?.blob) {
        bitmap = await createImageBitmap(captureAsset.blob);
        const ctx = await extractCaptureContext(captureAsset, {
          maxChars: 5500,
          onStatus: (m) => aiMsg.setStatusLine(m),
        });
        const textPart = ctx.text
          ? `User request: ${cleanPrompt}\n\n${ctx.label} (use for exact wording of small text):\n"""\n${ctx.text}\n"""`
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
          aiMsg.setStatusLine(
            `Pulling top chunks from ${attachedSnapshot.length} tab(s)…`,
          );
          const chunkResults = await getTabTopChunks({
            tabIds: attachedSnapshot.map((t) => t.tabId),
            query: cleanPrompt,
            maxChunksPerTab: 2,
          });
          for (const entry of chunkResults) {
            if (!entry.chunks?.length) continue;
            const note = entry.isInactive
              ? ` [INACTIVE/discarded, source: ${entry.indexSource}${entry.cachedAt ? `, cached ${entry.cachedAt}` : ""}]`
              : "";
            contextBlocks.push(
              `Attached tab #${entry.tabId} "${entry.title}"${note}:\n${entry.chunks.map((c) => c.text).join("\n---\n")}`,
            );
          }
          aiMsg.setStatusLine("");
        } else if (hasActiveSelectionOverride()) {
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
          const src = await resolveSingleSourceText({
            maxChars: 5000,
            allowActiveTab: true,
            allowTypedFallback: false,
            onProgress: (m) => aiMsg.setStatusLine(m),
          });
          if (src.text) {
            contextBlocks.push(`Active view:\n"""\n${src.text}\n"""`);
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
            "Active scope: All open browser tabs. Use search_memory / read_tabs as needed.",
          );
        } else {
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

        payload = contextBlocks.length
          ? `${contextBlocks.join("\n\n")}\n\nUser request: ${cleanPrompt}`
          : cleanPrompt;
      }

      const turnResult = await llm.runTurn({
        payload,
        userSummaryText: cleanPrompt,
        webMcpContext: {
          activeTab: active,
          selectedTabs: new Map(
            attachedSnapshot.map((tab) => [tab.tabId, tab.url]),
          ),
          discovered: new Map(),
        },
        needsImage: Boolean(bitmap),
        signal,
        onStatus: (m) => aiMsg.setStatusLine(m),
        onQuotaChange: (q) => onQuotaChange?.(q, llm.getSessionInfo()),
        onCompacted: (ev) =>
          postNotice(
            `Auto-compacted earlier context (${formatTokenCount(ev.beforeUsage)} → ${formatTokenCount(ev.afterUsage)} tokens) with the local Summarizer.`,
            { badge: "Context Compacted" },
          ),
        onChunk: (fullText) => aiMsg.setMarkdown(fullText),
        onToolStart: (toolName, args) => ({
          toolName,
          step: aiMsg.addToolStep(toolName, args),
        }),
        onToolFinish: (token, res) => {
          token?.step?.finish({
            ok: res.ok,
            found: res.data?.found ?? res.ok,
            summary: res.summary,
            data: res.data,
            error: res.error,
          });
          if (!token?.toolName) return;
          collectSourceTabsFromToolData(token.toolName, res.data, sourceTabMap);
          if (["search_memory", "organize_tabs"].includes(token.toolName)) {
            onIndexMutated?.();
          }
          if (["invoke_webmcp", "list_tabs"].includes(token.toolName)) {
            onWebMcpMutated?.();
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
      if (q.inputUsage !== null) {
        aiMsg.setMeta(
          `Context ${formatTokenCount(q.inputUsage)} / ${formatTokenCount(q.inputQuota || LLM_CONTEXT_QUOTA_DEFAULT)} (${q.percent}%)`,
        );
      }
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
        aiMsg.setError(`Error: ${err?.message || String(err)}`);
      }
    } finally {
      bitmap?.close();
      activeAbortController = null;
      setBusy(false);
      setStatus("");
      aiMsg.setStatusLine("");
      onQuotaChange?.(llm.getQuota(), llm.getSessionInfo());
    }
  }

  // ---------- 2. Unified Zero-Token Task Runner (Summarize | Write | Rewrite) ----------

  function createTranslatorRetry(onReady) {
    return async (noticeMsg = null) => {
      const show = (m) =>
        noticeMsg ? noticeMsg.setStatusLine(m) : setStatus(m);
      show("Downloading local EN↔SV translator…");
      const warm = await warmSwedishTranslators({
        onStatus: (m) => show(m),
      });
      show("");
      if (warm.ready) await onReady();
    };
  }

  async function runZeroTokenLifecycle(aiMsg, retryAction, fn) {
    activeAbortController = new AbortController();
    const { signal } = activeAbortController;
    setBusy(true);
    try {
      const res = await fn(signal);
      if (res?.kind === "notice") {
        aiMsg.el.remove();
        postNotice(res.text, {
          badge: res.needsUserGesture ? "Language Pack" : "Notice",
          retryAction: res.needsUserGesture ? retryAction : null,
        });
      }
    } catch (err) {
      if (isUserGestureError(err)) {
        aiMsg.el.remove();
        postNotice(err.message, { badge: "Language Pack", retryAction });
      } else if (signal.aborted) {
        if (!aiMsg.body.textContent.trim()) aiMsg.setText("Stopped.");
      } else {
        aiMsg.setError(`Error: ${err?.message || String(err)}`);
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
      setStatus("");
      aiMsg.setStatusLine("");
    }
  }

  function selectedLabel(selectEl) {
    return selectEl.options[selectEl.selectedIndex]?.text || selectEl.value;
  }

  // Footer conditions read Title Case ("Longer & More Formal"): words
  // that are already cased ("TL;DR", "Key Points") pass through.
  function toTitle(s) {
    return String(s)
      .split(" ")
      .map((w) => (/^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w))
      .join(" ");
  }

  // Headline carries the task ("Rewrite"); the footer fuses Length &
  // Tone/Format ("Longer & More Formal").
  function conditionsLabel(lenLabel, styleLabel) {
    return `${toTitle(lenLabel)} & ${toTitle(styleLabel)}`;
  }

  async function runWritingTask(taskMode = mode) {
    if (isBusy) return;

    const cfg = MODE_CONFIG[taskMode];
    const typedText = composerInput.value.trim();
    const attachedSnapshot = [...attachedTabs.values()];
    const captureSnapshot = captureCtl.staged;
    const retrySelf = createTranslatorRetry(() => runWritingTask(taskMode));

    if (taskMode === "write") {
      if (!typedText) {
        setStatus("Enter a short writing prompt first.");
        setTimeout(() => setStatus(""), 2000);
        return;
      }
      const tone = writeToneSelect.value;
      const length = writeLengthSelect.value;
      appendMessage({
        role: "user",
        text: `Write (${selectedLabel(writeToneSelect)} · ${selectedLabel(writeLengthSelect)}): ${typedText}`,
      });
      const aiMsg = appendMessage({
        role: "ai",
        engine: "zero-token",
        badge: "Write",
        badgeClass: cfg.badgeClass,
        text: "Drafting locally…",
        meta: conditionsLabel(
          selectedLabel(writeLengthSelect),
          selectedLabel(writeToneSelect),
        ),
      });

      await runZeroTokenLifecycle(aiMsg, retrySelf, async (signal) => {
        const contextParts = [];
        const sourceTabs = [];

        if (captureSnapshot?.blob) {
          aiMsg.setStatusLine("Running local OCR on staged capture…");
          const ocr = await extractTextFromBlob(captureSnapshot.blob, {
            maxChars: 3000,
          });
          if (ocr.text.trim()) contextParts.push(`Reference OCR:\n${ocr.text}`);
        } else if (attachedSnapshot.length) {
          const chunkResults = await getTabTopChunks({
            tabIds: attachedSnapshot.map((t) => t.tabId),
            query: typedText,
            maxChunksPerTab: 2,
          });
          for (const entry of chunkResults) {
            if (!entry.chunks?.length) continue;
            sourceTabs.push({
              tabId: entry.tabId,
              title: entry.title,
              isInactive: entry.isInactive,
            });
            contextParts.push(
              `Reference "${entry.title}":\n${entry.chunks.map((c) => c.text).join("\n")}`,
            );
          }
        } else if (hasActiveSelectionOverride() || scope === "tab") {
          const src = await resolveSingleSourceText({
            maxChars: 2500,
            allowActiveTab: scope === "tab",
            allowTypedFallback: false,
            typedText,
            onProgress: (m) => aiMsg.setStatusLine(m),
          });
          if (src.text) {
            contextParts.push(`Reference:\n${src.text}`);
            sourceTabs.push(...src.sourceChips);
          }
        }

        const res = await runDedicatedTask({
          task: "write",
          text: typedText,
          context: contextParts.join("\n\n").slice(0, 3500),
          tone,
          length,
          signal,
          onStatus: (m) => aiMsg.setStatusLine(m),
          onChunk: (partial) => aiMsg.setMarkdown(partial),
        });
        if (res.kind === "notice") return res;
        if (signal.aborted && !res.text) {
          aiMsg.setText("Stopped.");
        } else {
          aiMsg.setBridged(Boolean(res.bridgedFromSv));
          aiMsg.setMarkdown(res.text || "Empty draft returned.");
          if (sourceTabs.length) aiMsg.setSources(sourceTabs);
        }
      });
      return;
    }

    const isSum = taskMode === "summarize";
    const taskOpts = isSum
      ? {
          task: "summarize",
          summaryType: sumTypeSelect.value,
          length: sumLengthSelect.value,
          name: "Summarize",
          label: selectedLabel(sumTypeSelect),
          styleLabel: selectedLabel(sumTypeSelect),
          lenLabel: selectedLabel(sumLengthSelect),
        }
      : {
          task: "rewrite",
          tone: rewriteToneSelect.value,
          length: rewriteLengthSelect.value,
          name: "Rewrite",
          label: `Rewrite (${selectedLabel(rewriteToneSelect)})`,
          styleLabel: selectedLabel(rewriteToneSelect),
          lenLabel: selectedLabel(rewriteLengthSelect),
        };

    // Priority 1: Staged Capture OCR
    if (captureSnapshot?.blob) {
      if (!chatObjectUrls.includes(captureSnapshot.objectUrl)) {
        chatObjectUrls.push(captureSnapshot.objectUrl);
      }
      appendMessage({
        role: "user",
        text: `${taskOpts.label} · Capture (OCR)${typedText ? ` — "${typedText}"` : ""}`,
        imageUrl: captureSnapshot.objectUrl,
      });
      const aiMsg = appendMessage({
        role: "ai",
        engine: "zero-token",
        badge: taskOpts.name,
        badgeClass: cfg.badgeClass,
        text: "Running local OCR…",
        meta: conditionsLabel(taskOpts.lenLabel, taskOpts.styleLabel),
      });

      await runZeroTokenLifecycle(aiMsg, retrySelf, async (signal) => {
        const res = await ocrToWriting(captureSnapshot.blob, {
          ...taskOpts,
          context: typedText,
          signal,
          onStatus: (m) => aiMsg.setStatusLine(m),
          onChunk: (partial) => aiMsg.setMarkdown(partial),
        });
        if (res.kind === "notice") return res;
        aiMsg.setBridged(Boolean(res.bridgedFromSv));
        aiMsg.setMarkdown(res.text || "Empty result.");
      });
      return;
    }

    // Priority 2: Multi-tab Map-Reduce (Summarize only)
    const multiTab =
      isSum &&
      (attachedSnapshot.length > 1 ||
        (!attachedSnapshot.length &&
          !hasActiveSelectionOverride() &&
          (scope === "group" || scope === "all")));

    if (multiTab) {
      const targetTabs = (await resolveTabsForScope(scope)).slice(0, 10);
      if (!targetTabs.length) {
        postNotice("No readable open tabs found for the selected scope.");
        return;
      }

      const scopeLabel =
        attachedSnapshot.length > 1
          ? `${attachedSnapshot.length} @Tabs`
          : SCOPE_LABELS[scope];

      appendMessage({
        role: "user",
        text: `${taskOpts.label} · ${scopeLabel} (${taskOpts.lenLabel})${typedText ? ` — "${typedText}"` : ""}`,
      });
      const aiMsg = appendMessage({
        role: "ai",
        engine: "zero-token",
        badge: "Summarize",
        badgeClass: cfg.badgeClass,
        text: `Summarizing ${targetTabs.length} tabs locally…`,
        meta: `${conditionsLabel(taskOpts.lenLabel, taskOpts.styleLabel)} · Map-Reduce (${targetTabs.length} tabs)`,
      });

      await runZeroTokenLifecycle(aiMsg, retrySelf, async (signal) => {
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
          aiMsg.setStatusLine(
            `Summarizing tab ${i + 1}/${readTabs.length}: ${truncate(tab.title, 30)}…`,
          );

          let tabText = tab.text;
          let inactiveLabel = "";
          if (tab.isInactive) {
            tabText = await readSingleTabText(tab.tabId, typedText, 8000);
            inactiveLabel = " *(inactive · cached)*";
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
            summaryType: taskOpts.summaryType,
            length: readTabs.length > 3 ? "short" : taskOpts.length,
            signal,
            onStatus: (m) => aiMsg.setStatusLine(m),
          });
          if (res.kind === "notice" && res.needsUserGesture) return res;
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
            signal.aborted
              ? "Stopped."
              : "No readable text found across the selected tabs.",
          );
        } else {
          aiMsg.setBridged(anyBridged);
          aiMsg.setSources(sourceChips);
          aiMsg.setMeta(
            `${conditionsLabel(taskOpts.lenLabel, taskOpts.styleLabel)} · Map-Reduce (${sections.length} tabs)`,
          );
        }
      });
      return;
    }

    // Priority 3: Single source (@Tab -> Selection -> Active Tab/View -> Typed Text)
    const src = await resolveSingleSourceText({
      maxChars: isSum ? 11000 : 4500,
      allowActiveTab: isSum || scope === "tab",
      allowTypedFallback: isSum || scope === "prompt",
      typedText,
      onProgress: (m) => aiMsg.setStatusLine(m),
    });

    if (!src.text.trim()) {
      postNotice(
        `Highlight text, attach a @Tab, stage a capture, or type text to ${taskMode}.`,
      );
      return;
    }

    const noteSuffix =
      src.sourceLabel !== "Typed text" && typedText ? ` — "${typedText}"` : "";
    appendMessage({
      role: "user",
      text: `${taskOpts.label} · ${src.sourceLabel} (${taskOpts.lenLabel})${noteSuffix}`,
    });
    const aiMsg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge: taskOpts.name,
      badgeClass: cfg.badgeClass,
      text: "Running locally…",
      meta: conditionsLabel(taskOpts.lenLabel, taskOpts.styleLabel),
    });

    await runZeroTokenLifecycle(aiMsg, retrySelf, async (signal) => {
      const res = await runDedicatedTask({
        ...taskOpts,
        text: src.text,
        context: src.steeringContext,
        signal,
        onStatus: (m) => aiMsg.setStatusLine(m),
        onChunk: (partial) => aiMsg.setMarkdown(partial),
      });
      if (res.kind === "notice") return res;
      if (signal.aborted && !res.text) {
        aiMsg.setText("Stopped.");
      } else {
        aiMsg.setBridged(Boolean(res.bridgedFromSv));
        aiMsg.setMarkdown(res.text || "Empty result returned.");
      }
      if (src.sourceChips.length) aiMsg.setSources(src.sourceChips);
      aiMsg.setMeta(
        `${conditionsLabel(taskOpts.lenLabel, taskOpts.styleLabel)}${res.trimmed ? " · trimmed" : ""}`,
      );
    });
  }

  // ---------- Submit Dispatcher ----------

  async function submitComposer() {
    if (activeAbortController) {
      activeAbortController.abort();
      return;
    }
    if (isBusy) return;

    closeMentionPopover();
    closeContextMenu();

    if (mode !== "chat") {
      await runWritingTask(mode);
      return;
    }

    const text = composerInput.value.trim();
    if (!text) return;
    composerInput.value = "";
    autoResizeInput();

    if (captureCtl.staged) {
      const asset = captureCtl.staged;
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

  function setModeOptions(open) {
    if (open) onOpenModeOptions?.();
    if (!open && modeOptionsDrawer.contains(document.activeElement)) {
      modeOptionsToggleBtn.focus({ preventScroll: true });
    }
    modeOptionsOpen = open;
    updateComposerUI();
  }

  modeOptionsToggleBtn.onclick = () => setModeOptions(!modeOptionsOpen);
  for (const el of [modeOptionsDrawer, modeOptionsToggleBtn]) {
    el.addEventListener("keydown", (event) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        modeOptionsOpen &&
        !modeOptionsDrawer.querySelector(":popover-open")
      ) {
        event.preventDefault();
        setModeOptions(false);
      }
    });
  }

  function switchMode(nextMode, { toggleIfActive = false } = {}) {
    if (isBusy || !MODE_CONFIG[nextMode]) return;
    if (nextMode === mode) {
      if (toggleIfActive) {
        setModeOptions(!modeOptionsOpen);
      }
      return;
    }
    mode = nextMode;
    modeOptionsOpen = false;
    for (const pop of document.querySelectorAll(":popover-open")) {
      pop.hidePopover();
    }
    guardedTransition(() => updateComposerUI());
  }

  for (const btn of modeTabBtns) {
    btn.onclick = () => {
      switchMode(btn.dataset.mode, { toggleIfActive: true });
      composerInput.focus();
    };
  }

  document.querySelector(".mode-tabs")?.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const idx = modeTabBtns.indexOf(document.activeElement);
    if (idx === -1) return;
    e.preventDefault();
    const nextIdx =
      (idx + (e.key === "ArrowRight" ? 1 : -1) + modeTabBtns.length) %
      modeTabBtns.length;
    const nextBtn = modeTabBtns[nextIdx];
    nextBtn.focus();
    switchMode(nextBtn.dataset.mode);
  });

  for (const card of document.querySelectorAll("[data-quick-action]")) {
    card.addEventListener("click", () => {
      if (isBusy) return;
      if (card.closest("#controlsDrawer")) {
        onCloseWorkspace?.();
        composerInput.focus();
      }
      const action = card.dataset.quickAction;
      if (action === "summarize-tab") {
        mode = "summarize";
        scope = "tab";
        updateComposerUI();
        runWritingTask("summarize");
      } else if (action === "ask-view") {
        mode = "chat";
        scope = "view";
        updateComposerUI();
        composerInput.value = "Describe what you see in this view.";
        submitComposer();
      } else if (action === "scan-tabs") {
        onRequestSyncTabs?.();
      }
    });
  }

  toolsToggleBtn.onclick = () => {
    if (isBusy) return;
    llm.setAgentEnabled(!llm.getSessionInfo().agentEnabled);
    syncChatTogglesUI();
    onQuotaChange?.(llm.getQuota(), llm.getSessionInfo());
  };

  greedyToggleBtn.onclick = () => {
    if (isBusy) return;
    llm.setMtpEnabled(!llm.getSessionInfo().mtpEnabled);
    syncChatTogglesUI();
    onQuotaChange?.(llm.getQuota(), llm.getSessionInfo());
  };

  contextClearBtn.onclick = () => {
    if (!isBusy && typeof clearSourceAction === "function") clearSourceAction();
  };

  contextMenuPopover.addEventListener("toggle", (e) => {
    contextTrigger.setAttribute("aria-expanded", String(e.newState === "open"));
  });

  contextMenuPopover.addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn || isBusy) return;

    const nextScope = btn.dataset.contextScope;
    if (nextScope) {
      scope = nextScope;
      closeContextMenu();
      updateComposerUI();
      return;
    }

    const action = btn.dataset.contextAction;
    closeContextMenu();
    if (action === "attach-tab") {
      const val = composerInput.value;
      const prefix = val && !/\s$/.test(val) ? " @" : "@";
      composerInput.value = `${val}${prefix}`;
      composerInput.focus();
      autoResizeInput();
      updateMentionPopover();
      return;
    }
    if (action === "capture-tab" || action === "capture-window") {
      setBusy(true);
      try {
        const asset =
          action === "capture-tab"
            ? await captureActiveTabAsset()
            : await captureDisplayWindowAsset();
        stageCapture(asset);
      } catch (err) {
        if (err?.name !== "NotAllowedError") {
          postNotice(`Capture failed: ${err.message}`);
        }
      } finally {
        setBusy(false);
      }
      return;
    }
    if (action === "capture-pane") {
      setBusy(true);
      captureAbortBtn.disabled = false;
      captureAbortBtn.textContent = "Stop";
      captureAbortBtn.hidden = false;
      try {
        const asset = await captureFullPageAsset({
          onStatus: (m) => setStatus(m),
          onCancelHandle: (fn) => {
            activePickerCancel = fn;
          },
          onController: (ctrl) => {
            activeStitchController = ctrl;
          },
        });
        if (asset) stageCapture(asset);
      } catch (err) {
        postNotice(`Select Pane capture failed: ${err.message}`);
      } finally {
        activePickerCancel = null;
        activeStitchController = null;
        captureAbortBtn.hidden = true;
        setBusy(false);
        setStatus("");
      }
    }
  });

  captureAbortBtn.onclick = () => {
    if (activePickerCancel) {
      activePickerCancel();
    } else if (activeStitchController) {
      captureAbortBtn.disabled = true;
      captureAbortBtn.textContent = "Stopping…";
      activeStitchController.requestStop();
    }
  };

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && activePickerCancel) {
      e.preventDefault();
      activePickerCancel();
    }
  });

  composerInput.addEventListener("input", () => {
    autoResizeInput();
    updateMentionPopover();
    if (mode === "rewrite") updateComposerUI();
  });

  composerInput.addEventListener("keydown", (e) => {
    if (handleMentionKeydown(e)) return;

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (e.isComposing || e.keyCode === 229) return;
      submitComposer();
    }
  });

  // Typing tier for the console glow: full light-up only while the composer
  // itself holds focus (focus/blur fire regardless of :focus matching, so
  // this stays testable everywhere).
  const consolePill = document.getElementById("consolePill");
  composerInput.addEventListener("focus", () =>
    consolePill?.classList.add("typing"),
  );
  composerInput.addEventListener("blur", () =>
    consolePill?.classList.remove("typing"),
  );

  document.addEventListener("paste", async (e) => {
    if (isBusy) return;
    const imageItem = Array.from(e.clipboardData?.items || []).find((item) =>
      item.type.startsWith("image/"),
    );
    const file = imageItem?.getAsFile();
    if (!file) return;

    e.preventDefault();
    try {
      stageCapture(await assetFromPastedImage(file));
      composerInput.focus();
    } catch (err) {
      postNotice(`Clipboard image paste failed: ${err.message}`);
    }
  });

  runBtn.onclick = () => submitComposer();

  captureThumbBtn.onclick = () => {
    if (captureCtl.staged?.objectUrl) {
      const resInfo = classifyCaptureResolution(captureCtl.staged);
      lightbox.open({
        url: captureCtl.staged.objectUrl,
        title: `${captureCtl.staged.label || "Capture"} · ${captureCtl.staged.width}×${captureCtl.staged.height}px`,
        badge: resInfo.label,
      });
    }
  };

  captureDismissBtn.onclick = () => releaseStagedCapture();

  captureSaveBtn.onclick = () => {
    if (!captureCtl.staged) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const link = document.createElement("a");
    link.href = captureCtl.staged.objectUrl;
    link.download = `varde-${captureCtl.staged.source}-${stamp}.png`;
    link.click();
  };

  async function runCaptureCopy(btn, idleLabel, fn) {
    if (!captureCtl.staged?.blob || btn.disabled) return;
    btn.disabled = true;
    try {
      btn.textContent = await fn();
    } catch {
      btn.textContent = "Failed";
    } finally {
      setTimeout(() => {
        btn.textContent = idleLabel;
        btn.disabled = false;
      }, 1500);
    }
  }

  captureCopyImgBtn.onclick = () =>
    runCaptureCopy(captureCopyImgBtn, "Copy Img", async () => {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": captureCtl.staged.blob }),
      ]);
      return "Copied ✓";
    });

  captureCopyOcrBtn.onclick = () =>
    runCaptureCopy(captureCopyOcrBtn, "Copy OCR", async () => {
      captureCopyOcrBtn.textContent = "Reading…";
      const { text } = await extractTextFromBlob(captureCtl.staged.blob, {
        maxChars: 20000,
      });
      if (!text) return "No text";
      await navigator.clipboard.writeText(text);
      return `Copied (${text.length}c)`;
    });

  function clearAll() {
    activeAbortController?.abort();
    activePickerCancel?.();
    activeStitchController?.requestStop();
    releaseStagedCapture();
    attachedTabs.clear();
    renderAttachedChips();
    dismissedSelectionSig = "";
    closeMentionPopover();
    closeContextMenu();

    while (chatObjectUrls.length) {
      URL.revokeObjectURL(chatObjectUrls.pop());
    }

    guardedTransition(() => {
      chatFeed.replaceChildren(emptyState);
      setStatus("");
      updateComposerUI();
    });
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
    closeModeOptions: () => {
      if (modeOptionsOpen) setModeOptions(false);
    },
    setStatus,
    postNotice,
    postZeroTokenCard,
    askConfirmationInFeed,
    refreshActiveTabContext,
    applyLiveSelection,
    clearAll,
    dispose,
  };
}
