// 6 stable consolidated browser & WebMCP tools + uniform honest envelope
// + clean built-in AI capabilities report (no SpeechRecognition, no Summarizer speed).
// Strictly DOM-free; imports core.js, tabs.js, bridge.js, webmcp.js,
// writing.js, capture.js, semantic.js.

import { getTranslatorAvailability, isTextDetectorSupported } from "./bridge.js";
import {
  captureActiveTabAsset,
  extractCaptureContext,
  releaseCaptureAsset,
} from "./capture.js";
import {
  CAPTURE_SPARSE_DOM_CHARS,
  CLUSTER_SIMILARITY_THRESHOLD,
  DEFAULT_EMBEDDING_SPACE,
  DUPLICATE_SIMILARITY_THRESHOLD,
  formatDateTime,
  makeToolResult,
  normalizeIds,
  truncate,
  VALID_GROUP_COLORS,
} from "./core.js";
import {
  clusterOpenTabs,
  findSemanticDuplicateTabs,
  getSemanticEmbedderAvailability,
  getTabTopChunks,
  semanticSearchTabs,
} from "./semantic.js";
import {
  closeTabs,
  createBookmark,
  findExactDuplicateTabs,
  focusTab,
  getActiveTabInfo,
  groupTabs,
  listTabsAndGroups,
  openTab,
  readMultipleTabs,
  resolveExistingTabs,
  searchBookmarks,
  searchHistory,
  setTabsPinned,
} from "./tabs.js";
import {
  discoverAllWebMcpTabs,
  discoverWebMcpTools,
  executeWebMcpTool,
} from "./webmcp.js";
import { generateShortHeadline, runDedicatedTask } from "./writing.js";

const GROUP_COLOR_PALETTE = [...VALID_GROUP_COLORS].filter((c) => c !== "grey");

export const AGENT_SYSTEM_PROMPT = [
  "You are a concise, accurate local browser assistant running on-device in Chrome.",
  "You have 6 stable browser tools: search_memory, read_tabs, list_tabs, manage_tabs, organize_tabs, and invoke_webmcp.",
  "Use list_tabs(includeWebMcp=true) or search_memory to discover tabs and any WebMCP tools exposed on live pages. Prefer invoke_webmcp over scraping page text whenever a relevant WebMCP tool exists on a tab.",
  "Use read_tabs with mode='chunks' (with a query) for targeted facts, mode='digest' for 0-token multi-tab summaries, and reserve mode='raw' only when exact verbatim text is specifically needed.",
  "Use organize_tabs to preview semantic tab clusters or semantic near-duplicates; always wait for user confirmation before calling manage_tabs to group or close tabs.",
  "CRITICAL: Whenever any returned tab has isInactive=true (or status starting with INACTIVE), explicitly state in your reply that the tab is currently inactive/discarded (mentioning cached date or title-only source, and that focusing it will reload the page).",
  "HONESTY RULE: Every tool returns { ok, found, summary, data }. Never claim an action succeeded or a match was found if ok=false, found=false, cancelled=true, or closedCount=0—report what actually happened instead.",
  "Call list_tabs or search_memory before focusing, closing, or grouping tabs so you use real tab IDs. Keep replies crisp and direct.",
].join(" ");

export const BASIC_SYSTEM_PROMPT =
  "You are a helpful, concise browser assistant. Analyze provided webpage text or screenshots accurately.";

// ---------- 6 Stable Consolidated Tool Declarations ----------

export const TOOL_DECLARATIONS = Object.freeze([
  {
    name: "search_memory",
    description:
      "Search across open tabs (semantically matching BOTH page content AND indexed WebMCP tool descriptions, including pre-discard cached inactive tabs), Chrome bookmarks, and browsing history.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Natural-language topic, phrase, tool capability, or keyword to search for.",
        },
        scope: {
          type: "string",
          enum: ["all", "tabs", "bookmarks", "history"],
          description:
            "Where to search (default 'all' = open tabs + bookmarks + history).",
        },
        limit: {
          type: "integer",
          description: "Maximum results per source (default 5, max 15).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "read_tabs",
    description:
      "Read one or more open tabs efficiently without flooding context. mode='chunks' pulls only top matching SemanticEmbedder+DecisionModel chunks; mode='digest' runs 0-token Summarizer per tab; mode='raw' returns strictly bounded verbatim text (opt-in).",
    inputSchema: {
      type: "object",
      properties: {
        tabIds: {
          type: "array",
          items: { type: "integer" },
          description:
            "Optional tab IDs to read (defaults to the currently active tab if omitted).",
        },
        query: {
          type: "string",
          description:
            "Optional focus question or keywords used to select top chunks in mode='chunks'.",
        },
        mode: {
          type: "string",
          enum: ["chunks", "digest", "raw"],
          description:
            "Reading strategy: 'chunks' (default when query is provided), 'digest' (default when query is omitted), or 'raw' (bounded verbatim text).",
        },
      },
    },
  },
  {
    name: "list_tabs",
    description:
      "List open browser tabs (IDs, titles, URLs, inactive/discarded status), existing tab groups, and optionally scan live tabs for exposed WebMCP tools.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Optional case-insensitive filter matching tab title or URL.",
        },
        currentWindowOnly: {
          type: "boolean",
          description:
            "If true (default), only inspect tabs in the current browser window.",
        },
        includeWebMcp: {
          type: "boolean",
          description:
            "If true, also scan live tabs for registered document.modelContext WebMCP tools.",
        },
      },
    },
  },
  {
    name: "manage_tabs",
    description:
      "Perform browser tab or bookmark actions: focus, open, close (requires confirmation), pin, unpin, group, ungroup, close_duplicates (requires confirmation), or bookmark.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "focus",
            "open",
            "close",
            "pin",
            "unpin",
            "group",
            "ungroup",
            "close_duplicates",
            "bookmark",
          ],
          description: "The operation to execute.",
        },
        tabIds: {
          type: "array",
          items: { type: "integer" },
          description:
            "Tab IDs from list_tabs or search_memory (required for focus, close, pin, unpin, group, ungroup).",
        },
        url: {
          type: "string",
          description:
            "Full http(s) URL (required for action='open'; optional for action='bookmark').",
        },
        title: {
          type: "string",
          description:
            "Label for tab group (action='group') or bookmark title (action='bookmark').",
        },
        color: {
          type: "string",
          enum: [
            "grey",
            "blue",
            "red",
            "yellow",
            "green",
            "pink",
            "purple",
            "cyan",
            "orange",
          ],
          description: "Tab group color (action='group').",
        },
        collapsed: {
          type: "boolean",
          description: "Whether to collapse the tab group (action='group').",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "organize_tabs",
    description:
      "Run 0-token semantic tab organization: 'cluster_preview' groups related open tabs by cosine similarity (>=0.72) and generates short group names via Summarizer; 'find_semantic_duplicates' detects near-duplicate tabs (>=0.88) verified by DecisionModel. Returns a preview plan without mutating tabs.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["cluster_preview", "find_semantic_duplicates"],
          description: "Organization analysis mode.",
        },
        currentWindowOnly: {
          type: "boolean",
          description:
            "Restrict analysis to current window (default true for cluster_preview, false for find_semantic_duplicates).",
        },
      },
      required: ["mode"],
    },
  },
  {
    name: "invoke_webmcp",
    description:
      "Execute a discovered WebMCP page tool (document.modelContext) on the active tab or any live background tab. Mutating/consequential tools automatically prompt for user confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "integer",
          description:
            "Target live tab ID (defaults to the active tab if omitted).",
        },
        toolName: {
          type: "string",
          description: "Exact WebMCP tool name discovered on that tab.",
        },
        args: {
          type: "object",
          description: "Arguments object matching the tool's inputSchema.",
        },
      },
      required: ["toolName"],
    },
  },
]);

// ---------- Helper: Active-Tab Sparse-DOM OCR Fallback for read_tabs ----------

async function readActiveTabWithOcrFallback(tab, maxChars, onStatus) {
  let text = tab.text || "";
  let source = "dom";

  if (tab.active && text.length < CAPTURE_SPARSE_DOM_CHARS) {
    let asset = null;
    try {
      asset = await captureActiveTabAsset();
      const ctx = await extractCaptureContext(asset, { maxChars, onStatus });
      if (ctx.text && ctx.text.length > text.length) {
        text = ctx.text;
        source = ctx.source;
      }
    } catch {
      // Fall back to whatever DOM text we already have
    } finally {
      releaseCaptureAsset(asset);
    }
  }

  return { text: text.slice(0, maxChars), source };
}

// ---------- Consolidated Tool Dispatcher (Uniform Honest Envelope) ----------

export async function executeTool(
  name,
  rawArgs = {},
  { confirmAction = null, signal = null, onStatus = null } = {},
) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

  try {
    switch (name) {
    case "search_memory": {
      const query = String(args.query || "").trim();
      if (!query) {
        return makeToolResult({
          ok: false,
          found: false,
          summary: "missing query",
          data: { error: "Missing 'query' for search_memory." },
        });
      }

      const scope = ["all", "tabs", "bookmarks", "history"].includes(args.scope) ?
          args.scope
        : "all";
      const limit = Math.max(1, Math.min(15, Number(args.limit) || 5));

      const data = { query, scope };
      const summaryParts = [];
      let totalHits = 0;

      if (scope === "all" || scope === "tabs") {
        const tabSearch = await semanticSearchTabs({
          query,
          currentWindowOnly: false,
          limit: Math.min(10, limit),
          useDecisionRerank: true,
        });
        data.tabs = tabSearch;
        const strongCount = tabSearch.results.filter((r) => !r.weakMatch).length;
        totalHits += tabSearch.hasStrongMatch ? strongCount || tabSearch.results.length : 0;
        const inactiveHits = tabSearch.results.filter((r) => r.isInactive).length;
        summaryParts.push(
          `${tabSearch.results.length} tab(s)${tabSearch.hasStrongMatch ? "" : " (weak)"}${inactiveHits ? `, ${inactiveHits} inactive` : ""}`,
        );
      }

      if (scope === "all" || scope === "bookmarks") {
        const bm = await searchBookmarks({ query, limit });
        data.bookmarks = bm;
        totalHits += bm.count;
        summaryParts.push(`${bm.count} bookmark(s)`);
      }

      if (scope === "all" || scope === "history") {
        const hist = await searchHistory({ query, daysBack: 30, limit });
        data.history = hist;
        totalHits += hist.count;
        summaryParts.push(`${hist.count} history`);
      }

      const found = totalHits > 0;
      return makeToolResult({
        ok: true,
        found,
        summary: found ? summaryParts.join(" · ") : `0 matches (${summaryParts.join(" · ")})`,
        data,
      });
    }

    case "read_tabs": {
      let targetIds = normalizeIds(args.tabIds);
      if (!targetIds.length) {
        const active = await getActiveTabInfo();
        if (!active?.id) {
          return makeToolResult({
            ok: false,
            found: false,
            summary: "no active tab",
            data: { error: "No active tab available to read." },
          });
        }
        targetIds = [active.id];
      }

      targetIds = targetIds.slice(0, 6);
      const query = String(args.query || "").trim();
      const mode =
        ["chunks", "digest", "raw"].includes(args.mode) ? args.mode
        : query ? "chunks"
        : "digest";

      if (mode === "chunks") {
        const tabChunks = await getTabTopChunks({
          tabIds: targetIds,
          query,
          maxChunksPerTab: targetIds.length > 2 ? 2 : 3,
          useDecisionRerank: Boolean(query),
        });

        const totalChunks = tabChunks.reduce(
          (sum, t) => sum + (t.chunks?.length || 0),
          0,
        );
        const inactiveCount = tabChunks.filter((t) => t.isInactive).length;

        return makeToolResult({
          ok: true,
          found: totalChunks > 0,
          summary: `${totalChunks} chunk(s) from ${tabChunks.length} tab(s)${inactiveCount ? ` (${inactiveCount} inactive)` : ""}`,
          data: { mode: "chunks", query: query || null, tabs: tabChunks },
        });
      }

      if (mode === "digest") {
        const rawTabs = await readMultipleTabs(targetIds, {
          maxCharsPerTab: 9000,
        });

        const digests = [];
        let producedCount = 0;

        for (const tab of rawTabs) {
          if (tab.missing || tab.restricted) {
            digests.push({
              tabId: tab.tabId,
              title: tab.title,
              url: tab.url,
              status: tab.missing ? "missing" : "restricted",
              isInactive: false,
              digest: "",
            });
            continue;
          }

          let sourceText = tab.text;
          let sourceKind = "dom";
          let cachedAt = null;

          if (tab.isInactive) {
            const [chunkEntry] = await getTabTopChunks({
              tabIds: [tab.tabId],
              query,
              maxChunksPerTab: 3,
              useDecisionRerank: false,
            });
            sourceText = (chunkEntry?.chunks || [])
              .map((c) => c.text)
              .join("\n\n");
            sourceKind = chunkEntry?.indexSource || "title-url-only";
            cachedAt = chunkEntry?.cachedAt || null;
          } else {
            const resolved = await readActiveTabWithOcrFallback(
              tab,
              9000,
              onStatus,
            );
            sourceText = resolved.text;
            sourceKind = resolved.source;
          }

          if (!sourceText.trim()) {
            digests.push({
              tabId: tab.tabId,
              title: truncate(tab.title, 90),
              url: truncate(tab.url, 150),
              isInactive: tab.isInactive,
              status:
                tab.isInactive ?
                  `INACTIVE (discarded — no cached text available)`
                : "empty",
              digest: "",
            });
            continue;
          }

          try {
            const sumRes = await runDedicatedTask({
              task: "summarize",
              text: sourceText,
              contextNote: `Webpage title: ${tab.title}${query ? ` | Focus: ${query}` : ""}`,
              summaryType: "key-points",
              summaryPreference: "auto",
              length: targetIds.length > 2 ? "short" : "medium",
              allowDownload: false,
              signal,
              onStatus,
            });
            producedCount++;
            digests.push({
              tabId: tab.tabId,
              title: truncate(tab.title, 90),
              url: truncate(tab.url, 150),
              isInactive: tab.isInactive,
              status:
                tab.isInactive ?
                  `INACTIVE (discarded — source: ${sourceKind}${cachedAt ? `, cached ${cachedAt}` : ""})`
                : tab.active ? "active"
                : "loaded-background",
              source: sourceKind,
              bridgedFromSv: Boolean(sumRes.bridgedFromSv),
              digest: sumRes.text || "",
            });
          } catch (err) {
            digests.push({
              tabId: tab.tabId,
              title: truncate(tab.title, 90),
              url: truncate(tab.url, 150),
              isInactive: tab.isInactive,
              source: sourceKind,
              error: err?.message || String(err),
              digest: truncate(sourceText, 600),
            });
          }
        }

        return makeToolResult({
          ok: true,
          found: producedCount > 0,
          summary: `${producedCount}/${digests.length} tab digest(s) (0 Gemma tokens)`,
          data: { mode: "digest", tabs: digests },
        });
      }

      // mode === "raw" (strictly bounded opt-in to protect the 9,216-token context window)
      const totalBudget = 4800;
      const perTabCap = Math.max(
        800,
        Math.floor(totalBudget / Math.max(1, targetIds.length)),
      );
      const rawTabs = await readMultipleTabs(targetIds, {
        maxCharsPerTab: perTabCap,
      });

      const items = [];
      let totalChars = 0;

      for (const tab of rawTabs) {
        if (tab.missing || tab.restricted || tab.isInactive) {
          items.push({
            tabId: tab.tabId,
            title: truncate(tab.title, 90),
            url: truncate(tab.url, 150),
            isInactive: tab.isInactive,
            status:
              tab.missing ? "missing"
              : tab.restricted ? "restricted"
              : "INACTIVE (discarded — use mode='chunks' or mode='digest' for cached text, or focus to reload)",
            text: "",
          });
          continue;
        }

        const resolved = await readActiveTabWithOcrFallback(
          tab,
          perTabCap,
          onStatus,
        );
        totalChars += resolved.text.length;
        items.push({
          tabId: tab.tabId,
          title: truncate(tab.title, 90),
          url: truncate(tab.url, 150),
          isInactive: false,
          source: resolved.source,
          charCount: resolved.text.length,
          truncated: resolved.text.length >= perTabCap,
          text: resolved.text,
        });
      }

      return makeToolResult({
        ok: true,
        found: totalChars > 0,
        summary: `${totalChars} chars raw across ${items.length} tab(s)`,
        data: { mode: "raw", perTabCap, tabs: items },
      });
    }

    case "list_tabs": {
      const currentWindowOnly = args.currentWindowOnly !== false;
      const includeWebMcp = Boolean(args.includeWebMcp);

      const tabData = await listTabsAndGroups({
        currentWindowOnly,
        query: args.query || "",
        limit: 35,
      });

      let webMcpScan = null;
      if (includeWebMcp) {
        webMcpScan = await discoverAllWebMcpTabs({ currentWindowOnly });
        const byTabId = new Map(
          webMcpScan.tabsWithTools.map((entry) => [entry.tabId, entry.tools]),
        );
        for (const tab of tabData.tabs) {
          const tools = byTabId.get(tab.id);
          if (tools?.length) {
            tab.webMcpTools = tools;
          }
        }
      }

      const webMcpSummary =
        webMcpScan ?
          `, ${webMcpScan.tabsWithTools.length} tab(s) with WebMCP`
        : "";

      return makeToolResult({
        ok: true,
        found: tabData.totalMatched > 0,
        summary: `${tabData.totalMatched} tab(s)${tabData.groups.length ? `, ${tabData.groups.length} group(s)` : ""}${webMcpSummary}`,
        data: {
          ...tabData,
          ...(webMcpScan ? { webMcp: webMcpScan } : {}),
        },
      });
    }

    case "manage_tabs": {
      const action = String(args.action || "").trim();

      if (action === "open") {
        const opened = await openTab(args.url);
        return makeToolResult({
          ok: true,
          found: true,
          summary: `opened ${opened.hostname}`,
          data: opened,
        });
      }

      if (action === "bookmark") {
        const created = await createBookmark({
          title: args.title || "",
          url: args.url || "",
        });
        return makeToolResult({
          ok: true,
          found: true,
          summary: `bookmarked "${truncate(created.title, 36)}"`,
          data: created,
        });
      }

      if (action === "close_duplicates") {
        const toClose = await findExactDuplicateTabs({
          currentWindowOnly: true,
        });

        if (!toClose.length) {
          return makeToolResult({
            ok: true,
            found: false,
            summary: "no duplicate tabs found",
            data: { closedCount: 0, message: "No duplicate tabs found." },
          });
        }

        if (typeof confirmAction !== "function") {
          return makeToolResult({
            ok: false,
            found: true,
            summary: "confirmation handler missing",
            data: { cancelled: true, closedCount: 0 },
          });
        }

        const approved = await confirmAction(
          `Close ${toClose.length} duplicate tab(s)?`,
          toClose.map((t) => truncate(t.title || t.url, 70)),
        );
        if (!approved) {
          return makeToolResult({
            ok: true,
            found: false,
            summary: "cancelled by user",
            data: { cancelled: true, closedCount: 0 },
          });
        }

        const closed = await closeTabs(toClose.map((t) => t.id));
        return makeToolResult({
          ok: true,
          found: closed.closedCount > 0,
          summary: `closed ${closed.closedCount} duplicate(s)`,
          data: closed,
        });
      }

      const ids = normalizeIds(args.tabIds);
      if (!ids.length) {
        return makeToolResult({
          ok: false,
          found: false,
          summary: `missing tabIds for ${action}`,
          data: { error: `Missing valid 'tabIds' for action='${action}'.` },
        });
      }

      if (action === "focus") {
        const focused = await focusTab(ids[0]);
        return makeToolResult({
          ok: true,
          found: true,
          summary: `focused "${truncate(focused.title, 34)}"${focused.wasInactive ? " (reloading)" : ""}`,
          data: focused,
        });
      }

      if (action === "pin" || action === "unpin") {
        const updated = await setTabsPinned(ids, action === "pin");
        return makeToolResult({
          ok: true,
          found: updated.updatedCount > 0,
          summary: `${updated.pinned ? "pinned" : "unpinned"} ${updated.updatedCount} tab(s)`,
          data: updated,
        });
      }

      if (action === "group" || action === "ungroup") {
        const grouped = await groupTabs(ids, {
          title: args.title,
          color: args.color,
          collapsed: args.collapsed,
          ungroup: action === "ungroup",
        });
        const label =
          action === "ungroup" ?
            `ungrouped ${grouped.ungroupedCount} tab(s)`
          : `grouped ${grouped.tabCount} tab(s)${grouped.title ? ` as "${grouped.title}"` : ""}`;
        return makeToolResult({
          ok: true,
          found: true,
          summary: label,
          data: grouped,
        });
      }

      if (action === "close") {
        const validTabs = await resolveExistingTabs(ids);
        if (!validTabs.length) {
          return makeToolResult({
            ok: false,
            found: false,
            summary: "no matching tabs to close",
            data: { closedCount: 0, error: "None of the provided tabIds exist." },
          });
        }

        if (typeof confirmAction !== "function") {
          return makeToolResult({
            ok: false,
            found: true,
            summary: "confirmation handler missing",
            data: { cancelled: true, closedCount: 0 },
          });
        }

        const approved = await confirmAction(
          `Close ${validTabs.length} tab(s)?`,
          validTabs.map((t) => truncate(t.title || t.url, 70)),
        );
        if (!approved) {
          return makeToolResult({
            ok: true,
            found: false,
            summary: "cancelled by user",
            data: { cancelled: true, closedCount: 0 },
          });
        }

        const closed = await closeTabs(validTabs.map((t) => t.id));
        return makeToolResult({
          ok: true,
          found: closed.closedCount > 0,
          summary: `closed ${closed.closedCount} tab(s)`,
          data: closed,
        });
      }

      return makeToolResult({
        ok: false,
        found: false,
        summary: `unsupported action "${action}"`,
        data: { error: `Unsupported manage_tabs action: ${action}` },
      });
    }

    case "organize_tabs": {
      const mode = String(args.mode || "cluster_preview").trim();

      if (mode === "cluster_preview") {
        const currentWindowOnly = args.currentWindowOnly !== false;
        const clustered = await clusterOpenTabs({
          currentWindowOnly,
          threshold: CLUSTER_SIMILARITY_THRESHOLD,
        });

        const plannedClusters = [];
        for (let i = 0; i < clustered.clusters.length; i++) {
          const cluster = clustered.clusters[i];
          const titlesText = cluster.tabs
            .map((t) => `- ${t.title} (${t.url})`)
            .join("\n");
          const suggestedTitle = await generateShortHeadline(titlesText, {
            fallback: `Group ${i + 1}`,
            signal,
          });
          const suggestedColor =
            GROUP_COLOR_PALETTE[i % GROUP_COLOR_PALETTE.length];

          plannedClusters.push({
            suggestedTitle,
            suggestedColor,
            avgSimilarity: cluster.avgSimilarity,
            tabIds: cluster.tabs.map((t) => t.tabId),
            tabs: cluster.tabs.map((t) => ({
              tabId: t.tabId,
              title: t.title,
              url: truncate(t.url, 130),
              isInactive: t.isInactive,
            })),
          });
        }

        return makeToolResult({
          ok: true,
          found: plannedClusters.length > 0,
          summary:
            plannedClusters.length ?
              `${plannedClusters.length} cluster(s) from ${clustered.analyzedTabs} tab(s) (0 Gemma tokens)`
            : `no clusters >= ${CLUSTER_SIMILARITY_THRESHOLD} across ${clustered.analyzedTabs} tab(s)`,
          data: {
            mode: "cluster_preview",
            threshold: clustered.threshold,
            analyzedTabs: clustered.analyzedTabs,
            clusters: plannedClusters,
            unclusteredCount: clustered.unclustered.length,
            nextStep:
              plannedClusters.length ?
                "Show this preview plan to the user; call manage_tabs(action='group', tabIds, title, color) for each group they approve."
              : "Tabs appear distinct enough that no semantic groups were suggested.",
          },
        });
      }

      if (mode === "find_semantic_duplicates") {
        const currentWindowOnly = Boolean(args.currentWindowOnly);
        const dupes = await findSemanticDuplicateTabs({
          currentWindowOnly,
          threshold: DUPLICATE_SIMILARITY_THRESHOLD,
          verifyWithDecisionModel: true,
        });

        return makeToolResult({
          ok: true,
          found: dupes.pairs.length > 0,
          summary:
            dupes.pairs.length ?
              `${dupes.pairs.length} near-duplicate pair(s) (${dupes.verifiedByDecisionModel ? "DecisionModel verified" : "cosine"})`
            : `0 near-duplicates across ${dupes.analyzedTabs} tab(s)`,
          data: {
            mode: "find_semantic_duplicates",
            ...dupes,
            nextStep:
              dupes.pairs.length ?
                "Present these near-duplicate pairs to the user; call manage_tabs(action='close', tabIds) only for tabs they confirm."
              : "No semantic near-duplicates found.",
          },
        });
      }

      return makeToolResult({
        ok: false,
        found: false,
        summary: `unsupported organize_tabs mode "${mode}"`,
        data: { error: `Unsupported organize_tabs mode: ${mode}` },
      });
    }

    case "invoke_webmcp": {
      const toolName = String(args.toolName || "").trim();
      if (!toolName) {
        return makeToolResult({
          ok: false,
          found: false,
          summary: "missing toolName",
          data: { error: "Missing 'toolName' for invoke_webmcp." },
        });
      }

      let targetTabId = Number.isInteger(Number(args.tabId)) ?
          Number(args.tabId)
        : null;
      if (!targetTabId) {
        const active = await getActiveTabInfo();
        targetTabId = active?.id ?? null;
      }

      if (!targetTabId) {
        return makeToolResult({
          ok: false,
          found: false,
          summary: "no target tab",
          data: { error: "No target tab available for invoke_webmcp." },
        });
      }

      const scan = await discoverWebMcpTools(targetTabId);
      if (scan.restricted) {
        return makeToolResult({
          ok: false,
          found: false,
          summary: "restricted tab",
          data: { error: `Tab ${targetTabId} is a restricted URL.` },
        });
      }
      if (scan.inactive) {
        return makeToolResult({
          ok: false,
          found: false,
          summary: "target tab inactive",
          data: {
            isInactive: true,
            error: `Tab ${targetTabId} is inactive/discarded. Focus it first to reload before invoking "${toolName}".`,
          },
        });
      }

      const matchedTool = (scan.tools || []).find(
        (t) => !t.annotations?.debugging && t.name === toolName,
      );

      if (!matchedTool) {
        const available = (scan.tools || [])
          .filter((t) => !t.annotations?.debugging)
          .map((t) => t.name);
        return makeToolResult({
          ok: false,
          found: false,
          summary: `tool "${toolName}" not found on tab ${targetTabId}`,
          data: {
            tabId: targetTabId,
            requestedTool: toolName,
            availableTools: available,
            error: `WebMCP tool "${toolName}" is not registered on tab ${targetTabId}.`,
          },
        });
      }

      const execRes = await executeWebMcpTool(
        targetTabId,
        matchedTool,
        args.args || {},
        { confirmAction },
      );

      return {
        ...makeToolResult({
          ok: execRes.ok,
          found: execRes.found,
          summary: execRes.summary,
          data: execRes.data,
        }),
        modelText:
          execRes.spotlighted ?
            execRes.text
          : JSON.stringify({
              ok: execRes.ok,
              found: execRes.found,
              cancelled: Boolean(execRes.cancelled),
              summary: execRes.summary,
              data: execRes.data,
            }),
      };
    }

    default:
      return makeToolResult({
        ok: false,
        found: false,
        summary: `unknown tool "${name}"`,
        data: { error: `Unknown tool: ${name}` },
      });
    }
  } catch (err) {
    const message = err?.message || String(err);
    return makeToolResult({
      ok: false,
      found: false,
      summary: truncate(message, 120),
      data: { error: message },
    });
  }
}

// ---------- Clean Built-In AI Capabilities Report (No SpeechRecognition, No Summarizer speed) ----------

async function safeProbe(fn) {
  try {
    const res = await fn();
    return String(res ?? "unknown");
  } catch (err) {
    return `error (${err?.name || "Error"})`;
  }
}

export async function buildCapabilitiesReport({
  activeTabWebMcp = null,
  sessionInfo = null,
} = {}) {
  const chromeMatch = navigator.userAgent.match(/Chrome\/([\d.]+)/);
  const chromeVersion = chromeMatch ? chromeMatch[1] : "unknown";
  const LM = globalThis.LanguageModel;

  const [
    lmText,
    lmImage,
    lmAudio,
    lmTools,
    lmMtp,
    sumAuto,
    sumCap,
    rwEn,
    wrEn,
    prEn,
    embedder,
    decision,
    trEnSv,
    trSvEn,
    langDet,
  ] = await Promise.all([
    LM ?
      safeProbe(() =>
        LM.availability({
          expectedInputs: [{ type: "text", languages: ["en"] }],
          expectedOutputs: [{ type: "text", languages: ["en"] }],
        }),
      )
    : "missing",
    LM ?
      safeProbe(() =>
        LM.availability({
          expectedInputs: [{ type: "text" }, { type: "image" }],
          expectedOutputs: [{ type: "text", languages: ["en"] }],
        }),
      )
    : "missing",
    LM ?
      safeProbe(() =>
        LM.availability({
          expectedInputs: [{ type: "text" }, { type: "audio" }],
          expectedOutputs: [{ type: "text", languages: ["en"] }],
        }),
      )
    : "missing",
    LM ?
      safeProbe(() =>
        LM.availability({
          expectedInputs: [{ type: "text" }, { type: "tool-response" }],
          expectedOutputs: [
            { type: "text", languages: ["en"] },
            { type: "tool-call" },
          ],
        }),
      )
    : "missing",
    LM ?
      safeProbe(() =>
        LM.availability({
          samplingMode: "most-predictable",
          expectedInputs: [{ type: "text", languages: ["en"] }],
          expectedOutputs: [{ type: "text", languages: ["en"] }],
        }),
      )
    : "missing",
    globalThis.Summarizer ?
      safeProbe(() =>
        Summarizer.availability({
          type: "key-points",
          format: "markdown",
          length: "medium",
          preference: "auto",
          expectedInputLanguages: ["en"],
          outputLanguage: "en",
        }),
      )
    : "missing",
    globalThis.Summarizer ?
      safeProbe(() =>
        Summarizer.availability({
          type: "key-points",
          format: "markdown",
          length: "medium",
          preference: "capability",
          expectedInputLanguages: ["en"],
          outputLanguage: "en",
        }),
      )
    : "missing",
    globalThis.Rewriter ?
      safeProbe(() =>
        Rewriter.availability({
          expectedInputLanguages: ["en"],
          outputLanguage: "en",
        }),
      )
    : "missing",
    globalThis.Writer ?
      safeProbe(() =>
        Writer.availability({
          expectedInputLanguages: ["en"],
          outputLanguage: "en",
        }),
      )
    : "missing",
    globalThis.Proofreader ?
      safeProbe(() =>
        Proofreader.availability({ expectedInputLanguages: ["en"] }),
      )
    : "missing",
    getSemanticEmbedderAvailability({
      embeddingSpace: DEFAULT_EMBEDDING_SPACE,
    }),
    globalThis.DecisionModel ?
      typeof DecisionModel.availability === "function" ?
        safeProbe(() =>
          DecisionModel.availability({
            expectedInputs: [{ type: "text", languages: ["en"] }],
            questions: [
              { id: "probe", type: "boolean", prompt: "Is this valid?" },
            ],
          }),
        )
      : "present (no availability())"
    : "missing",
    getTranslatorAvailability("en", "sv"),
    getTranslatorAvailability("sv", "en"),
    globalThis.LanguageDetector ?
      safeProbe(() =>
        LanguageDetector.availability({ expectedInputLanguages: ["en", "sv"] }),
      )
    : "missing",
  ]);

  const textDetectorStatus = isTextDetectorSupported() ? "present" : "missing";

  const webMcpStatus =
    activeTabWebMcp?.restricted ?
      "active tab restricted (open an https:// tab to check)"
    : activeTabWebMcp?.supported ?
      `supported (${(activeTabWebMcp.tools || []).filter((t) => !t.annotations?.debugging).length} tool(s) on active tab)`
    : "not detected on active tab";

  const sessionLine =
    sessionInfo?.initialized ?
      `samplingMode=\`${sessionInfo.samplingMode ?? "n/a"}\`, quota=\`${sessionInfo.quota?.inputUsage ?? 0}/${sessionInfo.quota?.inputQuota ?? "?"}\` (${sessionInfo.quota?.percent ?? 0}%)${sessionInfo.compacted ? " · compacted" : ""}`
    : "not initialized yet";

  return [
    `### Built-in AI Capabilities Report`,
    `Chrome \`${chromeVersion}\` · ${formatDateTime()}`,
    ``,
    `**Prompt API (\`LanguageModel\`)**`,
    `- Text (EN): \`${lmText}\` · Image: \`${lmImage}\` · Audio: \`${lmAudio}\``,
    `- Tool Use: \`${lmTools}\` · MTP \`most-predictable\`: \`${lmMtp}\``,
    `- Active session: ${sessionLine}`,
    ``,
    `**Dedicated Task APIs (EN + silent SV↔EN bridge)**`,
    `- \`Summarizer\`: auto \`${sumAuto}\` · capability \`${sumCap}\``,
    `- \`Rewriter\`: \`${rwEn}\` · \`Writer\`: \`${wrEn}\` · \`Proofreader\`: \`${prEn}\``,
    ``,
    `**Embeddings, Decisions & Language**`,
    `- \`SemanticEmbedder\` (\`${DEFAULT_EMBEDDING_SPACE}\`): \`${embedder}\``,
    `- \`DecisionModel\`: \`${decision}\``,
    `- \`Translator\`: EN→SV \`${trEnSv}\` · SV→EN \`${trSvEn}\``,
    `- \`LanguageDetector\`: \`${langDet}\``,
    ``,
    `**OCR & WebMCP**`,
    `- \`TextDetector\` (OCR): \`${textDetectorStatus}\``,
    `- \`document.modelContext\` (WebMCP): ${webMcpStatus}`,
  ].join("\n");
}
