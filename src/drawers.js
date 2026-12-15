// Slim Topbar (context meter, MCP badge, Clear Chat, Workspace trigger)
// and Clean-Slate Native <dialog> Workspace Sheet (Tabs + Page Tools).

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
  toggleDemoWebMcpTools,
} from "./webmcp.js";

export function createControlsDrawer({ llm, chat }) {
  const ctxLabel = document.getElementById("ctxLabel");
  const ctxCompactedTag = document.getElementById("ctxCompactedTag");
  const ctxBar = document.getElementById("ctxBar");
  const clearChatBtn = document.getElementById("clearChatBtn");
  const controlsToggleBtn = document.getElementById("controlsToggleBtn");
  const controlsCloseBtn = document.getElementById("controlsCloseBtn");

  const controlsDrawer = document.getElementById("controlsDrawer");
  const tabsIndexBadge = document.getElementById("tabsIndexBadge");
  const tabsStatsLine = document.getElementById("tabsStatsLine");
  const syncTabsBtn = document.getElementById("syncTabsBtn");
  const autoGroupBtn = document.getElementById("autoGroupBtn");
  const findDuplicatesBtn = document.getElementById("findDuplicatesBtn");

  const webMcpDrawerBadge = document.getElementById("webMcpDrawerBadge");
  const webMcpDemoBtn = document.getElementById("webMcpDemoBtn");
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

  function setSheetOpen(open) {
    controlsDrawer.classList.toggle("open", open);
    controlsDrawer.inert = !open;
    controlsToggleBtn?.setAttribute("aria-expanded", String(open));
    if (open) {
      refreshIndexStats().catch(() => {});
      refreshWebMcp({ scanAll: true }).catch(() => {});
    }
  }

  function closeSheet() {
    // If focus was inside the drawer (keyboard on its Close button), hand
    // it back to the gear instead of stranding it on <body>. Mouse users
    // never notice; keyboard users keep their place. Never fires for
    // above-click dismiss while typing — the composer isn't in the drawer.
    if (controlsDrawer.contains(document.activeElement)) {
      controlsToggleBtn?.focus({ preventScroll: true });
    }
    setSheetOpen(false);
  }

  controlsToggleBtn?.addEventListener("click", () => {
    setSheetOpen(!controlsDrawer.classList.contains("open"));
  });
  // Mouse-toggling the drawer must not steal typing focus: suppress the
  // mousedown focus shift (keyboard Tab focus and activation are
  // unaffected, and aria-expanded still announces the state).
  controlsToggleBtn?.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });
  controlsCloseBtn?.addEventListener("click", () => closeSheet());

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
    tabsIndexBadge.textContent = `${count}/${validOpenCount} indexed`;
    tabsStatsLine.textContent = `${count} of ${validOpenCount} open tabs indexed.`;
  }

  async function syncTabsAndWebMcp({ currentWindowOnly = false } = {}) {
    const indexRes = await indexAllOpenTabs({
      currentWindowOnly,
      force: false,
      onProgress: (m) => chat.setStatus(m),
    });
    await Promise.all([refreshIndexStats(), refreshWebMcp({ scanAll: true })]);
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

  function makeNote(text) {
    const el = document.createElement("small");
    el.textContent = text;
    return el;
  }

  function renderWebMcpSection() {
    const activeTools = (activeWebMcp.tools || []).filter(
      (t) => !t.annotations?.debugging,
    );
    const totalAcrossTabs = countAllWebMcpTools();
    const badgeCount = Math.max(activeTools.length, totalAcrossTabs);
    webMcpDrawerBadge.textContent = String(badgeCount);

    webMcpDemoBtn.textContent = activeWebMcp.demoActive
      ? "Remove Demo"
      : "Inject Demo";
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
      (e) => !e.active || !activeTools.length,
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

    if (!webMcpList.childElementCount) {
      webMcpList.appendChild(
        makeNote(
          activeWebMcp.restricted
            ? "Restricted tab — open an https:// page or inject demo tools."
            : !activeWebMcp.supported
              ? "Page tools aren't available — WebMCP is switched off in this browser."
              : "No WebMCP tools exposed on open tabs.",
        ),
      );
    }
  }

  async function refreshWebMcp({ tabId = null, scanAll = false } = {}) {
    if (typeof chrome === "undefined" || !chrome.tabs) return activeWebMcp;
    let targetId = tabId;
    if (!targetId) {
      const active = await getActiveTabInfo();
      targetId = active?.id ?? null;
    }

    activeWebMcp = await discoverWebMcpTools(targetId);
    if (scanAll || controlsDrawer.classList.contains("open")) {
      allWebMcp = await discoverAllWebMcpTabs({ currentWindowOnly: false });
    }
    renderWebMcpSection();
    return activeWebMcp;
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
      await refreshWebMcp({ tabId: active.id, scanAll: true });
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
  refreshWebMcp({ scanAll: true }).catch(() => {});

  return {
    updateContextMeter,
    refreshIndexStats,
    refreshWebMcp,
    triggerSyncTabs: () => syncTabsBtn.click(),
  };
}
