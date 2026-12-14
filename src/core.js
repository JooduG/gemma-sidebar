// Zero-import shared foundation: brand identity, constants, URL/date/text utilities,
// and vector math + clustering.

export const BRAND = Object.freeze({
  name: "Varde",
  subtitle: "On-Device Browser Cockpit",
  modelBadge: "Gemma 4",
  zeroBadge: "0-tok",
  composerPlaceholder: "Ask Gemma 4… (@ to attach tab, Ctrl+V image)",
});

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
export const WEBMCP_TIMEOUT_MS = 15000;
export const MAX_TRANSLATE_BATCH_CHARS = 1200;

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

// Tab-group palette: all valid colors except neutral grey (used for Auto-Group naming).
export const GROUP_COLOR_PALETTE = [...VALID_GROUP_COLORS].filter(
  (c) => c !== "grey",
);

const QUERY_STOPWORDS = new Set([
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

const RESTRICTED_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "chrome-untrusted://",
  "chrome-search://",
  "edge://",
  "about:",
  "devtools://",
  "view-source:",
  "data:",
  "javascript:",
  "blob:",
  "file://",
  "https://chromewebstore.google.com",
  "https://chrome.google.com/webstore",
];

// ---------- URL, Query & Formatting Utilities ----------

export function isRestrictedUrl(rawUrl = "") {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return true;
  const normalized = rawUrl.trim().toLowerCase();
  return RESTRICTED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function normalizeHttpUrl(rawUrl = "") {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("URL is required.");
  }
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.href;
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
    .replace(/["'`“”‘’]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function truncate(str = "", max = 140) {
  const clean = String(str).replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function formatTokenCount(count = 0) {
  const numeric = Number(count) || 0;
  if (numeric >= 1000) return `${(numeric / 1000).toFixed(1)}k`;
  return String(Math.round(numeric));
}

// Display-only prettifier for embedding-space ids ("embeddinggemma-300m" ->
// "embedding gemma-300m"). The raw value is API-facing (passed to
// SemanticEmbedder.create and echoed back by it), so never prettify in place.
export function formatEmbeddingSpace(space = "") {
  return String(space || "").replace(/^embedding(?=gemma)/i, (m) => `${m} `);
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

// ---------- Vector Math & Cosine Clustering ----------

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
    rawValues instanceof Float32Array
      ? new Float32Array(rawValues)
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

function prepareNormalizedVectors(items, getVector) {
  const prepared = [];
  for (const item of items) {
    const rawVec = getVector(item);
    const vec = rawVec ? normalizeVector(rawVec) : null;
    if (vec && vec.length > 0) {
      prepared.push({ item, vec });
    }
  }
  return prepared;
}

export function clusterByCosine(
  items = [],
  {
    threshold = CLUSTER_SIMILARITY_THRESHOLD,
    getVector = (item) => item.centroid,
    minClusterSize = 2,
  } = {},
) {
  const prepared = prepareNormalizedVectors(items, getVector);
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
  const prepared = prepareNormalizedVectors(items, getVector);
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
