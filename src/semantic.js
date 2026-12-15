// Local semantic engine:
// - SemanticEmbedder serialized queue + safe availability({ embeddingSpace })
// - Strict open-tabs-only IndexedDB cache sync (prunes closed/navigated tabs)
// - Passive/bulk tab indexing storing chunks, normalized centroids, AND WebMCP tool descriptions
// - Heuristic rerank ((max-clipped cosine + title/URL bonus) over top candidates)
// - Multi-tab semantic chunk retrieval for Map-Reduce read_tabs
// - 0-token cosine tab clustering (>= 0.72) & near-duplicate detection (>= 0.88 cosine)
// Strictly DOM-free; imports core.js, tabs.js, bridge.js, webmcp.js.

import {
  canonicalizeUrl,
  chunkText,
  CLUSTER_SIMILARITY_THRESHOLD,
  clusterByCosine,
  computeCentroid,
  computeTitleUrlBonus,
  DEFAULT_EMBEDDING_SPACE,
  dotProduct,
  DUPLICATE_SIMILARITY_THRESHOLD,
  findSimilarPairs,
  formatDateTime,
  FRESH_CACHE_MS,
  GROUP_COLOR_PALETTE,
  isRestrictedUrl,
  MAX_CACHED_PAGES,
  MAX_CHUNK_CHARS,
  normalizeIds,
  normalizeVector,
  sanitizeQuery,
  toFloat32Array,
  truncate,
} from "./core.js";
import {
  findExactDuplicateTabs,
  getTabById,
  getTabTextById,
  isTabInactive,
} from "./tabs.js";
import { discoverWebMcpTools, summarizeWebMcpTools } from "./webmcp.js";
import { generateShortHeadline } from "./writing.js";

const DB_NAME = "gemma-tab-index";
const DB_VERSION = 1;
const STORE_NAME = "pages";

let dbPromise = null;
let embedderPromise = null;
let activeEmbeddingSpace = DEFAULT_EMBEDDING_SPACE;
let embedQueue = Promise.resolve();
let loggedEmbedderInfo = false;

// ---------- Private IndexedDB Store (`pages` with single-tx LRU pruning) ----------

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function transactionComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () =>
      reject(tx.error || new Error("IndexedDB transaction aborted."));
  });
}

function openPageDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "url" });
          store.createIndex("lastAccessedAt", "lastAccessedAt", {
            unique: false,
          });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
  }
  return dbPromise;
}

function prunePagesLruIfNeeded(db, maxPages = MAX_CACHED_PAGES) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const countReq = store.count();

    countReq.onsuccess = () => {
      const total = countReq.result || 0;
      if (total <= maxPages) return;

      let toDelete = total - maxPages;
      const index = store.index("lastAccessedAt");
      const cursorReq = index.openCursor();
      cursorReq.onsuccess = (event) => {
        const cursor = event.target.result;
        if (!cursor || toDelete <= 0) return;
        store.delete(cursor.primaryKey);
        toDelete--;
        cursor.continue();
      };
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function getCachedPage(url, { touch = false } = {}) {
  if (!url) return null;
  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, touch ? "readwrite" : "readonly");
  const store = tx.objectStore(STORE_NAME);
  const record = await idbRequest(store.get(url));
  if (record && touch) {
    record.lastAccessedAt = Date.now();
    store.put(record);
  }
  await transactionComplete(tx);
  return record || null;
}

async function putCachedPage(record) {
  if (!record?.url) {
    throw new Error("putCachedPage requires a record with a 'url' key.");
  }
  const now = Date.now();
  const normalized = {
    ...record,
    indexedAt: record.indexedAt || now,
    lastAccessedAt: now,
  };
  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).put(normalized);
  await transactionComplete(tx);
  await prunePagesLruIfNeeded(db);
}

async function deleteCachedPages(urls = []) {
  if (!urls.length) return;
  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, "readwrite");
  const store = tx.objectStore(STORE_NAME);
  for (const url of urls) {
    if (url) store.delete(url);
  }
  await transactionComplete(tx);
}

async function getAllCachedPages() {
  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, "readonly");
  return idbRequest(tx.objectStore(STORE_NAME).getAll());
}

async function getCachedPageCount() {
  try {
    const db = await openPageDb();
    const tx = db.transaction(STORE_NAME, "readonly");
    return await idbRequest(tx.objectStore(STORE_NAME).count());
  } catch {
    return 0;
  }
}

// ---------- Safe Availability & Session Management ----------

async function getEmbedder() {
  if (typeof SemanticEmbedder === "undefined") {
    throw new Error(
      "SemanticEmbedder API is not available. Check chrome://flags/#semantic-embedder-api.",
    );
  }

  if (!embedderPromise) {
    embedderPromise = (async () => {
      let instance;
      try {
        instance = await SemanticEmbedder.create({
          embeddingSpace: DEFAULT_EMBEDDING_SPACE,
        });
      } catch (err) {
        console.warn(
          "[Semantic] Retrying SemanticEmbedder.create() without explicit embeddingSpace:",
          err,
        );
        instance = await SemanticEmbedder.create();
      }
      if (instance.embeddingSpace) {
        activeEmbeddingSpace = instance.embeddingSpace;
      }
      return instance;
    })().catch((err) => {
      embedderPromise = null;
      throw err;
    });
  }

  return embedderPromise;
}

async function resetEmbedder() {
  if (!embedderPromise) return;
  const pending = embedderPromise;
  embedderPromise = null;
  try {
    const embedder = await pending;
    embedder?.destroy?.();
  } catch {
    // Ignore cleanup errors
  }
}

async function runSerialized(fn) {
  const prev = embedQueue;
  const { promise, resolve: release } = Promise.withResolvers();
  embedQueue = promise;
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function embedSingle(text, taskType = "retrieval-document") {
  return runSerialized(async () => {
    const safeText = String(text || "").slice(0, MAX_CHUNK_CHARS);
    const embedder = await getEmbedder();

    try {
      let result;
      try {
        result = await embedder.embed(safeText, { taskType });
      } catch (optErr) {
        if (optErr?.name === "TypeError") {
          result = await embedder.embed(safeText);
        } else {
          throw optErr;
        }
      }

      const space = result?.metadata?.embeddingSpace || embedder.embeddingSpace;
      if (space) activeEmbeddingSpace = space;

      if (!loggedEmbedderInfo) {
        loggedEmbedderInfo = true;
        console.log("[SemanticEmbedder ready]", {
          embeddingSpace: activeEmbeddingSpace,
          dims: result?.embeddings?.[0]?.values?.length,
          metadata: result?.metadata,
        });
      }

      const raw = result?.embeddings?.[0]?.values;
      if (!raw?.length) throw new Error("Empty embedding returned.");
      return normalizeVector(raw);
    } catch (err) {
      resetEmbedder();
      throw err;
    }
  });
}

// ---------- Open-Tabs-Only IndexedDB Cache Sync ----------

export async function syncCacheWithOpenTabs() {
  try {
    const openTabs = await chrome.tabs.query({});
    const openUrls = new Set();
    for (const tab of openTabs) {
      if (tab?.url && !isRestrictedUrl(tab.url)) {
        openUrls.add(canonicalizeUrl(tab.url));
      }
    }

    const cachedPages = await getAllCachedPages();
    const staleUrls = [];

    for (const page of cachedPages) {
      if (!page?.url || !openUrls.has(page.url)) {
        if (page?.url) staleUrls.push(page.url);
      }
    }

    if (staleUrls.length) {
      await deleteCachedPages(staleUrls);
    }

    const remainingCount = cachedPages.length - staleUrls.length;
    return {
      openTabCount: openUrls.size,
      removedCount: staleUrls.length,
      remainingCount: Math.max(0, remainingCount),
    };
  } catch (err) {
    console.warn("[Semantic] Open-tab cache prune failed:", err);
    return { openTabCount: 0, removedCount: 0, remainingCount: 0 };
  }
}

export async function getIndexStats() {
  const count = await getCachedPageCount();
  return { count, embeddingSpace: activeEmbeddingSpace };
}

// ---------- Tab Indexing (Chunks + Centroid + WebMCP Tool Descriptions) ----------

function buildWebMcpChunkText(title, url, toolSummaries) {
  if (!toolSummaries?.length) return "";
  const lines = toolSummaries.map((t) => {
    const mode = t.consequential
      ? "consequential"
      : t.readOnly
        ? "read-only"
        : "mutating";
    return `- ${t.name} (${mode}): ${t.description || t.title || "WebMCP page tool"}`;
  });
  return `WebMCP tools on "${truncate(title || url, 80)}":\n${lines.join("\n")}`.slice(
    0,
    MAX_CHUNK_CHARS,
  );
}

function getRecordCentroid(record) {
  if (record?.centroid) {
    const existing = toFloat32Array(record.centroid);
    if (existing?.length) return normalizeVector(existing);
  }
  const pageVectors = (record?.chunks || [])
    .filter((c) => c.kind !== "webmcp")
    .map((c) => c.vector);
  const vectors = pageVectors.length
    ? pageVectors
    : (record?.chunks || []).map((c) => c.vector);
  return computeCentroid(vectors);
}

async function indexLiveTab(tab, { force = false, webMcpScan = null } = {}) {
  if (!tab?.id || isRestrictedUrl(tab.url) || isTabInactive(tab)) {
    return null;
  }

  const url = canonicalizeUrl(tab.url);
  const existing = await getCachedPage(url);

  if (
    !force &&
    existing &&
    existing.embeddingSpace === activeEmbeddingSpace &&
    existing.chunks?.length &&
    existing.centroid &&
    Array.isArray(existing.webMcpTools) &&
    Date.now() - existing.indexedAt < FRESH_CACHE_MS
  ) {
    if (!webMcpScan || webMcpScan.scanFailed) {
      return { record: existing, fromCache: true };
    }
    const webMcpTools = summarizeWebMcpTools(webMcpScan.tools);
    if (JSON.stringify(webMcpTools) === JSON.stringify(existing.webMcpTools)) {
      return { record: existing, fromCache: true };
    }
    const chunks = existing.chunks.filter((chunk) => chunk.kind !== "webmcp");
    const previous = existing.chunks.find((chunk) => chunk.kind === "webmcp");
    const text = buildWebMcpChunkText(existing.title, url, webMcpTools);
    if (text) {
      try {
        const vector =
          previous?.text === text
            ? previous.vector
            : await embedSingle(text, "retrieval-document");
        chunks.push({ text, vector, kind: "webmcp" });
      } catch {
        return { record: existing, fromCache: true };
      }
    }
    if (chunks.length) {
      const record = { ...existing, chunks, webMcpTools };
      await putCachedPage(record);
      return { record, fromCache: true };
    }
  }

  const [pageText, scan] = await Promise.all([
    getTabTextById(tab.id, 10000),
    webMcpScan ??
      discoverWebMcpTools(tab.id, tab, { fresh: false }).catch(() => ({
        tools: [],
      })),
  ]);

  const webMcpTools =
    scan?.scanFailed && existing
      ? (existing.webMcpTools ?? [])
      : summarizeWebMcpTools(scan?.tools);
  const rawChunks = pageText
    ? chunkText(pageText, tab.title)
    : [`Title: ${tab.title || "(untitled)"}\nURL: ${url}`];

  const chunks = [];
  for (const text of rawChunks) {
    try {
      const vector = await embedSingle(text, "retrieval-document");
      chunks.push({ text, vector, kind: "page" });
    } catch {
      // Skip individual chunk if embedder rejects it
    }
  }

  const webMcpChunkText = buildWebMcpChunkText(tab.title, url, webMcpTools);
  if (webMcpChunkText) {
    try {
      const vector = await embedSingle(webMcpChunkText, "retrieval-document");
      chunks.push({ text: webMcpChunkText, vector, kind: "webmcp" });
    } catch {
      // Non-fatal if WebMCP chunk embedding fails
    }
  }

  if (!chunks.length) return null;

  const pageVectors = chunks
    .filter((c) => c.kind === "page")
    .map((c) => c.vector);
  const centroid = computeCentroid(
    pageVectors.length ? pageVectors : chunks.map((c) => c.vector),
  );

  const record = {
    url,
    title: tab.title || "(untitled)",
    embeddingSpace: activeEmbeddingSpace,
    indexedAt: Date.now(),
    lastAccessedAt: Date.now(),
    hasBodyText: Boolean(pageText),
    chunks,
    centroid,
    webMcpTools,
  };

  await putCachedPage(record);
  return { record, fromCache: false };
}

export async function snapshotTabById(tabId, { force = false } = {}) {
  const tab = await getTabById(tabId);
  if (!tab) return null;
  return indexLiveTab(tab, { force });
}

export async function indexAllOpenTabs({
  currentWindowOnly = false,
  force = false,
  onProgress = null,
  webMcpScans = null,
} = {}) {
  await getEmbedder();
  const pruned = await syncCacheWithOpenTabs();

  const tabs = await chrome.tabs.query(
    currentWindowOnly ? { currentWindow: true } : {},
  );

  let indexed = 0;
  let reusedCache = 0;
  let inactiveWithCache = 0;
  let inactiveUncached = 0;
  let skipped = 0;

  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (!tab?.url || isRestrictedUrl(tab.url)) {
      skipped++;
      continue;
    }

    const url = canonicalizeUrl(tab.url);
    if (isTabInactive(tab)) {
      const cached = await getCachedPage(url);
      if (
        cached &&
        cached.embeddingSpace === activeEmbeddingSpace &&
        cached.chunks?.length
      ) {
        inactiveWithCache++;
      } else {
        inactiveUncached++;
      }
      continue;
    }

    onProgress?.(
      `Indexing tab ${i + 1}/${tabs.length}: ${truncate(tab.title || url, 32)}`,
    );
    const scan = webMcpScans?.get(tab.id);
    const webMcpScan = scan?.tabUrl === tab.url ? scan : null;
    const result = await indexLiveTab(tab, { force, webMcpScan });
    if (!result) {
      skipped++;
    } else if (result.fromCache) {
      reusedCache++;
    } else {
      indexed++;
    }
  }

  const stats = await getIndexStats();
  return {
    totalOpenTabs: tabs.length,
    newlyIndexed: indexed,
    reusedCache,
    inactiveWithCache,
    inactiveUncached,
    prunedStale: pruned.removedCount,
    skipped,
    totalCachedUrls: stats.count,
    embeddingSpace: stats.embeddingSpace,
  };
}

// ---------- Shared Tab Vector Loader (Live + Pre-Discard Cache + Title Fallback) ----------

function formatResolvedTabData(cached, inactive) {
  return {
    url: cached.url,
    inactive,
    indexSource: inactive ? "cached-before-discard" : "live-cached",
    cachedAt: formatDateTime(cached.indexedAt),
    chunks: cached.chunks,
    centroid: getRecordCentroid(cached),
    webMcpTools: cached.webMcpTools || [],
  };
}

function isUsableCache(cached) {
  return Boolean(
    cached &&
    cached.embeddingSpace === activeEmbeddingSpace &&
    cached.chunks?.length,
  );
}

async function resolveTabIndexData(tab, { cacheOnly = false } = {}) {
  const url = canonicalizeUrl(tab.url);
  const inactive = isTabInactive(tab);

  if (cacheOnly) {
    const cached = await getCachedPage(url);
    return isUsableCache(cached)
      ? formatResolvedTabData(cached, inactive)
      : null;
  }

  if (inactive) {
    const cached = await getCachedPage(url, { touch: true });
    if (isUsableCache(cached)) {
      return formatResolvedTabData(cached, true);
    }

    const metaText = `Title: ${tab.title || "(untitled)"}\nURL: ${url}`;
    const vec = await embedSingle(metaText, "retrieval-document");
    return {
      url,
      inactive: true,
      indexSource: "title-url-only",
      cachedAt: null,
      chunks: [{ text: metaText, vector: vec, kind: "page" }],
      centroid: vec,
      webMcpTools: [],
    };
  }

  const res = await indexLiveTab(tab, { force: false });
  if (!res?.record?.chunks?.length) return null;

  return {
    ...formatResolvedTabData(res.record, false),
    indexSource: res.fromCache ? "live-cached" : "live-fresh",
  };
}

// ---------- Semantic Search Across Open Tabs (Page Content + WebMCP Descriptions) ----------

export async function semanticSearchTabs({
  query,
  currentWindowOnly = false,
  limit = 5,
  cacheOnly = false,
  tabIds = null,
} = {}) {
  const cleanQuery = sanitizeQuery(query);
  if (!cleanQuery) {
    throw new Error("Missing 'query' for semantic search.");
  }

  const maxResults = Math.max(1, Math.min(10, Number(limit) || 5));
  const queryVec = await embedSingle(cleanQuery, "retrieval-query");

  let tabs = await chrome.tabs.query(
    currentWindowOnly ? { currentWindow: true } : {},
  );

  const filterIds = normalizeIds(tabIds);
  if (filterIds.length) {
    const allow = new Set(filterIds);
    tabs = tabs.filter((t) => allow.has(t.id));
  }

  const candidates = [];
  let liveIndexedCount = 0;
  let inactiveCachedCount = 0;
  let inactiveMetadataOnlyCount = 0;

  for (const tab of tabs) {
    if (!tab?.url || isRestrictedUrl(tab.url)) continue;

    let resolved = null;
    try {
      resolved = await resolveTabIndexData(tab, { cacheOnly });
    } catch {
      continue;
    }
    if (!resolved?.chunks?.length) continue;

    if (resolved.inactive) {
      if (resolved.indexSource === "cached-before-discard") {
        inactiveCachedCount++;
      } else {
        inactiveMetadataOnlyCount++;
      }
    } else {
      liveIndexedCount++;
    }

    let bestScore = -Infinity;
    let bestSnippet = "";
    let matchedKind = "page";

    for (const chunk of resolved.chunks) {
      const score = dotProduct(queryVec, chunk.vector);
      if (score > bestScore) {
        bestScore = score;
        bestSnippet = chunk.text;
        matchedKind = chunk.kind || "page";
      }
    }

    if (bestScore === -Infinity) continue;

    const webMcpToolNames = resolved.webMcpTools.map((t) => t.name);
    const titleUrlBonus = computeTitleUrlBonus(
      cleanQuery,
      `${tab.title || ""} ${webMcpToolNames.join(" ")}`,
      resolved.url,
    );

    candidates.push({
      tabId: tab.id,
      title: truncate(tab.title || "(untitled)", 90),
      url: truncate(resolved.url, 160),
      active: Boolean(tab.active),
      isInactive: resolved.inactive,
      indexSource: resolved.indexSource,
      cachedAt: resolved.cachedAt,
      matchedKind,
      webMcpToolNames,
      cosineScore: Number(bestScore.toFixed(3)),
      titleUrlBonus,
      preRank: bestScore + titleUrlBonus,
      snippet: truncate(bestSnippet, 420),
    });
  }

  candidates.sort((a, b) => b.preRank - a.preRank);

  const rerankPool = candidates.slice(0, Math.max(6, maxResults));
  for (const hit of rerankPool) {
    hit.rankScore = Number(
      (Math.max(0, hit.cosineScore || 0) + (hit.titleUrlBonus || 0)).toFixed(3),
    );
    hit.weakMatch = hit.rankScore < 0.34;
  }

  rerankPool.sort((a, b) => b.rankScore - a.rankScore);

  const results = rerankPool.slice(0, maxResults).map((hit) => ({
    tabId: hit.tabId,
    title: hit.title,
    url: hit.url,
    status: hit.isInactive
      ? `INACTIVE (discarded by Chrome — focusing reloads it; source: ${hit.indexSource}${hit.cachedAt ? `, cached ${hit.cachedAt}` : ""})`
      : hit.active
        ? "active"
        : "loaded-background",
    isInactive: hit.isInactive,
    matchedKind: hit.matchedKind,
    ...(hit.webMcpToolNames.length ? { webMcpTools: hit.webMcpToolNames } : {}),
    rankScore: hit.rankScore,
    cosineScore: hit.cosineScore,
    weakMatch: hit.weakMatch,
    snippet: hit.snippet,
  }));

  const hasStrongMatch = results.some(
    (r) => r.rankScore >= 0.42 || r.cosineScore >= 0.38,
  );

  return {
    query: cleanQuery,
    embeddingSpace: activeEmbeddingSpace,
    hasStrongMatch,
    searchedTabs: {
      live: liveIndexedCount,
      inactiveFromPreDiscardCache: inactiveCachedCount,
      inactiveTitleUrlOnly: inactiveMetadataOnlyCount,
    },
    results,
  };
}

// ---------- Multi-Tab Top Chunk Extraction (Map-Reduce for read_tabs) ----------

export async function getTabTopChunks({
  tabIds = [],
  query = "",
  maxChunksPerTab = 2,
} = {}) {
  const ids = normalizeIds(tabIds);
  if (!ids.length) return [];

  const cleanQuery = sanitizeQuery(query);
  const queryVec = cleanQuery
    ? await embedSingle(cleanQuery, "retrieval-query")
    : null;
  const cap = Math.max(1, Math.min(4, Number(maxChunksPerTab) || 2));

  const allTabs = await chrome.tabs.query({});
  const tabMap = new Map(allTabs.map((t) => [t.id, t]));

  const outputs = [];

  for (const id of ids) {
    const tab = tabMap.get(id);
    if (!tab) {
      outputs.push({ tabId: id, missing: true, chunks: [] });
      continue;
    }
    if (isRestrictedUrl(tab.url)) {
      outputs.push({
        tabId: tab.id,
        title: truncate(tab.title || "(restricted)", 90),
        url: tab.url || "",
        restricted: true,
        isInactive: false,
        chunks: [],
      });
      continue;
    }

    let resolved = null;
    try {
      resolved = await resolveTabIndexData(tab);
    } catch {
      resolved = null;
    }

    if (!resolved?.chunks?.length) {
      outputs.push({
        tabId: tab.id,
        title: truncate(tab.title || "(untitled)", 90),
        url: tab.url || "",
        restricted: false,
        isInactive: isTabInactive(tab),
        indexSource: "unavailable",
        chunks: [],
      });
      continue;
    }

    let scored;
    if (queryVec) {
      scored = resolved.chunks
        .map((c, idx) => ({
          idx,
          kind: c.kind || "page",
          text: c.text,
          cosineScore: Number(dotProduct(queryVec, c.vector).toFixed(3)),
        }))
        .sort((a, b) => b.cosineScore - a.cosineScore)
        .slice(0, cap);
    } else {
      scored = resolved.chunks
        .filter((c) => c.kind !== "webmcp")
        .slice(0, cap)
        .map((c, idx) => ({
          idx,
          kind: c.kind || "page",
          text: c.text,
          cosineScore: null,
        }));
    }

    const tabEntry = {
      tabId: tab.id,
      title: truncate(tab.title || "(untitled)", 90),
      url: truncate(resolved.url, 160),
      active: Boolean(tab.active),
      isInactive: resolved.inactive,
      indexSource: resolved.indexSource,
      cachedAt: resolved.cachedAt,
      webMcpToolNames: resolved.webMcpTools.map((t) => t.name),
      chunks: scored,
    };
    outputs.push(tabEntry);
  }

  return outputs;
}

// ---------- 0-Token Tab Clustering (>= 0.72) & Semantic Near-Duplicates (>= 0.88) ----------

async function loadTabCentroids({ currentWindowOnly = true } = {}) {
  const tabs = await chrome.tabs.query(
    currentWindowOnly ? { currentWindow: true } : {},
  );

  const items = [];
  let skippedRestricted = 0;

  for (const tab of tabs) {
    if (!tab?.url || isRestrictedUrl(tab.url)) {
      skippedRestricted++;
      continue;
    }

    let resolved = null;
    try {
      resolved = await resolveTabIndexData(tab);
    } catch {
      continue;
    }
    if (!resolved?.centroid) continue;

    const firstPageChunk =
      resolved.chunks.find((c) => c.kind !== "webmcp") || resolved.chunks[0];

    items.push({
      tabId: tab.id,
      windowId: tab.windowId,
      title: truncate(tab.title || "(untitled)", 90),
      url: resolved.url,
      active: Boolean(tab.active),
      pinned: Boolean(tab.pinned),
      groupId: tab.groupId ?? -1,
      isInactive: resolved.inactive,
      indexSource: resolved.indexSource,
      cachedAt: resolved.cachedAt,
      centroid: resolved.centroid,
      preview: truncate(firstPageChunk?.text || tab.title || resolved.url, 320),
    });
  }

  return { items, skippedRestricted };
}

export async function clusterOpenTabs({
  currentWindowOnly = true,
  threshold = CLUSTER_SIMILARITY_THRESHOLD,
} = {}) {
  const { items, skippedRestricted } = await loadTabCentroids({
    currentWindowOnly,
  });

  const { clusters, unclustered } = clusterByCosine(items, {
    threshold,
    getVector: (item) => item.centroid,
    minClusterSize: 2,
  });

  return {
    embeddingSpace: activeEmbeddingSpace,
    threshold,
    analyzedTabs: items.length,
    skippedRestricted,
    clusters: clusters.map((c) => ({
      avgSimilarity: c.avgSimilarity,
      tabs: c.items.map(({ centroid, ...rest }) => rest),
    })),
    unclustered: unclustered.map(({ centroid, ...rest }) => rest),
  };
}

export async function findSemanticDuplicateTabs({
  currentWindowOnly = false,
  threshold = DUPLICATE_SIMILARITY_THRESHOLD,
} = {}) {
  const { items, skippedRestricted } = await loadTabCentroids({
    currentWindowOnly,
  });

  const rawPairs = findSimilarPairs(items, {
    threshold,
    getVector: (item) => item.centroid,
  });

  const verifiedPairs = rawPairs.slice(0, 12).map((p) => ({
    similarity: p.similarity,
    exactCanonicalUrl: p.a.url === p.b.url,
    tabA: {
      tabId: p.a.tabId,
      title: p.a.title,
      url: truncate(p.a.url, 150),
      active: p.a.active,
      isInactive: p.a.isInactive,
    },
    tabB: {
      tabId: p.b.tabId,
      title: p.b.title,
      url: truncate(p.b.url, 150),
      active: p.b.active,
      isInactive: p.b.isInactive,
    },
  }));

  return {
    embeddingSpace: activeEmbeddingSpace,
    threshold,
    analyzedTabs: items.length,
    skippedRestricted,
    pairs: verifiedPairs,
  };
}

// ---------- Shared 0-Token Plans (single source for drawers.js + tools.js) ----------

// Cluster preview plan with 0-token Summarizer group names. Both the Workspace
// sheet auto-group and organize_tabs/cluster_preview consume this — previously
// the same name-and-color loop lived in both places.
export async function planTabClusters({
  currentWindowOnly = true,
  signal = null,
  onStatus = null,
} = {}) {
  const clustered = await clusterOpenTabs({
    currentWindowOnly,
    threshold: CLUSTER_SIMILARITY_THRESHOLD,
  });

  const groups = [];
  for (let i = 0; i < clustered.clusters.length; i++) {
    const cluster = clustered.clusters[i];
    onStatus?.(
      `Naming group ${i + 1}/${clustered.clusters.length} with the local Summarizer…`,
    );
    const titlesText = cluster.tabs
      .map((t) => `- ${t.title} (${t.url})`)
      .join("\n");
    const title = await generateShortHeadline(titlesText, {
      fallback: `Group ${i + 1}`,
      signal,
    });
    const color = GROUP_COLOR_PALETTE[i % GROUP_COLOR_PALETTE.length];
    groups.push({
      title,
      suggestedTitle: title,
      color,
      suggestedColor: color,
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

  return {
    embeddingSpace: clustered.embeddingSpace,
    threshold: clustered.threshold,
    analyzedTabs: clustered.analyzedTabs,
    skippedRestricted: clustered.skippedRestricted,
    unclusteredCount: clustered.unclustered.length,
    groups,
  };
}

// Duplicate closure plan: exact-URL duplicates plus semantic near-duplicate
// losers merged into one close list. The Workspace sheet renders this
// directly; organize_tabs/find_semantic_duplicates reuses the pair data —
// previously the merge loop lived only in drawers.js.
export async function planDuplicateClosure({ currentWindowOnly = false } = {}) {
  const [exactDupes, semanticRes] = await Promise.all([
    findExactDuplicateTabs({ currentWindowOnly }),
    findSemanticDuplicateTabs({
      currentWindowOnly,
      threshold: DUPLICATE_SIMILARITY_THRESHOLD,
    }),
  ]);

  const closeCandidates = new Map();
  const previewLines = [];

  for (const tab of exactDupes) {
    closeCandidates.set(tab.id, {
      id: tab.id,
      title: tab.title,
      url: tab.url,
    });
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

  return {
    embeddingSpace: semanticRes.embeddingSpace,
    threshold: semanticRes.threshold,
    analyzedTabs: semanticRes.analyzedTabs,
    skippedRestricted: semanticRes.skippedRestricted,
    pairs: semanticRes.pairs,
    closeTabIds: [...closeCandidates.keys()],
    closeEntries: [...closeCandidates.values()],
    previewLines,
  };
}
