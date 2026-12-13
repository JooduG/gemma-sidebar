// Slim Top Header (context meter, MCP count indicator, Controls toggle)
// and Single Unified Collapsible Drawer (Tabs, WebMCP, Proofread, Session & Settings).

import {
  CLUSTER_SIMILARITY_THRESHOLD,
  DUPLICATE_SIMILARITY_THRESHOLD,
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
} from "./tabs.js";
import { buildCapabilitiesReport } from "./tools.js";
import {
  discoverAllWebMcpTabs,
  discoverWebMcpTools,
  toggleDemoWebMcpTools,
} from "./webmcp.js";
import { generateShortHeadline } from "./writing.js";

const GROUP_COLOR_PALETTE = [...VALID_GROUP_COLORS].filter((c) => c !== "grey");

function formatTokenShort(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function createControlsDrawer({ llm, chat }) {
  // Header elements
  const ctxLabel = document.getElementById("ctxLabel");
  const ctxCompactedTag = document.getElementById("ctxCompactedTag");
  const ctxBarFill = document.getElementById("ctxBarFill");
  const mcpIndicator = document.getElementById("mcpIndicator");
  const controlsToggleBtn = document.getElementById("controlsToggleBtn");

  // Unified Drawer elements
  const controlsDrawer = document.getElementById("controlsDrawer");
  const drawerWebMcpSection = document.getElementById("drawerWebMcpSection");
  const tabsIndexBadge = document.getElementById("tabsIndexBadge");
  const tabsStatsLine = document.getElementById("tabsStatsLine");
  const syncTabsBtn = document.getElementById("syncTabsBtn");
  const autoGroupBtn = document.getElementById("autoGroupBtn");
  const findDuplicatesBtn = document.getElementById("findDuplicatesBtn");

  const webMcpDrawerBadge = document.getElementById("webMcpDrawerBadge");
  const webMcpDemoBtn = document.getElementById("webMcpDemoBtn");
  const activeWebMcpList = document.getElementById("activeWebMcpList");
  const allWebMcpList = document.getElementById("allWebMcpList");

  const proofreadBtn = document.getElementById("proofreadBtn");
  const checkApisBtn = document.getElementById("checkApisBtn");
  const clearChatBtn = document.getElementById("clearChatBtn");

  let activeWebMcp = {
    tabId: null,
    supported: false,
    restricted: false,
    demoActive: false,
    tools: [],
  };
  let allWebMcp = { scannedLiveTabs: 0, tabsWithTools: [] };

  // ---------- Header Context Meter ----------

  function updateContextMeter(quota = null, sessionInfo = null) {
    const info = sessionInfo || llm.getSessionInfo();
    const q = quota || info.quota;
    const maxQuota = q?.inputQuota || LLM_CONTEXT_QUOTA_DEFAULT;
    const usage = typeof q?.inputUsage === "number" ? q.inputUsage : 0;
    const ratio = maxQuota > 0 ? Math.min(1, usage / maxQuota) : 0;

    ctxLabel.textContent = `Ctx ${formatTokenShort(usage)} / ${formatTokenShort(maxQuota)}`;
    ctxBarFill.style.width = `${Math.round(ratio * 100)}%`;
    ctxBarFill.classList.toggle(
      "is-warn",
      ratio >= 0.6 && ratio < LLM_COMPACTION_THRESHOLD,
    );
    ctxBarFill.classList.toggle("is-high", ratio >= LLM_COMPACTION_THRESHOLD);
    ctxCompactedTag.classList.toggle("hidden", !info.compacted);
  }

  // ---------- Drawer Open / Close ----------

  function setDrawerOpen(open) {
    controlsDrawer.classList.toggle("hidden", !open);
    controlsToggleBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      refreshIndexStats();
      refreshWebMcp({ scanAll: true });
    }
  }

  controlsToggleBtn.onclick = () => {
    const isClosed = controlsDrawer.classList.contains("hidden");
    setDrawerOpen(isClosed);
  };

  mcpIndicator.onclick = () => {
    setDrawerOpen(true);
    drawerWebMcpSection.open = true;
  };

  // ---------- Tabs Section (Merged Sync Tabs + Auto-Syncing Actions) ----------

  async function refreshIndexStats() {
    const [{ count, embeddingSpace }, openTabs] = await Promise.all([
      getIndexStats(),
      chrome.tabs.query({}),
    ]);
    const validOpenCount = openTabs.filter(
      (t) => t.url && !isRestrictedUrl(t.url),
    ).length;
    tabsIndexBadge.textContent = `${count}/${validOpenCount} indexed`;
    tabsStatsLine.textContent = `Open-tabs cache (${embeddingSpace}) · ${count} cached of ${validOpenCount} open tabs.`;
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

  syncTabsBtn.onclick = async () => {
    if (chat.isBusy()) return;
    syncTabsBtn.disabled = true;
    chat.setStatus("Syncing open tabs & WebMCP tools…");
    try {
      const res = await syncTabsAndWebMcp({ currentWindowOnly: false });
      const webMcpTabCount = allWebMcp.tabsWithTools.length;
      const webMcpToolCount = allWebMcp.tabsWithTools.reduce(
        (sum, entry) => sum + entry.toolCount,
        0,
      );

      const parts = [
        `${res.newlyIndexed} newly indexed`,
        `${res.reusedCache} fresh`,
      ];
      if (res.inactiveWithCache) {
        parts.push(`${res.inactiveWithCache} inactive (cached)`);
      }
      if (res.prunedStale) {
        parts.push(`${res.prunedStale} closed pruned`);
      }
      parts.push(
        `${webMcpToolCount} WebMCP tool${webMcpToolCount === 1 ? "" : "s"} (${webMcpTabCount} tab${webMcpTabCount === 1 ? "" : "s"})`,
      );

      chat.postZeroTokenCard({
        badge: "Tabs · Synced",
        markdown: `**Open tabs & WebMCP synced** (\`${res.embeddingSpace}\`): ${parts.join(" · ")}. Active cache: **${res.totalCachedUrls}** open tab(s).`,
      });
    } catch (err) {
      chat.postNotice(`Sync Tabs failed: ${err.message}`);
    } finally {
      syncTabsBtn.disabled = false;
      chat.setStatus("");
    }
  };

  autoGroupBtn.onclick = async () => {
    if (chat.isBusy()) return;
    autoGroupBtn.disabled = true;
    chat.setStatus("Syncing unindexed tabs before clustering…");
    try {
      await syncTabsAndWebMcp({ currentWindowOnly: true });
      chat.setStatus("Clustering open tabs locally (0 Gemma tokens)…");

      const clustered = await clusterOpenTabs({
        currentWindowOnly: true,
        threshold: CLUSTER_SIMILARITY_THRESHOLD,
      });

      if (!clustered.clusters.length) {
        chat.postNotice(
          `No semantic tab clusters found (>= ${CLUSTER_SIMILARITY_THRESHOLD} similarity) across ${clustered.analyzedTabs} tab(s) in this window.`,
          { badge: "Auto-Group" },
        );
        return;
      }

      const plan = [];
      const sourceChips = [];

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
        const color = GROUP_COLOR_PALETTE[i % GROUP_COLOR_PALETTE.length];
        plan.push({
          title,
          color,
          avgSimilarity: cluster.avgSimilarity,
          tabIds: cluster.tabs.map((t) => t.tabId),
          tabs: cluster.tabs,
        });
        for (const t of cluster.tabs) {
          sourceChips.push({
            tabId: t.tabId,
            title: truncate(t.title, 40),
            isInactive: t.isInactive,
          });
        }
      }

      const items = plan.map(
        (g) =>
          `${g.title} [${g.color}, ${g.tabIds.length} tabs, sim ${g.avgSimilarity}]: ${g.tabs.map((t) => truncate(t.title, 34)).join(" · ")}`,
      );

      setDrawerOpen(false);
      chat.postConfirmationCard({
        badge: "Auto-Group · 0-tok",
        title: `Create ${plan.length} tab group${plan.length === 1 ? "" : "s"} in this window?`,
        items,
        confirmLabel: `Apply ${plan.length} Group${plan.length === 1 ? "" : "s"}`,
        danger: false,
        sources: sourceChips.slice(0, 10),
        onConfirm: async () => {
          const applied = [];
          for (const g of plan) {
            const res = await groupTabs(g.tabIds, {
              title: g.title,
              color: g.color,
            });
            applied.push(
              `- **${g.title}** (${res.tabCount} tabs · ${g.color})`,
            );
          }
          await chat.refreshActiveTabContext();
          return `Applied **${applied.length}** tab group(s):\n${applied.join("\n")}`;
        },
      });
    } catch (err) {
      chat.postNotice(`Auto-Group failed: ${err.message}`);
    } finally {
      autoGroupBtn.disabled = false;
      chat.setStatus("");
    }
  };

  findDuplicatesBtn.onclick = async () => {
    if (chat.isBusy()) return;
    findDuplicatesBtn.disabled = true;
    chat.setStatus("Syncing unindexed tabs before duplicate scan…");
    try {
      await syncTabsAndWebMcp({ currentWindowOnly: false });
      chat.setStatus("Checking exact & semantic duplicate tabs…");

      const [exactDupes, semanticRes] = await Promise.all([
        findExactDuplicateTabs({ currentWindowOnly: false }),
        findSemanticDuplicateTabs({
          currentWindowOnly: false,
          threshold: DUPLICATE_SIMILARITY_THRESHOLD,
          verifyWithDecisionModel: true,
        }),
      ]);

      const closeCandidates = new Map();
      const previewLines = [];
      const sourceChips = [];

      for (const tab of exactDupes) {
        closeCandidates.set(tab.id, tab);
        previewLines.push(
          `[Exact URL] Close "${truncate(tab.title || tab.url, 55)}"`,
        );
        sourceChips.push({
          tabId: tab.id,
          title: truncate(tab.title || tab.url, 40),
          isInactive: Boolean(tab.discarded),
        });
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
        const scoreTag =
          typeof pair.decisionScore === "number" ?
            `sim ${pair.similarity}, DM ${pair.decisionScore}/3`
          : `sim ${pair.similarity}`;
        previewLines.push(
          `[Near-duplicate · ${scoreTag}] Close "${truncate(toClose.title, 42)}" (keep "${truncate(toKeep.title, 34)}")`,
        );
        sourceChips.push({
          tabId: toClose.tabId,
          title: truncate(toClose.title, 40),
          isInactive: toClose.isInactive,
        });
      }

      if (!closeCandidates.size) {
        chat.postNotice(
          `No exact or semantic near-duplicate tabs found across ${semanticRes.analyzedTabs} analyzed open tab(s).`,
          { badge: "Duplicates" },
        );
        return;
      }

      const idsToClose = [...closeCandidates.keys()];
      setDrawerOpen(false);
      chat.postConfirmationCard({
        badge: "Duplicates · 0-tok",
        title: `Close ${idsToClose.length} duplicate / near-duplicate tab${idsToClose.length === 1 ? "" : "s"}?`,
        items: previewLines,
        confirmLabel: `Close ${idsToClose.length} Tab${idsToClose.length === 1 ? "" : "s"}`,
        danger: true,
        sources: sourceChips.slice(0, 10),
        onConfirm: async () => {
          const closed = await closeTabs(idsToClose);
          await syncCacheWithOpenTabs();
          await refreshIndexStats();
          return `Closed **${closed.closedCount}** duplicate tab(s).`;
        },
      });
    } catch (err) {
      chat.postNotice(`Find Duplicates failed: ${err.message}`);
    } finally {
      findDuplicatesBtn.disabled = false;
      chat.setStatus("");
    }
  };

  // ---------- WebMCP Section ----------

  function renderWebMcpSection() {
    const activeTools = (activeWebMcp.tools || []).filter(
      (t) => !t.annotations?.debugging,
    );
    const totalAcrossTabs = (allWebMcp.tabsWithTools || []).reduce(
      (sum, entry) => sum + entry.toolCount,
      0,
    );
    const badgeCount = Math.max(activeTools.length, totalAcrossTabs);

    mcpIndicator.textContent = `MCP ${badgeCount}`;
    mcpIndicator.classList.toggle("hidden", badgeCount === 0);
    webMcpDrawerBadge.textContent = `${badgeCount} tool${badgeCount === 1 ? "" : "s"}`;

    webMcpDemoBtn.textContent =
      activeWebMcp.demoActive ? "Remove Demo Tools" : "Inject Demo Tools";
    webMcpDemoBtn.disabled = Boolean(activeWebMcp.restricted);

    activeWebMcpList.innerHTML = "";
    if (activeWebMcp.restricted) {
      const msg = document.createElement("div");
      msg.className = "webmcp-empty";
      msg.textContent = "Restricted browser tab — switch to an https:// page.";
      activeWebMcpList.appendChild(msg);
    } else if (!activeWebMcp.supported) {
      const msg = document.createElement("div");
      msg.className = "webmcp-empty";
      msg.textContent =
        "document.modelContext not detected on this tab (#enable-webmcp-testing).";
      activeWebMcpList.appendChild(msg);
    } else if (!activeTools.length) {
      const msg = document.createElement("div");
      msg.className = "webmcp-empty";
      msg.textContent = "No WebMCP tools registered on the active tab.";
      activeWebMcpList.appendChild(msg);
    } else {
      for (const tool of activeTools) {
        const item = document.createElement("div");
        item.className = "webmcp-item";

        const top = document.createElement("div");
        top.className = "webmcp-item-top";

        const name = document.createElement("span");
        name.className = "webmcp-item-name";
        name.textContent = tool.name;
        top.appendChild(name);

        const a = tool.annotations || {};
        const hintBadge = document.createElement("span");
        hintBadge.className = `badge ${
          a.consequentialHint ? "is-danger"
          : a.readOnlyHint ? "is-native"
          : "is-warn"
        }`;
        hintBadge.textContent =
          a.consequentialHint ? "consequential"
          : a.readOnlyHint ? "read-only"
          : "mutating";
        top.appendChild(hintBadge);

        item.appendChild(top);
        if (tool.description) {
          const desc = document.createElement("div");
          desc.className = "webmcp-item-desc";
          desc.textContent = truncate(tool.description, 110);
          item.appendChild(desc);
        }
        activeWebMcpList.appendChild(item);
      }
    }

    allWebMcpList.innerHTML = "";
    if (!allWebMcp.tabsWithTools.length) {
      const msg = document.createElement("div");
      msg.className = "webmcp-empty";
      msg.textContent = "No open live tabs currently expose WebMCP tools.";
      allWebMcpList.appendChild(msg);
      return;
    }

    for (const entry of allWebMcp.tabsWithTools) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "webmcp-tab-btn";
      btn.title = `Focus tab: ${entry.title}`;

      const top = document.createElement("div");
      top.className = "webmcp-item-top";

      const title = document.createElement("span");
      title.className = "webmcp-tab-title";
      title.textContent = truncate(entry.title, 44);
      top.appendChild(title);

      const countBadge = document.createElement("span");
      countBadge.className = "badge is-zero";
      countBadge.textContent = `${entry.toolCount} tool${entry.toolCount === 1 ? "" : "s"}`;
      top.appendChild(countBadge);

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
      allWebMcpList.appendChild(btn);
    }
  }

  async function refreshWebMcp({ tabId = null, scanAll = false } = {}) {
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
      chat.postNotice(
        "Open a normal https:// webpage first to inject WebMCP demo tools.",
      );
      return;
    }
    webMcpDemoBtn.disabled = true;
    try {
      const res = await toggleDemoWebMcpTools(active.id);
      await refreshWebMcp({ tabId: active.id, scanAll: true });
      chat.postZeroTokenCard({
        badge: "WebMCP Demo",
        markdown:
          res.active ?
            `Injected **${res.count} live WebMCP demo tools** on this tab: \`get_page_outline\`, \`highlight_page_text\`, \`clear_page_highlights\`.`
          : "Removed WebMCP demo tools from this tab.",
      });
    } catch (err) {
      chat.postNotice(`WebMCP demo error: ${err.message}`);
    } finally {
      webMcpDemoBtn.disabled = false;
    }
  };

  // ---------- Proofread (Standalone Drawer Action) ----------

  proofreadBtn.onclick = async () => {
    if (chat.isBusy()) return;
    setDrawerOpen(false);
    await chat.runProofread();
  };

  // ---------- Session & Settings Section ----------

  checkApisBtn.onclick = async () => {
    checkApisBtn.disabled = true;
    checkApisBtn.textContent = "Probing…";
    try {
      await refreshWebMcp({ scanAll: true });
      const reportMd = await buildCapabilitiesReport({
        activeTabWebMcp: activeWebMcp,
        sessionInfo: llm.getSessionInfo(),
      });
      setDrawerOpen(false);
      chat.postZeroTokenCard({
        badge: "API Capabilities · 0-tok",
        markdown: reportMd,
        meta: "Capabilities probe · 0 chat tokens",
      });
    } catch (err) {
      chat.postNotice(`Capabilities probe failed: ${err.message}`);
    } finally {
      checkApisBtn.disabled = false;
      checkApisBtn.textContent = "Check APIs";
    }
  };

  clearChatBtn.onclick = () => {
    llm.reset();
    chat.clearAll();
    updateContextMeter();
    setDrawerOpen(false);
  };

  // Initial paint
  updateContextMeter();
  refreshIndexStats();
  refreshWebMcp({ scanAll: true });

  return {
    updateContextMeter,
    refreshIndexStats,
    refreshWebMcp,
    setDrawerOpen,
  };
}
