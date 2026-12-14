// Zero-chat-token Dedicated Task APIs: Summarizer (default model — no preference
// override), Rewriter, Writer, Proofreader, transparent SV ↔ EN bridge,
// compaction/headline helpers, and OCR → Writing pipeline.
// Strictly DOM-free; imports core.js, tabs.js, bridge.js.

import {
  detectLanguage,
  extractTextFromBlob,
  isTextDetectorSupported,
  isUserGestureError,
  translateText,
  warmSwedishTranslators,
} from "./bridge.js";
import { truncate } from "./core.js";
import { buildProofreadDiffSegments } from "./render.js";

const WRITER_TONE_MAP = {
  formal: "formal",
  "more-formal": "formal",
  neutral: "neutral",
  "as-is": "neutral",
  casual: "casual",
  "more-casual": "casual",
};

const REWRITER_TONE_MAP = {
  formal: "more-formal",
  "more-formal": "more-formal",
  neutral: "as-is",
  "as-is": "as-is",
  casual: "more-casual",
  "more-casual": "more-casual",
};

const STANDARD_LENGTH_MAP = {
  short: "short",
  shorter: "short",
  medium: "medium",
  "as-is": "medium",
  long: "long",
  longer: "long",
};

const REWRITER_LENGTH_MAP = {
  short: "shorter",
  shorter: "shorter",
  medium: "as-is",
  "as-is": "as-is",
  long: "longer",
  longer: "longer",
};

function attachDownloadMonitor(onStatus) {
  return (monitor) => {
    monitor.addEventListener("downloadprogress", (e) => {
      const pct = Math.round((e.loaded || 0) * 100);
      onStatus?.(`Downloading on-device model (${pct}%)...`);
    });
  };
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
  const writerTone = WRITER_TONE_MAP[tone] || "neutral";
  const rewriterTone = REWRITER_TONE_MAP[tone] || "as-is";
  const standardLen = STANDARD_LENGTH_MAP[length] || "medium";
  const rewriterLen = REWRITER_LENGTH_MAP[length] || "as-is";
  const monitor = attachDownloadMonitor(onStatus);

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

  let sessionResult;
  if (task === "summarize") {
    if (typeof Summarizer === "undefined") {
      throw new Error(
        "Summarizer API unavailable. Check chrome://flags/#summarizer-api.",
      );
    }
    // Let Summarizer use its default model (no preference flag)
    const availabilityOptions = {
      type: summaryType,
      format: "markdown",
      length: standardLen,
      expectedInputLanguages: [taskLang],
      ...(workingContext ? { expectedContextLanguages: [taskLang] } : {}),
      outputLanguage: taskLang,
    };
    sessionResult = await runStreamingTaskSession({
      api: Summarizer,
      apiName: "Summarizer",
      availabilityOptions,
      createOptions: {
        ...availabilityOptions,
        monitor,
        ...(signal ? { signal } : {}),
      },
      allowDownload,
      text: workingText,
      runOpts,
      getStream: (inst, input, opts) => inst.summarizeStreaming(input, opts),
      signal,
      onChunk: streamChunk,
    });
  } else if (task === "rewrite") {
    if (typeof Rewriter === "undefined") {
      throw new Error(
        "Rewriter API unavailable. Check chrome://flags/#rewriter-api.",
      );
    }
    const availabilityOptions = {
      tone: rewriterTone,
      format: "markdown",
      length: rewriterLen,
      expectedInputLanguages: [taskLang],
      ...(workingContext ? { expectedContextLanguages: [taskLang] } : {}),
      outputLanguage: taskLang,
    };
    sessionResult = await runStreamingTaskSession({
      api: Rewriter,
      apiName: "Rewriter",
      availabilityOptions,
      createOptions: {
        ...availabilityOptions,
        monitor,
        ...(signal ? { signal } : {}),
      },
      allowDownload,
      text: workingText,
      runOpts,
      getStream: (inst, input, opts) => inst.rewriteStreaming(input, opts),
      signal,
      onChunk: streamChunk,
    });
  } else if (task === "write") {
    if (typeof Writer === "undefined") {
      throw new Error(
        "Writer API unavailable. Check chrome://flags/#writer-api.",
      );
    }
    const availabilityOptions = {
      tone: writerTone,
      format: "markdown",
      length: standardLen,
      expectedInputLanguages: [taskLang],
      ...(workingContext ? { expectedContextLanguages: [taskLang] } : {}),
      outputLanguage: taskLang,
    };
    sessionResult = await runStreamingTaskSession({
      api: Writer,
      apiName: "Writer",
      availabilityOptions,
      createOptions: {
        ...availabilityOptions,
        monitor,
        ...(signal ? { signal } : {}),
      },
      allowDownload,
      text: workingText,
      runOpts,
      getStream: (inst, input, opts) => inst.writeStreaming(input, opts),
      signal,
      onChunk: streamChunk,
    });
  } else {
    throw new Error(`Unknown task: ${task}`);
  }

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
