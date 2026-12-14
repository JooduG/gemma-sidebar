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

  const budget = Math.max(64, Math.floor(quota * 0.9));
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
    const nextLen = Math.max(200, Math.floor(candidate.length * ratio));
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
}) {
  const avail = await api.availability(availabilityOptions);
  if (avail === "unavailable") {
    throw new Error(`${apiName} is unavailable for these options.`);
  }
  if (avail === "downloadable" && !allowDownload) {
    return {
      notice: `${apiName} model download is required. Click to start the download.`,
      text: "",
      trimmed: false,
    };
  }

  const instance = await api.create(createOptions);
  try {
    const fitted = await fitTextToQuota(instance, text, runOpts);
    const stream = getStream(instance, fitted.text, runOpts);
    let output = "";
    for await (const chunk of stream) {
      if (signal?.aborted) break;
      output += chunk;
      onChunk?.(output);
    }
    return { notice: null, text: output, trimmed: fitted.trimmed };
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
  const mainLang = await detectLanguage(text, { onStatus });
  const ctxLang = steeringContext
    ? await detectLanguage(steeringContext, { onStatus })
    : { isSwedish: false };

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
    if (avail === "downloadable" && !allowDownload) {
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
  const bridgeOutputToSv = mainLang.isSwedish;
  const needsSvBridge = mainLang.isSwedish || ctxLang.isSwedish;

  if (needsSvBridge) {
    onStatus?.("Swedish detected · preparing local SV↔EN translator...");
    let translatorReady = false;

    if (allowDownload) {
      const warm = await warmSwedishTranslators({ onStatus });
      if (warm.needsUserGesture) {
        return {
          kind: "notice",
          needsUserGesture: true,
          retryable: true,
          text:
            warm.error ||
            "Swedish detected, and Chrome needs a direct click to download the local EN↔SV translator. Click below to start the download.",
          bridgedFromSv: false,
        };
      }
      translatorReady = warm.ready;
    } else {
      translatorReady = true;
    }

    if (translatorReady) {
      try {
        if (mainLang.isSwedish) {
          onStatus?.("Swedish detected · translating SV → EN...");
          const translatedMain = await translateText(workingText, "sv", "en", {
            preserveMarkdown: false,
            onlyIfAvailable: !allowDownload,
            onStatus,
            signal,
          });
          if (translatedMain) workingText = translatedMain;
        }
        if (ctxLang.isSwedish && workingContext) {
          const translatedCtx = await translateText(
            workingContext,
            "sv",
            "en",
            {
              preserveMarkdown: false,
              onlyIfAvailable: !allowDownload,
              onStatus,
              signal,
            },
          );
          if (translatedCtx) workingContext = translatedCtx;
        }
        onStatus?.(`Running ${task} locally in EN...`);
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
  }

  const streamChunk = bridgeOutputToSv ? null : onChunk;
  const taskLang = needsSvBridge ? "en" : lang;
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
  });

  if (sessionResult.notice) {
    return {
      kind: "notice",
      text: sessionResult.notice,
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
        onlyIfAvailable: !allowDownload,
        onStatus,
        onProgressText: onChunk,
        signal,
      });
      if (translatedOut) {
        finalText = translatedOut;
        bridgedFromSv = true;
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

  return { kind: "markdown", text: finalText, trimmed, bridgedFromSv };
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
    signal,
    onChunk,
    onStatus,
  });

  return { ...taskResult, ocr };
}
