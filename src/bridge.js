// Shared on-device language & OCR bridge:
// - LanguageDetector (EN / SV with high-confidence threshold + åäö heuristics)
// - Translator (batched EN ↔ SV with Markdown preservation + NotAllowedError gesture signal)
// - TextDetector (full-resolution local OCR with row-grouped bounding-box sorting)
// Strictly DOM-free; imports only core.js.

import { MAX_TRANSLATE_BATCH_CHARS } from "./core.js";

const CODE_FENCE = "\x60\x60\x60";
const FENCED_CODE_RE = /\x60{3}[\s\S]*?(?:\x60{3}|$)/g;
const INLINE_CODE_RE = /\x60[^\x60\n]+\x60/g;

const SV_CONFIDENCE_THRESHOLD = 0.75;
const SV_DIACRITIC_CONFIDENCE_THRESHOLD = 0.45;

let detectorPromise = null;
let textDetectorPromise = null;
const translatorPromises = new Map();

export class UserGestureRequiredError extends Error {
  constructor(
    message,
    { sourceLanguage = null, targetLanguage = null, cause = null } = {},
  ) {
    super(message);
    this.name = "UserGestureRequiredError";
    this.code = "NEEDS_USER_GESTURE";
    this.needsUserGesture = true;
    this.retryable = true;
    this.sourceLanguage = sourceLanguage;
    this.targetLanguage = targetLanguage;
    if (cause) this.cause = cause;
  }
}

export function isUserGestureError(err) {
  if (!err) return false;
  if (err.needsUserGesture || err.code === "NEEDS_USER_GESTURE") return true;
  if (err.name === "NotAllowedError") return true;
  return /user (activation|gesture)/i.test(String(err.message || ""));
}

export function attachProgress(label, onStatus) {
  return (monitor) => {
    monitor.addEventListener("downloadprogress", (e) => {
      const pct = Math.round((e.loaded || 0) * 100);
      onStatus?.(`Downloading ${label} (${pct}%)...`);
    });
  };
}

// ---------- Local Language Detection (EN / SV) ----------

const DETECTOR_OPTIONS = { expectedInputLanguages: ["en", "sv"] };

export async function prepareLanguageDetector(onStatus) {
  if (!globalThis.LanguageDetector)
    throw new Error(
      "Language detection is unavailable in this profile. Choose a source language manually.",
    );
  const detector = await LanguageDetector.create({
    ...DETECTOR_OPTIONS,
    monitor: attachProgress("language detector", onStatus),
  });
  detectorPromise = Promise.resolve(detector);
}

async function getLanguageDetector(onStatus = null) {
  if (typeof LanguageDetector === "undefined") return null;

  if (!detectorPromise) {
    detectorPromise = (async () => {
      const opts = {
        ...DETECTOR_OPTIONS,
        monitor: attachProgress("language detector", onStatus),
      };
      const avail = await LanguageDetector.availability(opts);
      if (avail !== "available") {
        detectorPromise = null;
        return null;
      }
      return LanguageDetector.create(opts);
    })().catch((err) => {
      detectorPromise = null;
      console.warn("[Bridge] LanguageDetector init failed:", err);
      return null;
    });
  }

  return detectorPromise;
}

export async function detectLanguage(
  text = "",
  { onStatus = null, signal = null } = {},
) {
  signal?.throwIfAborted();
  const sample = String(text || "")
    .replace(FENCED_CODE_RE, " ")
    .replace(INLINE_CODE_RE, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1500);

  if (sample.length < 4) {
    return { lang: "en", confidence: 0, isSwedish: false };
  }

  const hasSwedishChars = /[åäöÅÄÖ]/.test(sample);
  const detector = await getLanguageDetector(onStatus);
  signal?.throwIfAborted();

  if (!detector) {
    const swedishCharMatches = sample.match(/[åäöÅÄÖ]/g) || [];
    const likelySv = hasSwedishChars && swedishCharMatches.length >= 2;
    return { lang: likelySv ? "sv" : "en", confidence: 0, isSwedish: likelySv };
  }

  try {
    const results = await detector.detect(sample);
    signal?.throwIfAborted();
    if (!Array.isArray(results) || !results.length) {
      return { lang: "en", confidence: 0, isSwedish: false };
    }

    const top = results[0];
    const svEntry = results.find((r) => r.detectedLanguage === "sv");
    const enEntry = results.find((r) => r.detectedLanguage === "en");
    const svConf = svEntry?.confidence || 0;
    const enConf = enEntry?.confidence || 0;

    // Require high confidence (>= 0.75) without diacritics, or clear Swedish
    // markers (åäö) paired with reasonable confidence (>= 0.45) beating English.
    const isSwedish =
      (top.detectedLanguage === "sv" &&
        top.confidence >= SV_CONFIDENCE_THRESHOLD) ||
      (hasSwedishChars &&
        svConf >= SV_DIACRITIC_CONFIDENCE_THRESHOLD &&
        svConf >= enConf);

    return {
      lang: isSwedish ? "sv" : top.detectedLanguage || "en",
      confidence: Number(
        (isSwedish
          ? svConf || top.confidence || 0
          : top.confidence || 0
        ).toFixed(2),
      ),
      isSwedish,
    };
  } catch (err) {
    signal?.throwIfAborted();
    console.warn("[Bridge] Language detection failed:", err);
    return { lang: "en", confidence: 0, isSwedish: false };
  }
}

// ---------- Local EN ↔ SV Translator ----------

export async function getTranslator(
  sourceLanguage,
  targetLanguage,
  { onlyIfAvailable = false, onStatus = null } = {},
) {
  if (typeof Translator === "undefined") return null;

  const key = `${sourceLanguage}->${targetLanguage}`;
  if (translatorPromises.has(key)) {
    return translatorPromises.get(key);
  }

  const opts = { sourceLanguage, targetLanguage };
  if (onlyIfAvailable) {
    let avail = "unavailable";
    try {
      avail = await Translator.availability(opts);
    } catch {
      return null;
    }
    if (avail !== "available") return null;
  }

  const label = `${sourceLanguage.toUpperCase()}→${targetLanguage.toUpperCase()} translator`;
  const promise = Translator.create({
    ...opts,
    monitor: attachProgress(label, onStatus),
  }).catch((err) => {
    translatorPromises.delete(key);
    if (isUserGestureError(err)) {
      throw new UserGestureRequiredError(
        `Downloading the local ${label} requires a direct click/user gesture. Click again to start the download.`,
        { sourceLanguage, targetLanguage, cause: err },
      );
    }
    throw err;
  });

  translatorPromises.set(key, promise);
  return promise;
}

// Call immediately inside a user gesture so both directions initiate before activation expires.
export async function warmSwedishTranslators({ onStatus = null } = {}) {
  if (typeof Translator === "undefined") {
    return {
      ready: false,
      needsUserGesture: false,
      retryable: false,
      directions: { svToEn: false, enToSv: false },
      error: "Translator API is unavailable in this browser build.",
    };
  }

  const [svToEnRes, enToSvRes] = await Promise.allSettled([
    getTranslator("sv", "en", { onStatus }),
    getTranslator("en", "sv", { onStatus }),
  ]);

  const svToEnOk = svToEnRes.status === "fulfilled" && Boolean(svToEnRes.value);
  const enToSvOk = enToSvRes.status === "fulfilled" && Boolean(enToSvRes.value);

  const rejections = [svToEnRes, enToSvRes]
    .filter((r) => r.status === "rejected")
    .map((r) => r.reason);

  const gestureErr = rejections.find(isUserGestureError);
  if (gestureErr) {
    return {
      ready: false,
      needsUserGesture: true,
      retryable: true,
      directions: { svToEn: svToEnOk, enToSv: enToSvOk },
      error: gestureErr.message,
    };
  }

  const firstErr = rejections[0];
  return {
    ready: svToEnOk && enToSvOk,
    needsUserGesture: false,
    retryable: Boolean(firstErr),
    directions: { svToEn: svToEnOk, enToSv: enToSvOk },
    ...(firstErr ? { error: firstErr.message || String(firstErr) } : {}),
  };
}

async function runTranslatePiece(translator, piece, signal = null) {
  if (!piece.trim()) return piece;
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const measure = translator.measureInputUsage?.bind(translator);
  const limit = translator.inputQuota;
  const divide = async () => {
    const middle = Math.floor(piece.length / 2);
    if (!middle)
      throw new DOMException(
        "Translation input exceeds the model budget.",
        "QuotaExceededError",
      );
    const boundary = Math.max(
      piece.lastIndexOf("\n", middle),
      piece.lastIndexOf(" ", middle),
    );
    const split =
      boundary > middle / 2 && boundary + 1 < piece.length
        ? boundary + 1
        : middle;
    return (
      (
        await runTranslatePiece(translator, piece.slice(0, split), signal)
      ).trimEnd() +
      " " +
      (
        await runTranslatePiece(translator, piece.slice(split), signal)
      ).trimStart()
    );
  };
  if (measure && Number.isFinite(limit)) {
    try {
      if ((await measure(piece)) > limit) return divide();
    } catch (error) {
      if (error.name === "QuotaExceededError") return divide();
      throw error;
    }
  }
  signal?.throwIfAborted();
  try {
    return signal
      ? await translator.translate(piece, { signal })
      : await translator.translate(piece);
  } catch (err) {
    signal?.throwIfAborted();
    if (err?.name === "QuotaExceededError") return divide();
    if (err?.name === "TypeError" && signal) {
      return translator.translate(piece);
    }
    throw err;
  }
}

function batchLines(text, maxChars = MAX_TRANSLATE_BATCH_CHARS) {
  const lines = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const batches = [];
  let current = "";

  for (const line of lines) {
    if (line.length > maxChars) {
      if (current) {
        batches.push(current);
        current = "";
      }
      for (let i = 0; i < line.length; i += maxChars) {
        batches.push(line.slice(i, i + maxChars));
      }
      continue;
    }

    const next = current ? `${current}\n${line}` : line;
    if (next.length > maxChars) {
      batches.push(current);
      current = line;
    } else {
      current = next;
    }
  }

  if (current) batches.push(current);
  return batches;
}

function tidyTranslatedMarkdown(line) {
  return line
    .replace(/\*\*\s+([^*\n]+?)\s+\*\*/g, "**$1**")
    .replace(/\x60\s+([^\x60\n]+?)\s+\x60/g, "\x60$1\x60");
}

export async function translateText(
  text,
  sourceLanguage,
  targetLanguage,
  {
    preserveMarkdown = false,
    onlyIfAvailable = false,
    onStatus = null,
    onProgressText = null,
    signal = null,
  } = {},
) {
  const raw = String(text || "");
  if (!raw.trim() || sourceLanguage === targetLanguage) return raw;

  const translator = await getTranslator(sourceLanguage, targetLanguage, {
    onlyIfAvailable,
    onStatus,
  });
  if (!translator) return null;

  if (!preserveMarkdown) {
    const batches = batchLines(raw, MAX_TRANSLATE_BATCH_CHARS);
    const out = [];
    for (const batch of batches) {
      out.push(await runTranslatePiece(translator, batch, signal));
    }
    return out.join("\n");
  }

  // Preserve fenced code blocks, thematic breaks, and leading Markdown syntax,
  // while batching contiguous plain-prose lines to avoid N separate model calls.
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const outLines = [];
  let proseBuffer = [];
  let inCodeFence = false;

  const flushProse = async () => {
    if (!proseBuffer.length) return;
    const batches = batchLines(
      proseBuffer.join("\n"),
      MAX_TRANSLATE_BATCH_CHARS,
    );
    proseBuffer = [];
    for (const batch of batches) {
      const translated = tidyTranslatedMarkdown(
        await runTranslatePiece(translator, batch, signal),
      );
      outLines.push(translated);
    }
    onProgressText?.(outLines.join("\n"));
  };

  for (const line of lines) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const trimmed = line.trim();
    if (trimmed.startsWith(CODE_FENCE)) {
      await flushProse();
      inCodeFence = !inCodeFence;
      outLines.push(line);
      onProgressText?.(outLines.join("\n"));
      continue;
    }

    if (inCodeFence || !trimmed || /^([-*_]\s*){3,}$/.test(trimmed)) {
      await flushProse();
      outLines.push(line);
      continue;
    }

    const mdPrefixMatch = line.match(
      /^([ \t]*(?:#{1,6}[ \t]+|(?:[-*+]|\d+\.)[ \t]+|>[ \t]?))(.*)$/,
    );
    if (mdPrefixMatch) {
      await flushProse();
      const [, prefix, body] = mdPrefixMatch;
      const translatedBody = body.trim()
        ? tidyTranslatedMarkdown(
            await runTranslatePiece(translator, body, signal),
          )
        : body;
      outLines.push(`${prefix}${translatedBody}`);
      onProgressText?.(outLines.join("\n"));
    } else {
      proseBuffer.push(line);
    }
  }

  await flushProse();
  return outLines.join("\n");
}

// ---------- Local OCR (TextDetector) ----------

export function isTextDetectorSupported() {
  return typeof globalThis.TextDetector !== "undefined";
}

async function getTextDetector() {
  if (!isTextDetectorSupported()) {
    throw new Error("TextDetector API is unavailable in this browser build.");
  }

  if (!textDetectorPromise) {
    textDetectorPromise = (async () => {
      if (typeof TextDetector.create === "function") {
        return TextDetector.create();
      }
      return new TextDetector();
    })().catch((err) => {
      textDetectorPromise = null;
      throw err;
    });
  }

  return textDetectorPromise;
}

function sortDetectedBlocksToText(blocks = []) {
  const valid = blocks
    .map((b) => ({
      text: String(b?.rawValue || "")
        .replace(/\s+/g, " ")
        .trim(),
      x: Number(b?.boundingBox?.x) || 0,
      y: Number(b?.boundingBox?.y) || 0,
      h: Math.max(8, Number(b?.boundingBox?.height) || 14),
    }))
    .filter((b) => b.text);

  if (!valid.length) return { text: "", blockCount: 0 };

  valid.sort((a, b) => a.y - b.y || a.x - b.x);

  const rows = [];
  for (const item of valid) {
    const centerY = item.y + item.h / 2;
    let targetRow = null;

    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const tol = Math.max(8, Math.min(row.avgH, item.h) * 0.65);
      if (Math.abs(centerY - row.avgCenterY) <= tol) {
        targetRow = row;
        break;
      }
      if (centerY - row.avgCenterY > Math.max(row.avgH, item.h) * 2) {
        break;
      }
    }

    if (targetRow) {
      targetRow.items.push(item);
      const n = targetRow.items.length;
      targetRow.avgCenterY = (targetRow.avgCenterY * (n - 1) + centerY) / n;
      targetRow.avgH = (targetRow.avgH * (n - 1) + item.h) / n;
    } else {
      rows.push({ avgCenterY: centerY, avgH: item.h, items: [item] });
    }
  }

  const lines = rows.map((row) =>
    row.items
      .sort((a, b) => a.x - b.x)
      .map((i) => i.text)
      .join(" "),
  );

  return { text: lines.join("\n"), blockCount: valid.length };
}

export async function extractTextFromBlob(blob, { maxChars = 6000 } = {}) {
  if (!blob) return { text: "", blockCount: 0, truncated: false };
  const detector = await getTextDetector();
  const bitmap = await createImageBitmap(blob);

  try {
    const rawBlocks = await detector.detect(bitmap);
    const { text, blockCount } = sortDetectedBlocksToText(rawBlocks);
    if (text.length > maxChars) {
      return { text: text.slice(0, maxChars), blockCount, truncated: true };
    }
    return { text, blockCount, truncated: false };
  } catch (err) {
    textDetectorPromise = null;
    throw err;
  } finally {
    bitmap.close();
  }
}
