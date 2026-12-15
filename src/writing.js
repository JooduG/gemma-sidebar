// Zero-chat-token Dedicated Task APIs: Summarizer (default model — no preference
// override), Rewriter, Writer, Proofreader, transparent SV ↔ EN bridge,
// compaction/headline helpers, and OCR → Writing pipeline.
// Strictly DOM-free; imports core.js, tabs.js, bridge.js.

import {
  attachProgress,
  detectLanguage,
  extractTextFromBlob,
  isTextDetectorSupported,
  isUserGestureError,
  translateText,
  warmSwedishTranslators,
} from "./bridge.js";
import { truncate } from "./core.js";
import { buildProofreadDiffSegments } from "./render.js";

// Single normalization table for the two shared <select> vocabularies
// (writer/rewriter tone, standard/rewriter length). One lookup each,
// instead of four parallel maps saying the same thing.
const summaryCache = new Map();

const STYLE_TABLE = {
  tones: {
    formal: { writer: "formal", rewriter: "more-formal" },
    "more-formal": { writer: "formal", rewriter: "more-formal" },
    neutral: { writer: "neutral", rewriter: "as-is" },
    "as-is": { writer: "neutral", rewriter: "as-is" },
    casual: { writer: "casual", rewriter: "more-casual" },
    "more-casual": { writer: "casual", rewriter: "more-casual" },
  },
  lengths: {
    short: { standard: "short", rewriter: "shorter" },
    shorter: { standard: "short", rewriter: "shorter" },
    medium: { standard: "medium", rewriter: "as-is" },
    "as-is": { standard: "medium", rewriter: "as-is" },
    long: { standard: "long", rewriter: "longer" },
    longer: { standard: "long", rewriter: "longer" },
  },
};

function writerToneFor(tone) {
  return STYLE_TABLE.tones[tone]?.writer || "neutral";
}

function rewriterToneFor(tone) {
  return STYLE_TABLE.tones[tone]?.rewriter || "as-is";
}

function standardLengthFor(length) {
  return STYLE_TABLE.lengths[length]?.standard || "medium";
}

function rewriterLengthFor(length) {
  return STYLE_TABLE.lengths[length]?.rewriter || "as-is";
}

async function fitTextToQuota(instance, text, runOpts = {}) {
  const quota = Number(instance?.inputQuota);
  if (
    !Number.isFinite(quota) ||
    quota <= 0 ||
    typeof instance?.measureInputUsage !== "function"
  ) {
    return {
      text,
      quota: Number.isFinite(quota) ? quota : null,
      usage: null,
      trimmed: false,
    };
  }

  const budget = Math.max(1, Math.floor(quota * 0.9));
  let candidate = text;
  let usage = null;
  let trimmed = false;

  for (let i = 0; i < 4; i++) {
    try {
      usage = await instance.measureInputUsage(candidate, runOpts);
    } catch {
      return { text: candidate, quota, usage: null, trimmed };
    }
    if (!Number.isFinite(usage) || usage <= budget) {
      return { text: candidate, quota, usage, trimmed };
    }
    const ratio = (budget / usage) * 0.92;
    const nextLen = Math.max(
      1,
      Math.min(candidate.length - 1, Math.floor(candidate.length * ratio)),
    );
    if (nextLen >= candidate.length) break;
    candidate = candidate.slice(0, nextLen);
    trimmed = true;
  }

  return { text: candidate, quota, usage, trimmed };
}

async function runStreamingTaskSession({
  api,
  apiName,
  availabilityOptions,
  createOptions,
  allowDownload,
  text,
  runOpts,
  getStream,
  signal,
  onChunk,
  onStatus,
}) {
  const avail = await api.availability(availabilityOptions);
  if (avail === "unavailable") {
    throw new Error(`${apiName} is unavailable for these options.`);
  }
  if (avail !== "available") {
    return {
      notice:
        avail === "downloading"
          ? `${apiName} model is downloading.`
          : `${apiName} model needs to be downloaded.`,
      prepareModel: allowDownload
        ? async (onStatus) => {
            const prepared = await api.create({
              ...availabilityOptions,
              monitor: attachProgress(apiName, onStatus),
            });
            prepared.destroy?.();
          }
        : null,
      text: "",
      trimmed: false,
    };
  }

  signal?.throwIfAborted();
  const instance = await api.create(createOptions);
  try {
    const collect = async (input, progress) => {
      signal?.throwIfAborted();
      let output = "";
      for await (const chunk of getStream(instance, input, runOpts)) {
        signal?.throwIfAborted();
        output += chunk;
        progress?.(output);
      }
      signal?.throwIfAborted();
      return output;
    };
    const fitted = await fitTextToQuota(instance, text, runOpts);
    if (!fitted.trimmed || apiName !== "Summarizer") {
      return {
        notice: null,
        text: await collect(fitted.text, onChunk),
        trimmed: fitted.trimmed,
      };
    }
    let remaining = text;
    const parts = [];
    while (remaining.trim() && parts.length < 40) {
      signal?.throwIfAborted();
      const piece = await fitTextToQuota(instance, remaining, runOpts);
      let length = piece.text.length;
      if (piece.trimmed) {
        const boundary =
          Math.max(piece.text.lastIndexOf("\n"), piece.text.lastIndexOf(". ")) +
          1;
        if (boundary >= length * 0.65) length = boundary;
      }
      if (!length)
        throw new Error("The summary context leaves no room for article text.");
      onStatus?.(`Summarizing article section ${parts.length + 1}…`);
      parts.push(await collect(remaining.slice(0, length)));
      remaining = remaining.slice(length);
    }
    const joined = parts.join("\n\n");
    const synthesis = await fitTextToQuota(instance, joined, runOpts);
    const output = synthesis.trimmed ? joined : await collect(joined, onChunk);
    return {
      notice: null,
      text: remaining.trim()
        ? output + "\n\n*Partial: the article exceeded the processing limit.*"
        : output,
      trimmed: Boolean(remaining.trim()),
    };
  } finally {
    instance.destroy?.();
  }
}

// ---------- Dedicated Task Runner (with Silent SV ↔ EN Bridge) ----------

// One row per streaming task API: they differ only in availability check,
// option shape, and streaming method — everything else is shared.
const DEDICATED_TASK_DEFS = {
  summarize: {
    apiName: "Summarizer",
    flag: "#summarizer-api",
    streamMethod: "summarizeStreaming",
    // Let Summarizer use its default model (no preference flag)
    buildOptions: ({ summaryType, standardLen, taskLang, workingContext }) => ({
      type: summaryType,
      format: "markdown",
      length: standardLen,
      expectedInputLanguages: [taskLang],
      ...(workingContext ? { expectedContextLanguages: [taskLang] } : {}),
      outputLanguage: taskLang,
    }),
  },
  rewrite: {
    apiName: "Rewriter",
    flag: "#rewriter-api",
    streamMethod: "rewriteStreaming",
    buildOptions: ({
      rewriterTone,
      rewriterLen,
      taskLang,
      workingContext,
    }) => ({
      tone: rewriterTone,
      format: "markdown",
      length: rewriterLen,
      expectedInputLanguages: [taskLang],
      ...(workingContext ? { expectedContextLanguages: [taskLang] } : {}),
      outputLanguage: taskLang,
    }),
  },
  write: {
    apiName: "Writer",
    flag: "#writer-api",
    streamMethod: "writeStreaming",
    buildOptions: ({ writerTone, standardLen, taskLang, workingContext }) => ({
      tone: writerTone,
      format: "markdown",
      length: standardLen,
      expectedInputLanguages: [taskLang],
      ...(workingContext ? { expectedContextLanguages: [taskLang] } : {}),
      outputLanguage: taskLang,
    }),
  },
};

export async function runDedicatedTask({
  task,
  text = "",
  context = "",
  contextNote = "",
  summaryType = "key-points",
  tone = "neutral",
  length = "medium",
  lang = "en",
  allowDownload = true,
  sourceLanguage = "auto",
  cacheSummary = false,
  signal = null,
  onChunk = null,
  onStatus = null,
}) {
  const steeringContext = String(context || contextNote || "").trim();
  const writerTone = writerToneFor(tone);
  const rewriterTone = rewriterToneFor(tone);
  const standardLen = standardLengthFor(length);
  const rewriterLen = rewriterLengthFor(length);
  const monitor = attachProgress("on-device model", onStatus);

  // Detect Swedish before running English-only task APIs
  const mainLang =
    sourceLanguage === "auto"
      ? await detectLanguage(text, { onStatus, signal })
      : { lang: sourceLanguage, isSwedish: sourceLanguage === "sv" };
  const ctxLang = steeringContext
    ? await detectLanguage(steeringContext, { onStatus, signal })
    : { isSwedish: false };

  signal?.throwIfAborted();
  if (task === "proofread") {
    if (mainLang.isSwedish) {
      return {
        kind: "notice",
        text: "Swedish text detected — Chrome's Proofreader API is English-only, and round-tripping SV → EN → SV would rewrite phrasing rather than proofread Swedish. Use Rewrite or ask Gemma in Chat instead.",
        bridgedFromSv: false,
      };
    }

    if (typeof Proofreader === "undefined") {
      throw new Error(
        "Proofreader API unavailable. Check chrome://flags/#proofreader-api.",
      );
    }

    const availOpts = { expectedInputLanguages: [lang] };
    const avail = await Proofreader.availability(availOpts);
    if (avail === "unavailable") {
      throw new Error(`Proofreader is unavailable for language "${lang}".`);
    }
    if (avail !== "available" && !allowDownload) {
      return {
        kind: "notice",
        text: "Proofreader model download is required. Click to start the download.",
        bridgedFromSv: false,
      };
    }

    const proofreader = await Proofreader.create({
      ...availOpts,
      monitor,
      ...(signal ? { signal } : {}),
    });
    try {
      const runOpts = signal ? { signal } : {};
      const fitted = await fitTextToQuota(proofreader, text, runOpts);
      const result = await proofreader.proofread(fitted.text, runOpts);
      const correctedInput = result?.correctedInput ?? fitted.text;
      const corrections = Array.isArray(result?.corrections)
        ? result.corrections
        : [];
      return {
        kind: "proofread",
        original: fitted.text,
        text: correctedInput,
        corrections,
        diffSegments: buildProofreadDiffSegments(
          fitted.text,
          correctedInput,
          corrections,
        ),
        trimmed: fitted.trimmed,
        bridgedFromSv: false,
      };
    } finally {
      proofreader.destroy?.();
    }
  }

  // Bridge Swedish input (or Swedish steering context) transparently via local Translator
  let workingText = text;
  let workingContext = steeringContext;
  const nativeSwedish =
    task === "summarize" &&
    mainLang.isSwedish &&
    (!steeringContext ||
      ctxLang.isSwedish ||
      /^Webpage title: [^|]+$/.test(steeringContext)) &&
    (await globalThis.Summarizer?.availability?.({
      type: summaryType,
      format: "markdown",
      length: standardLen,
      expectedInputLanguages: ["sv"],
      outputLanguage: "sv",
      ...(steeringContext ? { expectedContextLanguages: ["sv"] } : {}),
    }).catch(() => "unavailable")) === "available";
  signal?.throwIfAborted();
  const bridgeOutputToSv = mainLang.isSwedish && !nativeSwedish;
  const needsSvBridge =
    !nativeSwedish && (mainLang.isSwedish || ctxLang.isSwedish);

  if (needsSvBridge) {
    const translationOptions = { onlyIfAvailable: true, onStatus, signal };
    const missingPack = () => ({
      kind: "notice",
      text: "Swedish input needs the local SV↔EN language packs.",
      prepareModel: allowDownload
        ? async (onStatus) => {
            const warm = await warmSwedishTranslators({ onStatus });
            if (!warm.ready)
              throw new Error(
                warm.error || "Swedish language packs are unavailable.",
              );
          }
        : null,
      bridgedFromSv: false,
    });
    if (mainLang.isSwedish) {
      onStatus?.("Translating Swedish input locally…");
      workingText = await translateText(text, "sv", "en", translationOptions);
      if (!workingText) return missingPack();
    }
    if (ctxLang.isSwedish && steeringContext) {
      workingContext = await translateText(
        steeringContext,
        "sv",
        "en",
        translationOptions,
      );
      if (!workingContext) return missingPack();
    }
  }

  const streamChunk = bridgeOutputToSv ? null : onChunk;
  const taskLang = nativeSwedish ? "sv" : needsSvBridge ? "en" : lang;
  const runOpts = {
    ...(workingContext ? { context: workingContext } : {}),
    ...(signal ? { signal } : {}),
  };

  const def = DEDICATED_TASK_DEFS[task];
  if (!def) {
    throw new Error(`Unknown task: ${task}`);
  }
  const api = globalThis[def.apiName];
  if (typeof api === "undefined") {
    throw new Error(
      `${def.apiName} API unavailable. Check chrome://flags/${def.flag}.`,
    );
  }
  const availabilityOptions = def.buildOptions({
    summaryType,
    writerTone,
    rewriterTone,
    standardLen,
    rewriterLen,
    taskLang,
    workingContext,
  });
  let cacheKey;
  if (task === "summarize" && cacheSummary && globalThis.crypto?.subtle) {
    const input = JSON.stringify([
      text,
      steeringContext,
      sourceLanguage,
      summaryType,
      standardLen,
      taskLang,
      nativeSwedish,
    ]);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(input),
    );
    cacheKey = new Uint8Array(digest).join(".");
    signal?.throwIfAborted();
    const cached = summaryCache.get(cacheKey);
    if (cached && cached.expires > Date.now())
      return { ...cached.result, cached: true };
  }
  const sessionResult = await runStreamingTaskSession({
    api,
    apiName: def.apiName,
    availabilityOptions,
    createOptions: {
      ...availabilityOptions,
      monitor,
      ...(signal ? { signal } : {}),
    },
    allowDownload,
    text: workingText,
    runOpts,
    getStream: (inst, input, opts) => inst[def.streamMethod](input, opts),
    signal,
    onChunk: streamChunk,
    onStatus,
  });

  if (sessionResult.notice) {
    return {
      kind: "notice",
      text: sessionResult.notice,
      prepareModel: sessionResult.prepareModel,
      bridgedFromSv: false,
    };
  }

  const englishResult = sessionResult.text;
  const trimmed = sessionResult.trimmed;

  let finalText = englishResult;
  let bridgedFromSv = false;

  if (bridgeOutputToSv && englishResult.trim() && !signal?.aborted) {
    onStatus?.("Translating result EN → SV...");
    try {
      const translatedOut = await translateText(englishResult, "en", "sv", {
        preserveMarkdown: true,
        onlyIfAvailable: true,
        onStatus,
        onProgressText: onChunk,
        signal,
      });
      if (translatedOut) {
        finalText = translatedOut;
        bridgedFromSv = true;
      } else {
        finalText =
          "*English result: Swedish output translation was unavailable.*\n\n" +
          englishResult;
      }
    } catch (err) {
      if (isUserGestureError(err)) {
        return {
          kind: "notice",
          needsUserGesture: true,
          retryable: true,
          text: err.message,
          bridgedFromSv: false,
        };
      }
      throw err;
    }
  }

  const result = {
    kind: "markdown",
    text: finalText,
    trimmed,
    bridgedFromSv,
    lang: bridgedFromSv ? "sv" : taskLang,
  };
  if (
    cacheKey &&
    !signal?.aborted &&
    !trimmed &&
    (!bridgeOutputToSv || bridgedFromSv)
  ) {
    summaryCache.delete(cacheKey);
    if (summaryCache.size >= 12)
      summaryCache.delete(summaryCache.keys().next().value);
    summaryCache.set(cacheKey, { result, expires: Date.now() + 120000 });
  }
  return result;
}

// ---------- Headless Helpers for Compaction, Group Naming & OCR → Writing ----------

export async function summarizeForCompaction(
  transcript,
  { signal = null, onStatus = null } = {},
) {
  const input = String(transcript || "").trim();
  if (!input) return "";

  const res = await runDedicatedTask({
    task: "summarize",
    text: input,
    context:
      "Compact earlier assistant conversation turns into factual key points, decisions, tab IDs, and open questions.",
    summaryType: "key-points",
    length: "medium",
    allowDownload: false,
    signal,
    onStatus,
  });

  return res.text?.trim() || "";
}

export async function generateShortHeadline(
  text,
  {
    context = "",
    contextNote = "",
    fallback = "Tab Group",
    signal = null,
  } = {},
) {
  const input = String(text || "").trim();
  if (!input) return fallback;

  try {
    const res = await runDedicatedTask({
      task: "summarize",
      text: input,
      context:
        context ||
        contextNote ||
        "Generate a concise 2 to 4 word Chrome tab group label for these related tabs.",
      summaryType: "headline",
      length: "short",
      allowDownload: false,
      signal,
    });

    const cleaned = String(res.text || "")
      .replace(/^[#*\-\s"'`]+/, "")
      .replace(/["'`.\s]+$/, "")
      .split(/\r?\n/)[0]
      .trim();

    return cleaned ? truncate(cleaned, 32) : fallback;
  } catch {
    return fallback;
  }
}

export async function ocrToWriting(
  blob,
  {
    task = "summarize",
    maxOcrChars = 8000,
    context = "",
    contextNote = "",
    summaryType = "key-points",
    tone = "neutral",
    length = "medium",
    lang = "en",
    sourceLanguage = "auto",
    signal = null,
    onChunk = null,
    onStatus = null,
  } = {},
) {
  if (!blob) {
    return {
      kind: "notice",
      text: "No image blob provided for OCR.",
      ocr: { text: "", blockCount: 0, truncated: false },
    };
  }

  if (!isTextDetectorSupported()) {
    return {
      kind: "notice",
      text: "Local OCR (TextDetector) is unavailable in this Chrome build.",
      ocr: { text: "", blockCount: 0, truncated: false },
    };
  }

  onStatus?.("Running local OCR on full-res capture...");
  const ocr = await extractTextFromBlob(blob, { maxChars: maxOcrChars });

  if (!ocr.text.trim()) {
    return {
      kind: "notice",
      text: "No readable text was detected in this image by local OCR.",
      ocr,
    };
  }

  signal?.throwIfAborted();
  const effectiveTask = ["summarize", "rewrite", "proofread"].includes(task)
    ? task
    : "summarize";

  const steering = String(context || contextNote || "").trim();
  const taskResult = await runDedicatedTask({
    task: effectiveTask,
    text: ocr.text,
    context: steering || "Source text extracted via local full-resolution OCR.",
    summaryType,
    tone,
    length,
    lang,
    sourceLanguage,
    signal,
    onChunk,
    onStatus,
  });

  return { ...taskResult, ocr };
}
