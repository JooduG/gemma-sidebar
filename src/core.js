// Zero-import shared foundation: constants, URL/date/text utilities,
// pure string renderers, vector math + clustering, and IndexedDB cache.

export const LLM_CONTEXT_QUOTA_DEFAULT = 9216;
export const LLM_COMPACTION_THRESHOLD = 0.75;
export const MAX_AGENT_STEPS = 6;

export const GEMMA_NATIVE_MAX_DIM = 768;
export const CAPTURE_MIN_INTERVAL_MS = 560;
export const MAX_STITCH_PHYSICAL_HEIGHT = 16000;
export const MAX_STITCH_SLICES = 25;
export const CAPTURE_SPARSE_DOM_CHARS = 200;

export const DEFAULT_EMBEDDING_SPACE = "embeddinggemma-300m";
export const MAX_CHUNK_CHARS = 900;
export const CHUNK_OVERLAP_CHARS = 120;
export const MAX_CHUNKS_PER_TAB = 12;
export const MAX_CACHED_PAGES = 250;
export const FRESH_CACHE_MS = 10 * 60 * 1000;

export const CLUSTER_SIMILARITY_THRESHOLD = 0.72;
export const DUPLICATE_SIMILARITY_THRESHOLD = 0.88;

export const MAX_WEBMCP_RESULT_CHARS = 4000;
export const MAX_TRANSLATE_BATCH_CHARS = 1200;

export const ALLOWED_SUMMARIZER_PREFERENCES = Object.freeze([
  "auto",
  "capability",
]);

export const VALID_GROUP_COLORS = new Set([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]);

export const QUERY_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "with",
  "about",
  "from",
  "this",
  "what",
  "which",
  "where",
  "have",
  "tab",
  "tabs",
  "page",
  "open",
  "find",
  "show",
  "som",
  "och",
  "att",
  "det",
  "för",
  "med",
  "den",
  "har",
  "på",
]);

const CODE_FENCE_BLOCK_RE = /\x60{3}[\w-]*\n([\s\S]*?)(?:\x60{3}|$)/g;
const DB_NAME = "gemma-tab-index";
const DB_VERSION = 1;
const STORE_NAME = "pages";

let dbPromise = null;

// ---------- URL, Query & Formatting Utilities ----------

export function isRestrictedUrl(url = "") {
  return (
    !url ||
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("[https://chromewebstore.google.com](https://chromewebstore.google.com)")
  );
}

export function canonicalizeUrl(url = "") {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return String(url || "");
  }
}

export function sanitizeQuery(raw = "") {
  return String(raw || "")
    .replace(/["'\x60“”‘’]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function truncate(str = "", max = 140) {
  const clean = String(str).replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function escapeHtml(text = "") {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function normalizeIds(rawIds) {
  if (typeof rawIds === "number") {
    return Number.isInteger(rawIds) ? [rawIds] : [];
  }
  if (!Array.isArray(rawIds)) return [];
  return [...new Set(rawIds.map((v) => Number(v)).filter(Number.isInteger))];
}

// Swedish date format: YYYY-MM-DD HH:MM
export function formatDateTime(ms = Date.now()) {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function makeToolResult({
  ok = true,
  found = true,
  summary = "",
  data = null,
} = {}) {
  return {
    ok: Boolean(ok),
    found: Boolean(found),
    summary: String(summary || ""),
    data,
  };
}

// ---------- Text Chunking & Title/URL Lexical Scoring ----------

export function chunkText(
  rawText,
  title = "",
  {
    maxChunkChars = MAX_CHUNK_CHARS,
    overlapChars = CHUNK_OVERLAP_CHARS,
    maxChunks = MAX_CHUNKS_PER_TAB,
  } = {},
) {
  const cleaned = String(rawText || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!cleaned) return [];

  const prefix = title ? `${truncate(title, 90)}\n` : "";
  const maxBody = Math.max(300, maxChunkChars - prefix.length);
  const chunks = [];
  let pos = 0;

  while (pos < cleaned.length && chunks.length < maxChunks) {
    let end = Math.min(cleaned.length, pos + maxBody);
    if (end < cleaned.length) {
      const slice = cleaned.slice(pos, end);
      const breakAt = Math.max(
        slice.lastIndexOf("\n\n"),
        slice.lastIndexOf(". "),
        slice.lastIndexOf("\n"),
        slice.lastIndexOf(" "),
      );
      if (breakAt > maxBody * 0.5) {
        end = pos + breakAt + 1;
      }
    }

    const piece = cleaned.slice(pos, end).trim();
    if (piece.length >= 25 || chunks.length === 0) {
      chunks.push(`${prefix}${piece}`.slice(0, maxChunkChars));
    }

    if (end >= cleaned.length) break;
    pos = Math.max(pos + 1, end - overlapChars);
  }

  return chunks;
}

export function computeTitleUrlBonus(cleanQuery, title = "", url = "") {
  const tokens = String(cleanQuery || "")
    .toLowerCase()
    .split(/[^a-z0-9åäö]+/i)
    .filter((t) => t.length >= 2 && !QUERY_STOPWORDS.has(t));

  if (!tokens.length) return 0;

  const titleLower = String(title || "").toLowerCase();
  let hostLower = "";
  try {
    hostLower = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    hostLower = String(url || "").toLowerCase();
  }

  let matchedCount = 0;
  let hostDirectHit = false;

  for (const token of tokens) {
    const inHost = token.length >= 3 && hostLower.includes(token);
    const inTitle = titleLower.includes(token);
    if (inHost) hostDirectHit = true;
    if (inHost || inTitle) matchedCount++;
  }

  const ratioBonus = (matchedCount / tokens.length) * 0.18;
  return Math.min(0.26, ratioBonus + (hostDirectHit ? 0.08 : 0));
}

// ---------- Pure String Renderers (Markdown & Proofreader Diff) ----------

export function formatInlineMarkdown(raw) {
  let text = escapeHtml(raw);

  const inlineCode = [];
  text = text.replace(/\x60([^\x60\n]+)\x60/g, (_, code) => {
    const index = inlineCode.length;
    inlineCode.push(`<code>${code}</code>`);
    return `\u0000INLINE${index}\u0000`;
  });

  text = text
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(
      /(^|[^\w*])\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*(?!\w)/g,
      "$1<em>$2</em>",
    );

  return text.replace(/\u0000INLINE(\d+)\u0000/g, (_, i) => inlineCode[i]);
}

export function renderMarkdown(raw) {
  const codeBlocks = [];
  const normalized = String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(CODE_FENCE_BLOCK_RE, (_, code) => {
      const index = codeBlocks.length;
      codeBlocks.push(
        `<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`,
      );
      return `\n\u0000BLOCK${index}\u0000\n`;
    });

  const lines = normalized.split("\n");
  const html = [];
  const listStack = [];
  let paragraphLines = [];

  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    html.push(`<p>${paragraphLines.map(formatInlineMarkdown).join("<br>")}</p>`);
    paragraphLines = [];
  };

  const closeLists = (targetIndent = -1) => {
    while (listStack.length && listStack.at(-1).indent > targetIndent) {
      const top = listStack.pop();
      if (top.hasOpenLi) html.push("</li>");
      html.push(`</${top.tag}>`);
    }
  };

  const openListItem = (tag, indent, content, startNum = "1") => {
    flushParagraph();
    closeLists(indent);

    let top = listStack.at(-1);
    if (!top || indent > top.indent) {
      const startAttr =
        tag === "ol" && startNum !== "1" ? ` start="${startNum}"` : "";
      html.push(`<${tag}${startAttr}>`);
      top = { tag, indent, hasOpenLi: false };
      listStack.push(top);
    } else if (top.tag !== tag) {
      if (top.hasOpenLi) html.push("</li>");
      html.push(`</${top.tag}>`);
      listStack.pop();
      const startAttr =
        tag === "ol" && startNum !== "1" ? ` start="${startNum}"` : "";
      html.push(`<${tag}${startAttr}>`);
      top = { tag, indent, hasOpenLi: false };
      listStack.push(top);
    } else if (top.hasOpenLi) {
      html.push("</li>");
    }

    html.push(`<li>${formatInlineMarkdown(content)}`);
    top.hasOpenLi = true;
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      closeLists();
      continue;
    }

    const blockMatch = trimmed.match(/^\u0000BLOCK(\d+)\u0000$/);
    if (blockMatch) {
      flushParagraph();
      closeLists();
      html.push(codeBlocks[Number(blockMatch[1])]);
      continue;
    }

    if (
      /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(trimmed)
    ) {
      flushParagraph();
      closeLists();
      html.push("<hr>");
      continue;
    }

    const headingMatch = line.match(/^[ \t]*(#{1,4})[ \t]+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      closeLists();
      const level = headingMatch[1].length;
      html.push(
        `<h${level}>${formatInlineMarkdown(headingMatch[2])}</h${level}>`,
      );
      continue;
    }

    const quoteMatch = line.match(/^[ \t]*>[ \t]?(.*)$/);
    if (quoteMatch) {
      flushParagraph();
      closeLists();
      html.push(`<blockquote>${formatInlineMarkdown(quoteMatch[1])}</blockquote>`);
      continue;
    }

    const ulMatch = line.match(/^([ \t]*)(?:[*-][ \t]+)+(.*)$/);
    if (ulMatch) {
      const content = ulMatch[2].trim();
      if (content) {
        const indent = ulMatch[1].replace(/\t/g, "  ").length;
        openListItem("ul", indent, content);
      }
      continue;
    }

    const olMatch = line.match(/^([ \t]*)(\d+)\.(?:[ \t]+|(?=\*\*))(.*)$/);
    if (olMatch) {
      const content = olMatch[3].trim();
      if (content) {
        const indent = olMatch[1].replace(/\t/g, "  ").length;
        openListItem("ol", indent, content, olMatch[2]);
      }
      continue;
    }

    if (/^(?:[*-]|\d+\.)$/.test(trimmed)) {
      continue;
    }

    closeLists();
    paragraphLines.push(line);
  }

  flushParagraph();
  closeLists();
  return html.join("");
}

export function renderProofreadDiffHtml(
  original,
  correctedInput,
  corrections = [],
) {
  const src = String(original ?? "");
  const valid = [...(corrections || [])]
    .filter(
      (c) =>
        typeof c?.startIndex === "number" &&
        typeof c?.endIndex === "number" &&
        c.startIndex >= 0 &&
        c.endIndex >= c.startIndex &&
        c.endIndex <= src.length,
    )
    .sort((a, b) => a.startIndex - b.startIndex);

  if (!valid.length) {
    const identical = !correctedInput || correctedInput.trim() === src.trim();
    if (identical) {
      return `<p class="diff-clean">✓ No spelling or grammar issues found.</p><p>${escapeHtml(correctedInput || src).replace(/\n/g, "<br>")}</p>`;
    }
    return `<p class="diff-summary">Corrected text:</p><p>${escapeHtml(correctedInput).replace(/\n/g, "<br>")}</p>`;
  }

  let cursor = 0;
  const parts = [];

  for (const c of valid) {
    if (c.startIndex < cursor) continue;
    if (c.startIndex > cursor) {
      parts.push(escapeHtml(src.slice(cursor, c.startIndex)));
    }
    const removed = src.slice(c.startIndex, c.endIndex);
    const added = String(c.correction ?? "");
    if (removed) {
      parts.push(`<del class="diff-del">${escapeHtml(removed)}</del>`);
    }
    if (added) {
      parts.push(`<ins class="diff-ins">${escapeHtml(added)}</ins>`);
    }
    cursor = c.endIndex;
  }

  if (cursor < src.length) {
    parts.push(escapeHtml(src.slice(cursor)));
  }

  const diffBody = parts.join("").replace(/\n/g, "<br>");
  const countLabel = `${valid.length} correction${valid.length === 1 ? "" : "s"} (Copy button copies clean fixed text)`;

  return `<div class="diff-summary">✓ ${escapeHtml(countLabel)}</div><div class="diff-box">${diffBody}</div>`;
}

// ---------- Vector Math, Centroids & Pure-JS Cosine Clustering ----------

export function toFloat32Array(raw) {
  if (!raw) return null;
  if (raw instanceof Float32Array) return raw;
  if (ArrayBuffer.isView(raw) || Array.isArray(raw)) {
    return Float32Array.from(raw);
  }
  return null;
}

export function normalizeVector(rawValues) {
  const vec =
    rawValues instanceof Float32Array ?
      new Float32Array(rawValues)
    : Float32Array.from(rawValues);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0 && Math.abs(norm - 1) > 1e-3) {
    for (let i = 0; i < vec.length; i++) {
      vec[i] /= norm;
    }
  }
  return vec;
}

export function dotProduct(vecA, vecB) {
  const a = toFloat32Array(vecA);
  const b = toFloat32Array(vecB);
  if (!a || !b) return 0;
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function cosineSimilarity(vecA, vecB) {
  const a = toFloat32Array(vecA);
  const b = toFloat32Array(vecB);
  if (!a || !b) return 0;
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;

  let dot = 0;
  let normASq = 0;
  let normBSq = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normASq += a[i] * a[i];
    normBSq += b[i] * b[i];
  }
  const denom = Math.sqrt(normASq) * Math.sqrt(normBSq);
  return denom > 0 ? dot / denom : 0;
}

export function computeCentroid(vectors = []) {
  const valid = vectors.map(toFloat32Array).filter((v) => v && v.length > 0);
  if (!valid.length) return null;

  const dims = valid[0].length;
  const sum = new Float32Array(dims);
  let count = 0;

  for (const vec of valid) {
    if (vec.length !== dims) continue;
    for (let i = 0; i < dims; i++) {
      sum[i] += vec[i];
    }
    count++;
  }

  if (!count) return null;
  for (let i = 0; i < dims; i++) {
    sum[i] /= count;
  }
  return normalizeVector(sum);
}

export function clusterByCosine(
  items = [],
  {
    threshold = CLUSTER_SIMILARITY_THRESHOLD,
    getVector = (item) => item.centroid,
    minClusterSize = 2,
  } = {},
) {
  const prepared = [];
  for (const item of items) {
    const rawVec = getVector(item);
    const vec = rawVec ? normalizeVector(rawVec) : null;
    if (vec && vec.length > 0) {
      prepared.push({ item, vec });
    }
  }

  const groups = [];
  for (const entry of prepared) {
    let bestGroup = null;
    let bestSim = -Infinity;

    for (const group of groups) {
      const sim = dotProduct(entry.vec, group.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestGroup = group;
      }
    }

    if (bestGroup && bestSim >= threshold) {
      bestGroup.items.push(entry.item);
      bestGroup.vectors.push(entry.vec);
      bestGroup.centroid = computeCentroid(bestGroup.vectors);
    } else {
      groups.push({
        items: [entry.item],
        vectors: [entry.vec],
        centroid: entry.vec,
      });
    }
  }

  const clusters = [];
  const unclustered = [];

  for (const group of groups) {
    if (group.items.length < minClusterSize) {
      unclustered.push(...group.items);
      continue;
    }

    let simSum = 0;
    for (const vec of group.vectors) {
      simSum += dotProduct(vec, group.centroid);
    }
    const avgSimilarity = Number((simSum / group.vectors.length).toFixed(3));

    clusters.push({
      items: group.items,
      centroid: group.centroid,
      avgSimilarity,
    });
  }

  clusters.sort(
    (a, b) =>
      b.items.length - a.items.length || b.avgSimilarity - a.avgSimilarity,
  );

  return { clusters, unclustered };
}

export function findSimilarPairs(
  items = [],
  {
    threshold = DUPLICATE_SIMILARITY_THRESHOLD,
    getVector = (item) => item.centroid,
  } = {},
) {
  const prepared = [];
  for (const item of items) {
    const rawVec = getVector(item);
    const vec = rawVec ? normalizeVector(rawVec) : null;
    if (vec && vec.length > 0) {
      prepared.push({ item, vec });
    }
  }

  const pairs = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const similarity = dotProduct(prepared[i].vec, prepared[j].vec);
      if (similarity >= threshold) {
        pairs.push({
          a: prepared[i].item,
          b: prepared[j].item,
          similarity: Number(similarity.toFixed(3)),
        });
      }
    }
  }

  pairs.sort((x, y) => y.similarity - x.similarity);
  return pairs;
}

// ---------- IndexedDB Store Wrapper (`pages` store with LRU pruning) ----------

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function openPageDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "url" });
          store.createIndex("indexedAt", "indexedAt");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function prunePagesLruIfNeeded(db, maxPages = MAX_CACHED_PAGES) {
  const tx = db.transaction(STORE_NAME, "readwrite");
  const store = tx.objectStore(STORE_NAME);
  const count = await idbRequest(store.count());
  if (count <= maxPages) return 0;

  const entries = [];
  await new Promise((resolve, reject) => {
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) {
        resolve();
        return;
      }
      const val = cursor.value;
      entries.push({
        key: cursor.primaryKey,
        lastUsed: Number(val?.lastAccessedAt || val?.indexedAt || 0),
      });
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });

  entries.sort((a, b) => a.lastUsed - b.lastUsed);
  const toDelete = entries.slice(0, count - maxPages);

  for (const entry of toDelete) {
    await idbRequest(store.delete(entry.key));
  }
  return toDelete.length;
}

export async function getCachedPage(url, { touch = false } = {}) {
  const key = canonicalizeUrl(url);
  if (!key) return null;
  const db = await openPageDb();
  const mode = touch ? "readwrite" : "readonly";
  const tx = db.transaction(STORE_NAME, mode);
  const store = tx.objectStore(STORE_NAME);
  const record = await idbRequest(store.get(key));
  if (!record) return null;

  if (touch) {
    record.lastAccessedAt = Date.now();
    await idbRequest(store.put(record));
  }
  return record;
}

export async function putCachedPage(record) {
  if (!record?.url) {
    throw new Error("putCachedPage requires a record with a 'url' key.");
  }
  const now = Date.now();
  const normalizedRecord = {
    ...record,
    url: canonicalizeUrl(record.url),
    indexedAt: record.indexedAt ?? now,
    lastAccessedAt: record.lastAccessedAt ?? now,
    chunks: Array.isArray(record.chunks) ? record.chunks : [],
    centroid: record.centroid ? toFloat32Array(record.centroid) : null,
    webMcpTools: Array.isArray(record.webMcpTools) ? record.webMcpTools : [],
  };

  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, "readwrite");
  await idbRequest(tx.objectStore(STORE_NAME).put(normalizedRecord));
  await prunePagesLruIfNeeded(db);
  return normalizedRecord;
}

export async function deleteCachedPage(url) {
  const key = canonicalizeUrl(url);
  if (!key) return;
  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, "readwrite");
  await idbRequest(tx.objectStore(STORE_NAME).delete(key));
}

export async function getAllCachedPages() {
  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, "readonly");
  return idbRequest(tx.objectStore(STORE_NAME).getAll());
}

export async function getCachedPageCount() {
  try {
    const db = await openPageDb();
    const tx = db.transaction(STORE_NAME, "readonly");
    return await idbRequest(tx.objectStore(STORE_NAME).count());
  } catch {
    return 0;
  }
}

export async function clearCachedPages() {
  const db = await openPageDb();
  const tx = db.transaction(STORE_NAME, "readwrite");
  await idbRequest(tx.objectStore(STORE_NAME).clear());
}
