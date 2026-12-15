// Side-panel bootstrap: wires Gemma 4 controller, unified Composer,
// Workspace sheet, passive open-tabs-only sync, and live Chrome event listeners.

import { createChatController } from "./src/chat.js";
import { isRestrictedUrl } from "./src/core.js";
import { createControlsDrawer } from "./src/drawers.js";
import { createLlmController } from "./src/llm.js";
import { snapshotTabById, syncCacheWithOpenTabs } from "./src/semantic.js";
import { getActiveTabInfo, getTabById, isTabInactive } from "./src/tabs.js";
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
  onWebMcpMutated: () => drawer?.refreshWebMcp().catch(() => {}),
  onRequestSyncTabs: () => drawer?.triggerSyncTabs(),
  onOpenModeOptions: () => drawer?.closeSheet(),
  onCloseWorkspace: () => drawer?.closeSheet(),
});

drawer = createControlsDrawer({ llm, chat });

const hasExtensionApis =
  typeof chrome !== "undefined" && Boolean(chrome.tabs && chrome.runtime);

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
          for (const ev of ["selectionchange", "mouseup", "keyup"]) {
            document.removeEventListener(
              ev,
              schedulePush,
              ev !== "selectionchange",
            );
          }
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
              .catch(() => {});
          } catch {
            teardown();
          }
        };

        const schedulePush = () => {
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(pushSelection, 120);
        };

        for (const ev of ["selectionchange", "mouseup", "keyup"]) {
          document.addEventListener(ev, schedulePush, ev !== "selectionchange");
        }
      },
    });
  } catch {
    // Restricted frame or transient navigation
  }
}

let passiveIndexTimer = null;
let pruneTimer = null;

function schedulePassiveSnapshot(tabId) {
  if (typeof SemanticEmbedder === "undefined") return;
  clearTimeout(passiveIndexTimer);
  passiveIndexTimer = setTimeout(async () => {
    if (chat.isBusy()) return;
    const res = await snapshotTabById(tabId, { force: false });
    if (res && !res.fromCache) drawer.refreshIndexStats();
  }, 2200);
}

function scheduleOpenTabsPrune() {
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(async () => {
    await syncCacheWithOpenTabs();
    drawer.refreshIndexStats();
  }, 500);
}

function refreshActivePanelState() {
  if (!hasExtensionApis || chat.isBusy()) return;
  drawer.refreshWebMcp().catch(() => {});
  chat.refreshActiveTabContext();
}

async function applySelectionFromActiveTab(msg, senderTabId) {
  let tab;
  try {
    tab = await getActiveTabInfo();
  } catch {
    // Chrome may be switching or closing windows.
    return;
  }
  if (tab?.id !== senderTabId) return;
  chat.applyLiveSelection(tab, msg.text || "", Number(msg.length) || 0);
}

if (hasExtensionApis) {
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.type !== "GEMMA_SELECTION_CHANGED" || sender.tab?.id == null) {
      return;
    }
    void applySelectionFromActiveTab(msg, sender.tab.id);
  });

  chrome.tabs.onActivated.addListener(({ tabId }) => {
    attachSelectionWatcher(tabId);
    schedulePassiveSnapshot(tabId);
    refreshActivePanelState();
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url) scheduleOpenTabsPrune();
    if (
      changeInfo.url ||
      changeInfo.status === "loading" ||
      changeInfo.discarded
    ) {
      drawer.removeWebMcpTab(tabId);
    }
    if (changeInfo.status === "complete" && tab?.active) {
      attachSelectionWatcher(tabId);
      schedulePassiveSnapshot(tabId);
      refreshActivePanelState();
    }
    if ("groupId" in changeInfo && tab?.active) {
      chat.refreshActiveTabContext();
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    drawer.removeWebMcpTab(tabId);
    scheduleOpenTabsPrune();
    if (!chat.isBusy()) {
      drawer.refreshWebMcp().catch(() => {});
      chat.refreshActiveTabContext();
    }
  });

  for (const ev of ["onCreated", "onUpdated", "onRemoved"]) {
    chrome.tabGroups[ev].addListener(() => {
      if (!chat.isBusy()) chat.refreshActiveTabContext();
    });
  }

  chrome.windows.onFocusChanged.addListener(async (windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    try {
      const tab = await getActiveTabInfo();
      if (tab?.id) attachSelectionWatcher(tab.id);
      refreshActivePanelState();
    } catch {
      // Ignore focus race
    }
  });

  (async () => {
    try {
      await syncCacheWithOpenTabs();
      await drawer.refreshIndexStats();
    } catch {
      // Ignore startup sync errors
    }
  })();
  attachSelectionWatcher(null);
}

window.addEventListener("pagehide", () => {
  chat.dispose?.();
});
