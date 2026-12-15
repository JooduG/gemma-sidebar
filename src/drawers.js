// Slim Topbar (context meter, MCP badge, Clear Chat, Workspace trigger)
// and non-modal Workspace drawer (Tabs + Page Tools).

import {
  formatEmbeddingSpace,
  formatTokenCount,
  isRestrictedUrl,
  LLM_CONTEXT_QUOTA_DEFAULT,
  truncate,
} from "./core.js";
import {
  getIndexStats,
  indexAllOpenTabs,
  planDuplicateClosure,
  planTabClusters,
  syncCacheWithOpenTabs,
} from "./semantic.js";
import {
  closeTabs,
  focusTab,
  getActiveTabInfo,
  groupTabs,
  queryTabs,
} from "./tabs.js";
import {
  discoverAllWebMcpTabs,
  discoverWebMcpTools,
  invalidateWebMcpDiscovery,
  toggleDemoWebMcpTools,
} from "./webmcp.js";

export function createControlsDrawer({ llm, chat }) {
  const ctxLabel = document.getElementById("ctxLabel");
  const ctxCompactedTag = document.getElementById("ctxCompactedTag");
  const ctxBar = document.getElementById("ctxBar");
  const clearChatBtn = document.getElementById("clearChatBtn");
  const controlsToggleBtn = document.getElementById("controlsToggleBtn");

  const controlsDrawer = document.getElementById("controlsDrawer");
  const tabsIndexBadge = document.getElementById("tabsIndexBadge");
  const syncTabsBtn = document.getElementById("syncTabsBtn");
  const autoGroupBtn = document.getElementById("autoGroupBtn");
  const findDuplicatesBtn = document.getElementById("findDuplicatesBtn");

  const webMcpDrawerBadge = document.getElementById("webMcpDrawerBadge");
  const webMcpDemoBtn = document.getElementById("webMcpDemoBtn");
  const webMcpStatus = document.getElementById("web-mcp-status");
  const webMcpList = document.getElementById("webMcpList");

  let activeWebMcp = {
    tabId: null,
    supported: false,
    restricted: false,
    demoActive: false,
    tools: [],
  };
  let allWebMcp = { scannedLiveTabs: 0, tabsWithTools: [] };

  function updateContextMeter(quota = null, sessionInfo = null) {
    const info = sessionInfo || llm.getSessionInfo();
    const q = quota || info.quota;
    const maxQuota = q?.inputQuota || LLM_CONTEXT_QUOTA_DEFAULT;
    const usage = typeof q?.inputUsage === "number" ? q.inputUsage : 0;
    const ratio = maxQuota > 0 ? Math.min(1, usage / maxQuota) : 0;

    ctxLabel.textContent = `Context ${formatTokenCount(usage)} / ${formatTokenCount(maxQuota)}`;
    ctxBar.value = ratio;
    ctxCompactedTag.hidden = !info.compacted;
  }

  let activeRefreshTimer;

  function setSheetOpen(open) {
    clearInterval(activeRefreshTimer);
    controlsDrawer.classList.toggle("open", open);
    controlsDrawer.inert = !open;
    controlsToggleBtn?.setAttribute("aria-expanded", String(open));
    if (open) {
      chat.closeModeOptions();
      refreshIndexStats().catch(() => {});
      refreshWebMcp({ scanAll: true }).catch(() => {});
      activeRefreshTimer = setInterval(() => {
        if (!document.hidden) refreshWebMcp({ fresh: true }).catch(() => {});
      }, 5000);
    }
  }

  function closeSheet() {
    if (!controlsDrawer.classList.contains("open")) return;
    for (const popover of controlsDrawer.querySelectorAll(":popover-open")) {
      popover.hidePopover();
    }
    // Return focus to the gear only if it was inside the drawer.
    if (controlsDrawer.contains(document.activeElement)) {
      controlsToggleBtn?.focus({ preventScroll: true });
    }
    setSheetOpen(false);
  }

  controlsToggleBtn?.addEventListener("click", () => {
    if (controlsDrawer.classList.contains("open")) closeSheet();
    else setSheetOpen(true);
  });
  // Mouse-toggling the drawer must not steal typing focus: suppress the
  // mousedown focus shift (keyboard Tab focus and activation are
  // unaffected, and aria-expanded still announces the state).
  controlsToggleBtn?.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });
  const dismissOnEscape = (event) => {
    if (
      event.key === "Escape" &&
      controlsDrawer.classList.contains("open") &&
      !controlsDrawer.querySelector(":popover-open")
    ) {
      event.preventDefault();
      closeSheet();
    }
  };
  controlsDrawer.addEventListener("keydown", dismissOnEscape);
  controlsToggleBtn?.addEventListener("keydown", dismissOnEscape);

  // Click-outside (above only): a pointerdown in the feed — strictly above
  // the drawer rect — dismisses the workspace drawer. Clicks inside the
  // drawer, on the gear, or below it (composer / options / tabs) never
  // close, so typing focus and the pill below are unaffected.
  document.addEventListener("pointerdown", (event) => {
    if (!controlsDrawer.classList.contains("open")) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (
      controlsDrawer.contains(target) ||
      controlsToggleBtn?.contains(target)
    ) {
      return;
    }
    const rect = controlsDrawer.getBoundingClientRect();
    const above = typeof event.clientY === "number" && event.clientY < rect.top;
    if (above || target.closest("main")) {
      closeSheet();
    }
  });

  // ---------- Tabs Section ----------

  async function refreshIndexStats() {
    if (typeof chrome === "undefined" || !chrome.tabs) return;
    const [{ count }, openTabs] = await Promise.all([
      getIndexStats(),
      queryTabs({ currentWindowOnly: false }),
    ]);
    const validOpenCount = openTabs.filter(
      (t) => t.url && !isRestrictedUrl(t.url),
    ).length;
    tabsIndexBadge.textContent = `${count}/${validOpenCount}`;
  }

  async function syncTabsAndWebMcp({ currentWindowOnly = false } = {}) {
    const inventory = discoverAllWebMcpTabs({ currentWindowOnly });
    void refreshWebMcp().catch(() => {});
    const discovery = await inventory;
    await refreshWebMcp({ discovery, partial: currentWindowOnly });
    const indexRes = await indexAllOpenTabs({
      currentWindowOnly,
      force: false,
      onProgress: (m) => chat.setStatus(m),
      webMcpScans: discovery.scans,
    });
    await refreshIndexStats();
    return indexRes;
  }

  async function runDrawerTask(btn, label, fn) {
    if (chat.isBusy()) return;
    btn.disabled = true;
    chat.setStatus(label);
    try {
      await fn();
    } catch (err) {
      chat.postNotice(`${btn.textContent.trim()} failed: ${err.message}`);
    } finally {
      btn.disabled = false;
      chat.setStatus("");
    }
  }

  function countAllWebMcpTools() {
    return (allWebMcp.tabsWithTools || []).reduce(
      (sum, entry) => sum + entry.toolCount,
      0,
    );
  }

  syncTabsBtn.onclick = () =>
    runDrawerTask(
      syncTabsBtn,
      "Syncing open tabs & WebMCP tools…",
      async () => {
        const res = await syncTabsAndWebMcp({ currentWindowOnly: false });
        const webMcpTabCount = allWebMcp.tabsWithTools.length;
        const webMcpToolCount = countAllWebMcpTools();
        const parts = [
          `${res.newlyIndexed} newly indexed`,
          `${res.reusedCache} fresh`,
          ...(res.inactiveWithCache
            ? [`${res.inactiveWithCache} inactive (cached)`]
            : []),
          ...(res.prunedStale ? [`${res.prunedStale} closed pruned`] : []),
          `${webMcpToolCount} WebMCP tool${webMcpToolCount === 1 ? "" : "s"} (${webMcpTabCount} tab${webMcpTabCount === 1 ? "" : "s"})`,
        ];
        closeSheet();
        chat.postZeroTokenCard({
          badge: "Tabs · Synced",
          markdown: `**Open tabs & WebMCP synced** (\`${formatEmbeddingSpace(res.embeddingSpace)}\`): ${parts.join(" · ")}. Active cache: **${res.totalCachedUrls}** open tab${res.totalCachedUrls === 1 ? "" : "s"}.`,
          meta: `${res.totalCachedUrls === 1 ? "1 open tab" : `${res.totalCachedUrls} open tabs`} indexed`,
        });
      },
    );

  autoGroupBtn.onclick = () =>
    runDrawerTask(autoGroupBtn, "Syncing & clustering open tabs…", async () => {
      await syncTabsAndWebMcp({ currentWindowOnly: true });
      const plan = await planTabClusters({
        currentWindowOnly: true,
        onStatus: (m) => chat.setStatus(m),
      });

      if (!plan.groups.length) {
        closeSheet();
        chat.postNotice(
          `No semantic tab clusters found (>= ${plan.threshold} similarity) across ${plan.analyzedTabs === 1 ? "1 tab" : `${plan.analyzedTabs} tabs`} in this window.`,
          { badge: "Auto-Group" },
        );
        return;
      }

      closeSheet();
      const approved = await chat.askConfirmationInFeed(
        `Create ${plan.groups.length === 1 ? "1 tab group" : `${plan.groups.length} tab groups`}?`,
        plan.groups.map(
          (g) =>
            `${g.title} [${g.color}, ${g.tabIds.length} tabs, sim ${g.avgSimilarity}]: ${g.tabs.map((t) => truncate(t.title, 30)).join(" · ")}`,
        ),
        { confirmLabel: "Apply Groups", danger: false },
      );
      if (!approved) return;

      for (const g of plan.groups) {
        await groupTabs(g.tabIds, { title: g.title, color: g.color });
      }
      await chat.refreshActiveTabContext();
      chat.postNotice(`Applied ${plan.groups.length} tab group(s).`, {
        badge: "Auto-Group",
      });
    });

  findDuplicatesBtn.onclick = () =>
    runDrawerTask(
      findDuplicatesBtn,
      "Checking exact & semantic duplicate tabs…",
      async () => {
        await syncTabsAndWebMcp({ currentWindowOnly: false });
        const plan = await planDuplicateClosure({ currentWindowOnly: false });

        closeSheet();
        if (!plan.closeTabIds.length) {
          chat.postNotice(
            `No exact or semantic near-duplicate tabs found across ${plan.analyzedTabs} analyzed open tab(s).`,
            { badge: "Duplicates" },
          );
          return;
        }

        const approved = await chat.askConfirmationInFeed(
          `Close ${plan.closeTabIds.length} duplicate tab(s)?`,
          plan.previewLines.slice(0, 10),
          { confirmLabel: "Close Tabs", danger: true },
        );
        if (!approved) return;

        const closed = await closeTabs(plan.closeTabIds);
        await syncCacheWithOpenTabs();
        await refreshIndexStats();
        chat.postNotice(`Closed ${closed.closedCount} duplicate tab(s).`, {
          badge: "Duplicates",
        });
      },
    );

  // ---------- Unified WebMCP Page Tools List ----------

  function renderWebMcpSection() {
    const activeTools = (activeWebMcp.tools || []).filter(
      (t) => !t.annotations?.debugging,
    );
    const totalAcrossTabs = countAllWebMcpTools();
    const cachedActiveCount =
      allWebMcp.tabsWithTools.find(
        (entry) => entry.tabId === activeWebMcp.tabId,
      )?.toolCount ?? 0;
    const badgeCount = totalAcrossTabs - cachedActiveCount + activeTools.length;
    webMcpDrawerBadge.textContent = String(badgeCount);

    webMcpDemoBtn.setAttribute("aria-pressed", String(activeWebMcp.demoActive));
    webMcpDemoBtn.disabled = Boolean(activeWebMcp.restricted);

    webMcpList.replaceChildren();

    if (activeTools.length) {
      for (const tool of activeTools) {
        const item = document.createElement("div");
        item.className = "ui-panel stack";

        const top = document.createElement("div");
        top.className = "bar";

        const name = document.createElement("strong");
        name.textContent = tool.name;

        const a = tool.annotations || {};
        const hintBadge = document.createElement("span");
        hintBadge.className = `ui-badge ${
          a.consequentialHint
            ? "is-danger"
            : a.readOnlyHint
              ? "is-zero"
              : "is-warn"
        }`;
        hintBadge.textContent = a.consequentialHint
          ? "consequential"
          : a.readOnlyHint
            ? "read-only"
            : "mutating";

        top.append(name, hintBadge);
        item.appendChild(top);
        if (tool.description) {
          const desc = document.createElement("small");
          desc.textContent = truncate(tool.description, 110);
          item.appendChild(desc);
        }
        webMcpList.appendChild(item);
      }
    }

    const otherTabs = (allWebMcp.tabsWithTools || []).filter(
      (entry) => entry.tabId !== activeWebMcp.tabId,
    );
    for (const entry of otherTabs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ui-panel stack";

      const top = document.createElement("div");
      top.className = "bar";

      const title = document.createElement("strong");
      title.textContent = truncate(entry.title, 44);

      const countBadge = document.createElement("span");
      countBadge.className = "ui-badge is-zero";
      countBadge.textContent = `${entry.toolCount} tool${entry.toolCount === 1 ? "" : "s"}`;

      top.append(title, countBadge);

      const names = document.createElement("small");
      names.textContent = entry.tools.map((t) => t.name).join(", ");

      btn.append(top, names);
      btn.onclick = async () => {
        try {
          await focusTab(entry.tabId);
        } catch (err) {
          chat.setStatus(`Could not focus tab: ${err.message}`);
          setTimeout(() => chat.setStatus(""), 2000);
        }
      };
      webMcpList.appendChild(btn);
    }

    const tabCount = otherTabs.length + Number(activeTools.length > 0);
    const failed = (allWebMcp.failedTabs || 0) > 0 || activeWebMcp.scanFailed;
    webMcpStatus.textContent = tabCount
      ? `WebMCP tools on ${tabCount} open tab${tabCount === 1 ? "" : "s"}${failed ? " · some pages couldn’t be checked" : ""}`
      : failed
        ? "Couldn’t check some pages for WebMCP tools"
        : activeWebMcp.restricted
          ? "Open an HTTPS or localhost page for tools"
          : !activeWebMcp.supported
            ? "WebMCP API unavailable on this page"
            : "No WebMCP tools found";
  }

  let refreshRevision = 0;
  let inventoryRevision = 0;

  async function refreshWebMcp({
    scanAll = false,
    discovery = null,
    partial = false,
    fresh = false,
  } = {}) {
    if (typeof chrome === "undefined" || !chrome.tabs) return activeWebMcp;
    const revision = ++refreshRevision;
    if (scanAll && !discovery) {
      const inventory = discoverAllWebMcpTabs({ fresh: false });
      void refreshWebMcp().catch(() => {});
      const scanned = await inventory;
      if (revision <= inventoryRevision) return activeWebMcp;
      return refreshWebMcp({ discovery: scanned });
    }
    const fullScan = discovery;
    const tab = await getActiveTabInfo();
    const tabScan = fullScan?.scans.get(tab?.id);
    const active =
      tabScan?.tabUrl && tabScan.tabUrl === tab?.url
        ? tabScan
        : await discoverWebMcpTools(tab?.id, tab, { fresh });
    if (fullScan && revision >= inventoryRevision) {
      const failedTabs = [...fullScan.scans.values()].filter(
        (scan) => scan.scanFailed,
      ).length;
      inventoryRevision = revision;
      allWebMcp = partial
        ? {
            failedTabs,
            tabsWithTools: [
              ...allWebMcp.tabsWithTools.filter(
                (entry) => !fullScan.scans.has(entry.tabId),
              ),
              ...fullScan.tabsWithTools,
            ],
          }
        : { tabsWithTools: fullScan.tabsWithTools, failedTabs };
    }
    if (revision === refreshRevision) {
      const activeChanged =
        JSON.stringify(activeWebMcp) !== JSON.stringify(active);
      activeWebMcp = active;
      if (activeChanged || fullScan) renderWebMcpSection();
    } else if (fullScan && revision === inventoryRevision) {
      renderWebMcpSection();
    }
    return activeWebMcp;
  }

  function removeWebMcpTab(tabId) {
    invalidateWebMcpDiscovery(tabId);
    allWebMcp.tabsWithTools = allWebMcp.tabsWithTools.filter(
      (entry) => entry.tabId !== tabId,
    );
    inventoryRevision = ++refreshRevision;
    if (activeWebMcp.tabId === tabId) activeWebMcp = { tools: [] };
    renderWebMcpSection();
  }

  webMcpDemoBtn.onclick = async () => {
    if (chat.isBusy()) return;
    const active = await getActiveTabInfo();
    if (!active?.id || isRestrictedUrl(active.url)) {
      closeSheet();
      chat.postNotice(
        "Open a normal https:// webpage first to inject WebMCP demo tools.",
      );
      return;
    }
    webMcpDemoBtn.disabled = true;
    try {
      const res = await toggleDemoWebMcpTools(active.id);
      invalidateWebMcpDiscovery(active.id);
      await refreshWebMcp();
      closeSheet();
      chat.postZeroTokenCard({
        badge: "WebMCP Demo",
        markdown: res.active
          ? `Injected **${res.count} live WebMCP demo tools** on this tab: \`get_page_outline\`, \`highlight_page_text\`, \`clear_page_highlights\`.`
          : "Removed WebMCP demo tools from this tab.",
        meta: res.active
          ? `${res.count === 1 ? "1 live demo tool" : `${res.count} live demo tools`}`
          : "demo tools removed",
      });
    } catch (err) {
      chat.postNotice(`WebMCP demo error: ${err.message}`);
    } finally {
      webMcpDemoBtn.disabled = false;
    }
  };

  clearChatBtn.onclick = () => {
    llm.reset();
    chat.clearAll();
    updateContextMeter();
    closeSheet();
  };

  updateContextMeter();
  refreshIndexStats().catch(() => {});
  refreshWebMcp().catch(() => {});

  return {
    updateContextMeter,
    refreshIndexStats,
    refreshWebMcp,
    removeWebMcpTab,
    closeSheet,
    triggerSyncTabs: () => syncTabsBtn.click(),
  };
}
