// Slim Topbar (context meter, MCP badge, Clear Chat, Workspace trigger)
// and Clean-Slate Native <dialog> Workspace Sheet (Tabs + Page Tools).

import {
  CLUSTER_SIMILARITY_THRESHOLD,
  DUPLICATE_SIMILARITY_THRESHOLD,
  formatTokenCount,
  isRestrictedUrl,
  LLM_COMPACTION_THRESHOLD,
  LLM_CONTEXT_QUOTA_DEFAULT,
  truncate,
  VALID_GROUP_COLORS,
} from "./core.js";
import {
  clusterOpenTabs,
  findSemanticDuplicateTabs,
  getIndexStats,
  indexAllOpenTabs,
  syncCacheWithOpenTabs,
} from "./semantic.js";
import {
  closeTabs,
  findExactDuplicateTabs,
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
import { generateShortHeadline } from "./writing.js";

const GROUP_COLOR_PALETTE = [...VALID_GROUP_COLORS].filter((c) => c !== "grey");

export function createControlsDrawer({ llm, chat }) {
  const ctxLabel = document.getElementById("ctxLabel");
  const ctxCompactedTag = document.getElementById("ctxCompactedTag");
  const ctxBarFill = document.getElementById("ctxBarFill");
  const mcpIndicator = document.getElementById("mcpIndicator");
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

    ctxLabel.textContent = `Ctx ${formatTokenCount(usage)} / ${formatTokenCount(maxQuota)}`;
    ctxBarFill.style.width = `${Math.round(ratio * 100)}%`;
    ctxBarFill.classList.toggle(
      "is-warn",
      ratio >= 0.6 && ratio < LLM_COMPACTION_THRESHOLD,
    );
    ctxBarFill.classList.toggle("is-high", ratio >= LLM_COMPACTION_THRESHOLD);
    ctxCompactedTag.classList.toggle("hidden", !info.compacted);
  }

  function setSheetOpen(open) {
    controlsDrawer.classList.toggle("hidden", !open);
    controlsToggleBtn?.setAttribute("aria-expanded", String(open));
    if (open) {
      refreshIndexStats().catch(() => {});
      refreshWebMcp({ scanAll: true }).catch(() => {});
    }
  }

  function openSheet() {
    setSheetOpen(true);
  }

  function closeSheet() {
    setSheetOpen(false);
  }

  controlsToggleBtn?.addEventListener("click", () => {
    setSheetOpen(controlsDrawer.classList.contains("hidden"));
  });
  controlsCloseBtn?.addEventListener("click", () => closeSheet());
  mcpIndicator?.addEventListener("click", () => {
    setSheetOpen(controlsDrawer.classList.contains("hidden"));
  });

  // ---------- Tabs Section ----------

  async function refreshIndexStats() {
    if (typeof chrome === "undefined" || !chrome.tabs) return;
    const [{ count, embeddingSpace }, openTabs] = await Promise.all([
      getIndexStats(),
      queryTabs({ currentWindowOnly: false }),
    ]);
    const validOpenCount = openTabs.filter(
      (t) => t.url && !isRestrictedUrl(t.url),
    ).length;
    tabsIndexBadge.textContent = `${count}/${validOpenCount} indexed`;
    tabsStatsLine.textContent = `Cache (${embeddingSpace}) · ${count} of ${validOpenCount} open tabs.`;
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

  syncTabsBtn.onclick = () =>
    runDrawerTask(syncTabsBtn, "Syncing open tabs & WebMCP tools…", async () => {
      const res = await syncTabsAndWebMcp({ currentWindowOnly: false });
      const webMcpTabCount = allWebMcp.tabsWithTools.length;
      const webMcpToolCount = allWebMcp.tabsWithTools.reduce(
        (sum, entry) => sum + entry.toolCount,
        0,
      );
      const parts = [
        `${res.newlyIndexed} newly indexed`,
        `${res.reusedCache} fresh`,
        ...(res.inactiveWithCache ? [`${res.inactiveWithCache} inactive (cached)`] : []),
        ...(res.prunedStale ? [`${res.prunedStale} closed pruned`] : []),
        `${webMcpToolCount} WebMCP tool${webMcpToolCount === 1 ? "" : "s"} (${webMcpTabCount} tab${webMcpTabCount === 1 ? "" : "s"})`,
      ];
      closeSheet();
      chat.postZeroTokenCard({
        badge: "Tabs · Synced",
        markdown: `**Open tabs & WebMCP synced** (\`${res.embeddingSpace}\`): ${parts.join(" · ")}. Active cache: **${res.totalCachedUrls}** open tab(s).`,
      });
    });

  autoGroupBtn.onclick = () =>
    runDrawerTask(autoGroupBtn, "Syncing & clustering open tabs…", async () => {
      await syncTabsAndWebMcp({ currentWindowOnly: true });
      const clustered = await clusterOpenTabs({
        currentWindowOnly: true,
        threshold: CLUSTER_SIMILARITY_THRESHOLD,
      });

      if (!clustered.clusters.length) {
        closeSheet();
        chat.postNotice(
          `No semantic tab clusters found (>= ${CLUSTER_SIMILARITY_THRESHOLD} similarity) across ${clustered.analyzedTabs} tab(s) in this window.`,
          { badge: "Auto-Group" },
        );
        return;
      }

      const plan = [];
      for (let i = 0; i < clustered.clusters.length; i++) {
        const cluster = clustered.clusters[i];
        chat.setStatus(
          `Naming group ${i + 1}/${clustered.clusters.length} via 0-token Summarizer…`,
        );
        const titlesText = cluster.tabs
          .map((t) => `- ${t.title} (${t.url})`)
          .join("\n");
        const title = await generateShortHeadline(titlesText, {
          fallback: `Group ${i + 1}`,
        });
        plan.push({
          title,
          color: GROUP_COLOR_PALETTE[i % GROUP_COLOR_PALETTE.length],
          avgSimilarity: cluster.avgSimilarity,
          tabIds: cluster.tabs.map((t) => t.tabId),
          tabs: cluster.tabs,
        });
      }

      closeSheet();
      const approved = await chat.askConfirmationInFeed(
        `Create ${plan.length} tab group(s)?`,
        plan.map(
          (g) =>
            `${g.title} [${g.color}, ${g.tabIds.length} tabs, sim ${g.avgSimilarity}]: ${g.tabs.map((t) => truncate(t.title, 30)).join(" · ")}`,
        ),
        { confirmLabel: "Apply Groups", danger: false },
      );
      if (!approved) return;

      for (const g of plan) {
        await groupTabs(g.tabIds, { title: g.title, color: g.color });
      }
      await chat.refreshActiveTabContext();
      chat.postNotice(`Applied ${plan.length} tab group(s).`, {
        badge: "Auto-Group",
      });
    });

  findDuplicatesBtn.onclick = () =>
    runDrawerTask(
      findDuplicatesBtn,
      "Checking exact & semantic duplicate tabs…",
      async () => {
        await syncTabsAndWebMcp({ currentWindowOnly: false });
        const [exactDupes, semanticRes] = await Promise.all([
          findExactDuplicateTabs({ currentWindowOnly: false }),
          findSemanticDuplicateTabs({
            currentWindowOnly: false,
            threshold: DUPLICATE_SIMILARITY_THRESHOLD,
          }),
        ]);

        const closeCandidates = new Map();
        const previewLines = [];

        for (const tab of exactDupes) {
          closeCandidates.set(tab.id, tab);
          previewLines.push(
            `[Exact URL] Close "${truncate(tab.title || tab.url, 52)}"`,
          );
        }

        for (const pair of semanticRes.pairs || []) {
          if (pair.exactCanonicalUrl) continue;
          const toClose =
            pair.tabB.active && !pair.tabA.active ? pair.tabA : pair.tabB;
          const toKeep = toClose === pair.tabA ? pair.tabB : pair.tabA;
          if (!closeCandidates.has(toClose.tabId)) {
            closeCandidates.set(toClose.tabId, {
              id: toClose.tabId,
              title: toClose.title,
              url: toClose.url,
            });
          }
          previewLines.push(
            `[Near-duplicate · sim ${pair.similarity}] Close "${truncate(toClose.title, 40)}" (keep "${truncate(toKeep.title, 32)}")`,
          );
        }

        closeSheet();
        if (!closeCandidates.size) {
          chat.postNotice(
            `No exact or semantic near-duplicate tabs found across ${semanticRes.analyzedTabs} analyzed open tab(s).`,
            { badge: "Duplicates" },
          );
          return;
        }

        const approved = await chat.askConfirmationInFeed(
          `Close ${closeCandidates.size} duplicate tab(s)?`,
          previewLines.slice(0, 10),
          { confirmLabel: "Close Tabs", danger: true },
        );
        if (!approved) return;

        const closed = await closeTabs([...closeCandidates.keys()]);
        await syncCacheWithOpenTabs();
        await refreshIndexStats();
        chat.postNotice(`Closed ${closed.closedCount} duplicate tab(s).`, {
          badge: "Duplicates",
        });
      },
    );

  // ---------- Unified WebMCP Page Tools List ----------

  function makeNote(text) {
    const el = document.createElement("div");
    el.className = "webmcp-empty";
    el.textContent = text;
    return el;
  }

  function renderWebMcpSection() {
    const activeTools = (activeWebMcp.tools || []).filter(
      (t) => !t.annotations?.debugging,
    );
    const totalAcrossTabs = (allWebMcp.tabsWithTools || []).reduce(
      (sum, entry) => sum + entry.toolCount,
      0,
    );
    const badgeCount = Math.max(activeTools.length, totalAcrossTabs);

    mcpIndicator.textContent = `WebMCP ${badgeCount}`;
    mcpIndicator.classList.toggle("has-tools", badgeCount > 0);
    webMcpDrawerBadge.textContent = String(badgeCount);

    webMcpDemoBtn.textContent = activeWebMcp.demoActive
      ? "Remove Demo"
      : "Inject Demo";
    webMcpDemoBtn.disabled = Boolean(activeWebMcp.restricted);

    webMcpList.replaceChildren();

    if (activeTools.length) {
      for (const tool of activeTools) {
        const item = document.createElement("div");
        item.className = "webmcp-item";

        const top = document.createElement("div");
        top.className = "webmcp-item-top";

        const name = document.createElement("span");
        name.className = "webmcp-item-name";
        name.textContent = tool.name;

        const a = tool.annotations || {};
        const hintBadge = document.createElement("span");
        hintBadge.className = `badge ${
          a.consequentialHint
            ? "is-danger"
            : a.readOnlyHint
              ? "is-native"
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
          const desc = document.createElement("div");
          desc.className = "webmcp-item-desc";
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
      btn.className = "webmcp-tab-btn";
      btn.title = `Focus tab: ${entry.title}`;

      const top = document.createElement("div");
      top.className = "webmcp-item-top";

      const title = document.createElement("span");
      title.className = "webmcp-tab-title";
      title.textContent = truncate(entry.title, 44);

      const countBadge = document.createElement("span");
      countBadge.className = "badge is-zero";
      countBadge.textContent = `${entry.toolCount} tool${entry.toolCount === 1 ? "" : "s"}`;

      top.append(title, countBadge);

      const names = document.createElement("div");
      names.className = "webmcp-item-desc";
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
              ? "No WebMCP tools detected (#enable-webmcp-testing)."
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
    if (scanAll || !controlsDrawer.classList.contains("hidden")) {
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
    openWebMcpSection: openSheet,
    triggerSyncTabs: () => syncTabsBtn.click(),
    triggerFindDuplicates: () => findDuplicatesBtn.click(),
  };
}
