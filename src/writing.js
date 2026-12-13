// Zero-chat-token Dedicated Task APIs: Summarizer (default model — no preference
// override), Rewriter, Writer, Proofreader, transparent SV ↔ EN bridge,
// compaction/headline helpers, and OCR → Writing pipeline.
// Strictly DOM-free; imports core.js, tabs.js, bridge.js.

import {
  detectLanguage,
  extractTextFromBlob,
  isUserGestureError,
  translateText,
  warmSwedishTranslators,
} from "./bridge.js";
import { renderProofreadDiffHtml, truncate } from "./core.js";
import { getSelectionOrPage } from "./tabs.js";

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

// Chrome 159 Task APIs operate in English; Swedish is bridged via Translator.
export async function probeSwedishSupport() {
  return { summarize: false, rewrite: false, write: false, proofread: false };
}

export { getSelectionOrPage };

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
  const ctxLang =
    steeringContext ?
      await detectLanguage(steeringContext, { onStatus })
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

    const opts = {
      expectedInputLanguages: [lang],
      monitor,
      ...(signal ? { signal } : {}),
    };

    const avail = await Proofreader.availability(opts);
    if (avail === "unavailable") {
      throw new Error(`Proofreader is unavailable for language "${lang}".`);
    }

    const proofreader = await Proofreader.create(opts);
    try {
      const result = await proofreader.proofread(
        text,
        signal ? { signal } : undefined,
      );
      const correctedInput = result?.correctedInput ?? text;
      const corrections =
        Array.isArray(result?.corrections) ? result.corrections : [];
      return {
        kind: "proofread",
        original: text,
        text: correctedInput,
        corrections,
        diffHtml: renderProofreadDiffHtml(text, correctedInput, corrections),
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
  let englishResult = "";
  let trimmed = false;

  if (task === "summarize") {
    if (typeof Summarizer === "undefined") {
      throw new Error(
        "Summarizer API unavailable. Check chrome://flags/#summarizer-api.",
      );
    }

    // Let Summarizer use its default model (no preference flag)
    const opts = {
      type: summaryType,
      format: "markdown",
      length: standardLen,
      expectedInputLanguages: [lang],
      ...(workingContext ? { expectedContextLanguages: [lang] } : {}),
      outputLanguage: lang,
      monitor,
      ...(signal ? { signal } : {}),
    };

    const avail = await Summarizer.availability(opts);
    if (avail === "unavailable") {
      throw new Error(
        `Summarizer is unavailable for these options (lang=${lang}, type=${summaryType}).`,
      );
    }

    const summarizer = await Summarizer.create(opts);
    try {
      const runOpts = {
        ...(workingContext ? { context: workingContext } : {}),
        ...(signal ? { signal } : {}),
      };

      const fitted = await fitTextToQuota(summarizer, workingText, runOpts);
      trimmed = fitted.trimmed;
      const stream = summarizer.summarizeStreaming(fitted.text, runOpts);
      for await (const chunk of stream) {
        if (signal?.aborted) break;
        englishResult += chunk;
        streamChunk?.(englishResult);
      }
    } finally {
      summarizer.destroy?.();
    }
  } else if (task === "rewrite") {
    if (typeof Rewriter === "undefined") {
      throw new Error(
        "Rewriter API unavailable. Check chrome://flags/#rewriter-api.",
      );
    }

    const opts = {
      tone: rewriterTone,
      format: "markdown",
      length: rewriterLen,
      expectedInputLanguages: [lang],
      ...(workingContext ? { expectedContextLanguages: [lang] } : {}),
      outputLanguage: lang,
      monitor,
      ...(signal ? { signal } : {}),
    };

    const avail = await Rewriter.availability(opts);
    if (avail === "unavailable") {
      throw new Error(
        `Rewriter is unavailable for these options (lang=${lang}).`,
      );
    }

    const rewriter = await Rewriter.create(opts);
    try {
      const runOpts = {
        ...(workingContext ? { context: workingContext } : {}),
        ...(signal ? { signal } : {}),
      };
      const fitted = await fitTextToQuota(rewriter, workingText, runOpts);
      trimmed = fitted.trimmed;
      const stream = rewriter.rewriteStreaming(fitted.text, runOpts);
      for await (const chunk of stream) {
        if (signal?.aborted) break;
        englishResult += chunk;
        streamChunk?.(englishResult);
      }
    } finally {
      rewriter.destroy?.();
    }
  } else if (task === "write") {
    if (typeof Writer === "undefined") {
      throw new Error(
        "Writer API unavailable. Check chrome://flags/#writer-api.",
      );
    }

    const opts = {
      tone: writerTone,
      format: "markdown",
      length: standardLen,
      expectedInputLanguages: [lang],
      ...(workingContext ? { expectedContextLanguages: [lang] } : {}),
      outputLanguage: lang,
      monitor,
      ...(signal ? { signal } : {}),
    };

    const avail = await Writer.availability(opts);
    if (avail === "unavailable") {
      throw new Error(
        `Writer is unavailable for these options (lang=${lang}).`,
      );
    }

    const writer = await Writer.create(opts);
    try {
      const stream = writer.writeStreaming(workingText, {
        ...(workingContext ? { context: workingContext } : {}),
        ...(signal ? { signal } : {}),
      });
      for await (const chunk of stream) {
        if (signal?.aborted) break;
        englishResult += chunk;
        streamChunk?.(englishResult);
      }
    } finally {
      writer.destroy?.();
    }
  } else {
    throw new Error(`Unknown task: ${task}`);
  }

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

  onStatus?.("Running local OCR on full-res capture...");
  const ocr = await extractTextFromBlob(blob, { maxChars: maxOcrChars });

  if (!ocr.text.trim()) {
    return {
      kind: "notice",
      text: "No readable text was detected in this image by local OCR.",
      ocr,
    };
  }

  const effectiveTask =
    ["summarize", "rewrite", "proofread"].includes(task) ? task : "summarize";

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
