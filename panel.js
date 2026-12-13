// Side-panel bootstrap: wires Gemma 4 controller, 4-tab Composer, Unified
// Controls Drawer, passive open-tabs-only index/prune sync, and live
// selectionchange + tab/group/window push listeners.

import { detectLanguage } from "./src/bridge.js";
import { createChatController } from "./src/chat.js";
import { isRestrictedUrl } from "./src/core.js";
import { createControlsDrawer } from "./src/drawers.js";
import { createLlmController } from "./src/llm.js";
import { snapshotTabById, syncCacheWithOpenTabs } from "./src/semantic.js";
import {
  findExactDuplicateTabs,
  getActiveTabInfo,
  getPageText,
  getTabById,
  isTabInactive,
} from "./src/tabs.js";
import {
  AGENT_SYSTEM_PROMPT,
  BASIC_SYSTEM_PROMPT,
  executeTool,
  TOOL_DECLARATIONS,
} from "./src/tools.js";

const llm = createLlmController({
  agentSystemPrompt: AGENT_SYSTEM_PROMPT,
  basicSystemPrompt: BASIC_SYSTEM_PROMPT,
  tools: TOOL_DECLARATIONS,
  executeTool,
  agentEnabled: true,
  mtpEnabled: true,
});

let drawer = null;

const chat = createChatController({
  llm,
  onQuotaChange: (quota, sessionInfo) =>
    drawer?.updateContextMeter(quota, sessionInfo),
  onIndexMutated: () => drawer?.refreshIndexStats(),
  onWebMcpMutated: () => drawer?.refreshWebMcp({ scanAll: true }),
  onRequestSyncTabs: () => drawer?.triggerSyncTabs(),
  onRequestFindDuplicates: () => drawer?.triggerFindDuplicates(),
  onOpenWebMcp: () => drawer?.openWebMcpSection(),
});

drawer = createControlsDrawer({ llm, chat });

const hasExtensionApis =
  typeof chrome !== "undefined" && Boolean(chrome.tabs && chrome.runtime);

async function probeReflexSignals() {
  if (!hasExtensionApis || chat.isBusy()) return;
  try {
    const [dupes, active] = await Promise.all([
      findExactDuplicateTabs({ currentWindowOnly: true }),
      getActiveTabInfo(),
    ]);
    let isSwedishTab = false;
    if (
      active?.id &&
      !isRestrictedUrl(active.url) &&
      !isTabInactive(active) &&
      typeof LanguageDetector !== "undefined"
    ) {
      try {
        const avail = await LanguageDetector.availability({
          expectedInputLanguages: ["en", "sv"],
        });
        if (avail === "available") {
          const sample = await getPageText(350);
          if (sample.length >= 24) {
            const lang = await detectLanguage(sample);
            isSwedishTab = Boolean(lang.isSwedish);
          }
        }
      } catch {
        // Ignore passive language probe failures
      }
    }
    chat.setReflexSignals({
      duplicateCount: dupes.length,
      isSwedishTab,
    });
  } catch {
    // Ignore passive reflex probe failures
  }
}

// ---------- Live Selection Watcher (Programmatic Content Script) ----------

async function attachSelectionWatcher(tabId) {
  const tab =
    tabId != null ? await getTabById(tabId) : await getActiveTabInfo();
  if (!tab?.id || isRestrictedUrl(tab.url) || isTabInactive(tab)) return;

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        if (window.__gemmaSelectionWatcherInstalled) return;
        window.__gemmaSelectionWatcherInstalled = true;

        let debounceTimer = null;
        let lastSentSig = "";

        const readCurrentSelection = () => {
          const sel = window.getSelection()?.toString().trim();
          if (sel) return sel;

          const el = document.activeElement;
          if (
            el &&
            (el.tagName === "TEXTAREA" ||
              (el.tagName === "INPUT" &&
                /^(text|search|url|email|tel)$/i.test(el.type || "text"))) &&
            typeof el.selectionStart === "number" &&
            typeof el.selectionEnd === "number" &&
            el.selectionEnd > el.selectionStart
          ) {
            return el.value.slice(el.selectionStart, el.selectionEnd).trim();
          }
          return "";
        };

        const teardown = () => {
          clearTimeout(debounceTimer);
          document.removeEventListener("selectionchange", schedulePush);
          document.removeEventListener("mouseup", schedulePush, true);
          document.removeEventListener("keyup", schedulePush, true);
          delete window.__gemmaSelectionWatcherInstalled;
        };

        const pushSelection = () => {
          const full = readCurrentSelection();
          const preview = full.slice(0, 400);
          const sig = `${full.length}:${preview.slice(0, 60)}`;
          if (sig === lastSentSig) return;
          lastSentSig = sig;

          try {
            chrome.runtime
              .sendMessage({
                type: "GEMMA_SELECTION_CHANGED",
                text: preview,
                length: full.length,
              })
              .catch(() => {
                // Side panel may be closed; harmless
              });
          } catch {
            // Extension context invalidated after reload — detach listeners
            teardown();
          }
        };

        const schedulePush = () => {
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(pushSelection, 120);
        };

        document.addEventListener("selectionchange", schedulePush);
        document.addEventListener("mouseup", schedulePush, true);
        document.addEventListener("keyup", schedulePush, true);
      },
    });
  } catch {
    // Restricted frame or transient navigation
  }
}

if (hasExtensionApis) {
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.type !== "GEMMA_SELECTION_CHANGED") return;
    if (!sender.tab?.active) return;
    chat.applyLiveSelection(sender.tab, msg.text || "", Number(msg.length) || 0);
  });
}

// ---------- Passive Open-Tabs-Only Indexing, Pruning & Live Chrome Events ----------

let passiveIndexTimer = null;
let pruneTimer = null;

function schedulePassiveSnapshot(tabId) {
  if (typeof SemanticEmbedder === "undefined") return;
  clearTimeout(passiveIndexTimer);
  passiveIndexTimer = setTimeout(async () => {
    if (chat.isBusy()) return;
    const res = await snapshotTabById(tabId, { force: false });
    if (res && !res.fromCache) {
      drawer.refreshIndexStats();
    }
  }, 2200);
}

function scheduleOpenTabsPrune() {
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(async () => {
    await syncCacheWithOpenTabs();
    drawer.refreshIndexStats();
  }, 500);
}

function refreshActivePanelState(tabId = null) {
  if (!hasExtensionApis || chat.isBusy()) return;
  drawer.refreshWebMcp({ tabId, scanAll: false });
  chat.refreshActiveTabContext();
  probeReflexSignals();
}

if (hasExtensionApis) {
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    attachSelectionWatcher(tabId);
    schedulePassiveSnapshot(tabId);
    refreshActivePanelState(tabId);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url) {
      scheduleOpenTabsPrune();
    }
    if (changeInfo.status === "complete" && tab?.active) {
      attachSelectionWatcher(tabId);
      schedulePassiveSnapshot(tabId);
      refreshActivePanelState(tabId);
    }
    if ("groupId" in changeInfo && tab?.active) {
      chat.refreshActiveTabContext();
    }
  });

  chrome.tabs.onRemoved.addListener(() => {
    scheduleOpenTabsPrune();
    if (!chat.isBusy()) {
      drawer.refreshWebMcp({ scanAll: true });
      chat.refreshActiveTabContext();
      probeReflexSignals();
    }
  });

  chrome.tabGroups.onCreated.addListener(() => {
    if (!chat.isBusy()) chat.refreshActiveTabContext();
  });

  chrome.tabGroups.onUpdated.addListener(() => {
    if (!chat.isBusy()) chat.refreshActiveTabContext();
  });

  chrome.tabGroups.onRemoved.addListener(() => {
    if (!chat.isBusy()) chat.refreshActiveTabContext();
  });

  chrome.windows.onFocusChanged.addListener(async (windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    try {
      const tab = await getActiveTabInfo();
      if (tab?.id) attachSelectionWatcher(tab.id);
      refreshActivePanelState(tab?.id ?? null);
    } catch {
      // Ignore focus race
    }
  });

  // Startup sync: prune stale closed tabs & attach live selection watcher on active tab
  (async () => {
    try {
      await syncCacheWithOpenTabs();
      await drawer.refreshIndexStats();
      await probeReflexSignals();
    } catch {
      // Ignore startup sync errors
    }
  })();
  attachSelectionWatcher(null);
}

window.addEventListener("pagehide", () => {
  chat.dispose?.();
});
