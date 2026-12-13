// Local semantic engine:
// - SemanticEmbedder serialized queue + safe availability({ embeddingSpace })
// - Strict open-tabs-only IndexedDB cache sync (prunes closed/navigated tabs)
// - Passive/bulk tab indexing storing chunks, normalized centroids, AND WebMCP tool descriptions
// - DecisionModel reranker (using translated modelQuery for Swedish inputs)
// - Multi-tab semantic chunk retrieval for Map-Reduce read_tabs
// - 0-token cosine tab clustering (>= 0.72) & near-duplicate detection (>= 0.88 + DecisionModel)
// Strictly DOM-free; imports core.js, tabs.js, bridge.js, webmcp.js.

import { detectLanguage, translateText } from "./bridge.js";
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
  isRestrictedUrl,
  MAX_CACHED_PAGES,
  MAX_CHUNK_CHARS,
  normalizeIds,
  normalizeVector,
  sanitizeQuery,
  toFloat32Array,
  truncate,
} from "./core.js";
import { getTabById, getTabTextById, isTabInactive } from "./tabs.js";
import { discoverWebMcpTools, summarizeWebMcpTools } from "./webmcp.js";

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
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted."));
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

export async function getSemanticEmbedderAvailability({
  embeddingSpace = DEFAULT_EMBEDDING_SPACE,
} = {}) {
  if (typeof SemanticEmbedder === "undefined") return "missing";
  if (typeof SemanticEmbedder.availability !== "function") {
    return "present (no availability())";
  }

  // Always pass an options object; bare availability() throws TypeError on Chrome 159.
  try {
    return String(await SemanticEmbedder.availability({ embeddingSpace }));
  } catch {
    try {
      return String(await SemanticEmbedder.availability({}));
    } catch (err) {
      return `error (${err?.name || "Error"})`;
    }
  }
}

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
  let release;
  embedQueue = new Promise((resolve) => {
    release = resolve;
  });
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

// ---------- DecisionModel Helpers ----------

function extractDecisionScore(entry, optionCount) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.score === "number") return entry.score;
  if (typeof entry.expectedScore === "number") return entry.expectedScore;

  if (entry.probabilities && typeof entry.probabilities === "object") {
    let weighted = 0;
    let totalProb = 0;
    for (let i = 0; i < optionCount; i++) {
      const p = Number(entry.probabilities[String(i)]);
      if (!Number.isNaN(p)) {
        weighted += i * p;
        totalProb += p;
      }
    }
    if (totalProb > 0) return weighted;
  }
  return null;
}

async function resolveEnglishModelQuery(cleanQuery) {
  let modelQuery = cleanQuery;
  let translatedFromSv = false;

  const langInfo = await detectLanguage(cleanQuery);
  if (langInfo.isSwedish) {
    try {
      const translated = await translateText(cleanQuery, "sv", "en", {
        onlyIfAvailable: true,
      });
      if (translated && translated.trim()) {
        modelQuery = translated.trim();
        translatedFromSv = true;
      }
    } catch {
      // Keep original query if translator is not yet downloaded
    }
  }

  return { modelQuery, translatedFromSv };
}

function computeRankScore(candidate, hasDecision) {
  const cosinePart = Math.max(0, candidate.cosineScore || 0);
  const titleBonus = candidate.titleUrlBonus || 0;

  if (!hasDecision || typeof candidate.decisionScore !== "number") {
    return Number((cosinePart + titleBonus).toFixed(3));
  }

  const decisionNorm = Math.max(0, Math.min(1, candidate.decisionScore / 3));
  const directAnswerBonus =
    (
      candidate.directAnswer &&
      (candidate.decisionScore >= 1.1 || candidate.cosineScore >= 0.32)
    ) ?
      0.08
    : 0;

  return Number(
    (
      0.55 * cosinePart +
      0.45 * decisionNorm +
      directAnswerBonus +
      titleBonus
    ).toFixed(3),
  );
}

async function rerankWithDecisionModel(cleanQuery, candidates) {
  if (typeof DecisionModel === "undefined" || !candidates.length) {
    return { used: false, reason: "DecisionModel unavailable" };
  }

  const { modelQuery, translatedFromSv } =
    await resolveEnglishModelQuery(cleanQuery);
  const safeQuery = truncate(modelQuery, 240);

  const schema = {
    expectedInputs: [{ type: "text", languages: ["en"] }],
    questions: [
      {
        id: "relevance",
        type: "score",
        prompt: `The user is searching their open browser tabs for: ${safeQuery}. How closely does this tab excerpt match what they want?`,
        options: [
          { label: "0", description: "Completely unrelated topic" },
          {
            label: "1",
            description: "Loosely related area, does not answer the query",
          },
          {
            label: "2",
            description: "Relevant page discussing the requested topic",
          },
          {
            label: "3",
            description:
              "Direct match containing the exact information requested",
          },
        ],
      },
      {
        id: "direct_answer",
        type: "boolean",
        prompt: `Does this tab excerpt directly match or answer the search query ${safeQuery}?`,
      },
    ],
  };

  let model = null;
  try {
    if (typeof DecisionModel.availability === "function") {
      const avail = await DecisionModel.availability(schema);
      if (avail === "unavailable") {
        return { used: false, reason: "DecisionModel unavailable for schema" };
      }
    }

    model = await DecisionModel.create(schema);

    let scoredCount = 0;
    for (const candidate of candidates) {
      const webMcpLine =
        candidate.webMcpToolNames?.length ?
          `\nWebMCP tools: ${candidate.webMcpToolNames.join(", ")}`
        : "";
      const input = `Tab title: ${candidate.title}\nURL: ${candidate.url}${webMcpLine}\nExcerpt:\n${candidate.snippet}`;
      try {
        const res = await model.decide(input);
        const rel = res?.relevance;
        const ans = res?.direct_answer;
        const score = extractDecisionScore(rel, 4);

        if (score !== null) {
          candidate.decisionScore = Number(score.toFixed(2));
          if (ans?.label != null) {
            candidate.directAnswer = ans.label === "true";
          }
          scoredCount++;
        }
      } catch (err) {
        console.warn("[DecisionModel] decide() failed for candidate:", err);
      }
    }

    return { used: scoredCount > 0, scoredCount, translatedFromSv };
  } catch (err) {
    console.warn("[DecisionModel] Rerank skipped:", err);
    return { used: false, reason: err?.message || String(err) };
  } finally {
    model?.destroy?.();
  }
}

async function verifyDuplicatePairsWithDecisionModel(pairs) {
  if (typeof DecisionModel === "undefined" || !pairs.length) {
    return { used: false, verifiedCount: 0 };
  }

  const schema = {
    expectedInputs: [{ type: "text", languages: ["en"] }],
    questions: [
      {
        id: "duplicate_score",
        type: "score",
        prompt:
          "Are these two browser tabs effectively duplicates or covering the exact same article/page/task?",
        options: [
          { label: "0", description: "Different topics or distinct pages" },
          {
            label: "1",
            description: "Related topic, but distinct complementary content",
          },
          {
            label: "2",
            description:
              "Heavy overlap / near-duplicate coverage of the same subject",
          },
          {
            label: "3",
            description: "Same page, mirror, or redundant duplicate tab",
          },
        ],
      },
      {
        id: "is_duplicate",
        type: "boolean",
        prompt:
          "Would closing one of these two tabs lose no essential unique information because they are near-duplicates?",
      },
    ],
  };

  let model = null;
  try {
    if (typeof DecisionModel.availability === "function") {
      const avail = await DecisionModel.availability(schema);
      if (avail === "unavailable") {
        return { used: false, verifiedCount: 0 };
      }
    }

    model = await DecisionModel.create(schema);
    let verifiedCount = 0;

    for (const pair of pairs) {
      const input = [
        `Tab A: "${pair.a.title}" (${pair.a.url})`,
        `Excerpt A: ${truncate(pair.a.preview, 320)}`,
        ``,
        `Tab B: "${pair.b.title}" (${pair.b.url})`,
        `Excerpt B: ${truncate(pair.b.preview, 320)}`,
      ].join("\n");

      try {
        const res = await model.decide(input);
        const score = extractDecisionScore(res?.duplicate_score, 4);
        if (score !== null) {
          pair.decisionScore = Number(score.toFixed(2));
          pair.decisionConfirmed =
            res?.is_duplicate?.label === "true" || score >= 1.8;
          verifiedCount++;
        }
      } catch (err) {
        console.warn("[DecisionModel] Duplicate verify failed:", err);
      }
    }

    return { used: verifiedCount > 0, verifiedCount };
  } catch (err) {
    console.warn("[DecisionModel] Duplicate verification skipped:", err);
    return { used: false, verifiedCount: 0 };
  } finally {
    model?.destroy?.();
  }
}

// ---------- Tab Indexing (Chunks + Centroid + WebMCP Tool Descriptions) ----------

function buildWebMcpChunkText(title, url, toolSummaries) {
  if (!toolSummaries?.length) return "";
  const lines = toolSummaries.map((t) => {
    const mode =
      t.consequential ? "consequential"
      : t.readOnly ? "read-only"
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
  const vectors =
    pageVectors.length ? pageVectors : (
      (record?.chunks || []).map((c) => c.vector)
    );
  return computeCentroid(vectors);
}

async function indexLiveTab(tab, { force = false } = {}) {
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
    return { record: existing, fromCache: true };
  }

  const [pageText, webMcpScan] = await Promise.all([
    getTabTextById(tab.id, 10000),
    discoverWebMcpTools(tab.id).catch(() => ({ tools: [] })),
  ]);

  const webMcpTools = summarizeWebMcpTools(webMcpScan?.tools || []);
  const rawChunks =
    pageText ?
      chunkText(pageText, tab.title)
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
    const result = await indexLiveTab(tab, { force });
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

async function resolveTabIndexData(tab, { cacheOnly = false } = {}) {
  const url = canonicalizeUrl(tab.url);
  const inactive = isTabInactive(tab);

  if (cacheOnly) {
    const cached = await getCachedPage(url);
    if (
      cached &&
      cached.embeddingSpace === activeEmbeddingSpace &&
      cached.chunks?.length
    ) {
      return {
        url,
        inactive,
        indexSource: inactive ? "cached-before-discard" : "live-cached",
        cachedAt: formatDateTime(cached.indexedAt),
        chunks: cached.chunks,
        centroid: getRecordCentroid(cached),
        webMcpTools: cached.webMcpTools || [],
      };
    }
    return null;
  }

  if (inactive) {
    const cached = await getCachedPage(url, { touch: true });
    if (
      cached &&
      cached.embeddingSpace === activeEmbeddingSpace &&
      cached.chunks?.length
    ) {
      return {
        url,
        inactive: true,
        indexSource: "cached-before-discard",
        cachedAt: formatDateTime(cached.indexedAt),
        chunks: cached.chunks,
        centroid: getRecordCentroid(cached),
        webMcpTools: cached.webMcpTools || [],
      };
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
    url,
    inactive: false,
    indexSource: res.fromCache ? "live-cached" : "live-fresh",
    cachedAt: formatDateTime(res.record.indexedAt),
    chunks: res.record.chunks,
    centroid: getRecordCentroid(res.record),
    webMcpTools: res.record.webMcpTools || [],
  };
}

// ---------- Semantic Search Across Open Tabs (Page Content + WebMCP Descriptions) ----------

export async function semanticSearchTabs({
  query,
  currentWindowOnly = false,
  limit = 5,
  useDecisionRerank = true,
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
  let rerankInfo = { used: false };

  if (useDecisionRerank && rerankPool.length) {
    rerankInfo = await rerankWithDecisionModel(cleanQuery, rerankPool);
  }

  for (const hit of rerankPool) {
    hit.rankScore = computeRankScore(hit, rerankInfo.used);
    hit.weakMatch = hit.rankScore < 0.34;
  }

  rerankPool.sort((a, b) => b.rankScore - a.rankScore);

  const results = rerankPool.slice(0, maxResults).map((hit) => ({
    tabId: hit.tabId,
    title: hit.title,
    url: hit.url,
    status:
      hit.isInactive ?
        `INACTIVE (discarded by Chrome — focusing reloads it; source: ${hit.indexSource}${hit.cachedAt ? `, cached ${hit.cachedAt}` : ""})`
      : hit.active ? "active"
      : "loaded-background",
    isInactive: hit.isInactive,
    matchedKind: hit.matchedKind,
    ...(hit.webMcpToolNames.length ? { webMcpTools: hit.webMcpToolNames } : {}),
    rankScore: hit.rankScore,
    cosineScore: hit.cosineScore,
    ...(typeof hit.decisionScore === "number" ?
      { decisionScore: hit.decisionScore }
    : {}),
    weakMatch: hit.weakMatch,
    snippet: hit.snippet,
  }));

  const hasStrongMatch = results.some(
    (r) =>
      r.rankScore >= 0.42 ||
      (typeof r.decisionScore === "number" && r.decisionScore >= 1.25) ||
      r.cosineScore >= 0.38,
  );

  return {
    query: cleanQuery,
    embeddingSpace: activeEmbeddingSpace,
    rerankedByDecisionModel: Boolean(rerankInfo.used),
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
  useDecisionRerank = true,
} = {}) {
  const ids = normalizeIds(tabIds);
  if (!ids.length) return [];

  const cleanQuery = sanitizeQuery(query);
  const queryVec =
    cleanQuery ? await embedSingle(cleanQuery, "retrieval-query") : null;
  const cap = Math.max(1, Math.min(4, Number(maxChunksPerTab) || 2));

  const allTabs = await chrome.tabs.query({});
  const tabMap = new Map(allTabs.map((t) => [t.id, t]));

  const outputs = [];
  const rerankCandidates = [];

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

    if (cleanQuery && useDecisionRerank) {
      for (const ch of scored) {
        rerankCandidates.push({
          title: tabEntry.title,
          url: tabEntry.url,
          webMcpToolNames: tabEntry.webMcpToolNames,
          snippet: ch.text,
          cosineScore: ch.cosineScore || 0,
          _chunkRef: ch,
        });
      }
    }
  }

  if (cleanQuery && useDecisionRerank && rerankCandidates.length) {
    const rerankRes = await rerankWithDecisionModel(
      cleanQuery,
      rerankCandidates.slice(0, 12),
    );
    if (rerankRes.used) {
      for (const item of rerankCandidates) {
        if (typeof item.decisionScore === "number") {
          item._chunkRef.decisionScore = item.decisionScore;
          item._chunkRef.directAnswer = Boolean(item.directAnswer);
        }
      }
      for (const tabEntry of outputs) {
        if (tabEntry.chunks?.length > 1) {
          tabEntry.chunks.sort(
            (a, b) =>
              (b.decisionScore ?? -1) - (a.decisionScore ?? -1) ||
              (b.cosineScore ?? -1) - (a.cosineScore ?? -1),
          );
        }
      }
    }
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
  verifyWithDecisionModel = true,
} = {}) {
  const { items, skippedRestricted } = await loadTabCentroids({
    currentWindowOnly,
  });

  const rawPairs = findSimilarPairs(items, {
    threshold,
    getVector: (item) => item.centroid,
  });

  const candidatePairs = rawPairs
    .slice(0, 12)
    .map((p) => ({
      similarity: p.similarity,
      exactCanonicalUrl: p.a.url === p.b.url,
      a: p.a,
      b: p.b,
      decisionScore: null,
      decisionConfirmed: null,
    }));

  let verification = { used: false, verifiedCount: 0 };
  if (verifyWithDecisionModel && candidatePairs.length) {
    verification = await verifyDuplicatePairsWithDecisionModel(candidatePairs);
  }

  const verifiedPairs = candidatePairs
    .filter((p) =>
      verification.used ?
        p.exactCanonicalUrl || p.decisionConfirmed !== false
      : true,
    )
    .map((p) => ({
      similarity: p.similarity,
      exactCanonicalUrl: p.exactCanonicalUrl,
      ...(typeof p.decisionScore === "number" ?
        { decisionScore: p.decisionScore }
      : {}),
      ...(p.decisionConfirmed !== null ?
        { decisionConfirmed: p.decisionConfirmed }
      : {}),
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
    verifiedByDecisionModel: verification.used,
    pairs: verifiedPairs,
  };
}
