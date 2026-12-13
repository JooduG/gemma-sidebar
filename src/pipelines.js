// Headless execution pipelines for Chat, Summarize, Write, Rewrite, Proofread,
// Auto-Group, and Find Duplicates. Zero DOM dependencies.

import {
  isUserGestureError,
  warmSwedishTranslators,
} from "./bridge.js";
import {
  captureActiveTabAsset,
  extractCaptureContext,
  releaseCaptureAsset,
} from "./capture.js";
import {
  CAPTURE_SPARSE_DOM_CHARS,
  truncate,
  VALID_GROUP_COLORS,
} from "./core.js";
import { isCrashBreakerError } from "./llm.js";
import {
  clusterOpenTabs,
  findSemanticDuplicateTabs,
  getTabTopChunks,
  semanticSearchTabs,
} from "./semantic.js";
import {
  closeTabs,
  findExactDuplicateTabs,
  getActiveSelectionText,
  getActiveTabInfo,
  getPageText,
  groupTabs,
  readMultipleTabs,
} from "./tabs.js";
import {
  generateShortHeadline,
  ocrToWriting,
  runDedicatedTask,
} from "./writing.js";

const GROUP_COLOR_PALETTE = [...VALID_GROUP_COLORS].filter((c) => c !== "grey");

export const SUMMARIZE_LABELS = {
  "key-points": "Key Points",
  tldr: "TL;DR",
  headline: "Headline",
  teaser: "Teaser",
};

export const REWRITE_TONE_LABELS = {
  "more-formal": "More formal",
  "as-is": "Same tone",
  "more-casual": "More casual",
};

export const LENGTH_LABELS = {
  short: "Short",
  shorter: "Shorter",
  medium: "Medium",
  "as-is": "Same length",
  long: "Long",
  longer: "Longer",
};

export function collectSourceTabsFromToolData(name, data) {
  if (!data || typeof data !== "object") return [];
  const tabs = [];
  const pushTab = (item) => {
    const id = item?.tabId ?? item?.id;
    if (typeof id !== "number") return;
    tabs.push({
      id,
      title: item.title || "(untitled)",
      url: item.url || "",
      isInactive: Boolean(item.isInactive),
    });
  };

  if (name === "search_memory" && Array.isArray(data.tabs)) {
    data.tabs.forEach(pushTab);
  } else if (name === "read_tabs" && Array.isArray(data.tabs)) {
    data.tabs.forEach(pushTab);
  } else if (name === "list_tabs" && Array.isArray(data.tabs)) {
    data.tabs.forEach(pushTab);
  } else if (name === "organize_tabs" && Array.isArray(data.clusters)) {
    for (const c of data.clusters) {
      if (Array.isArray(c.tabs)) c.tabs.forEach(pushTab);
    }
  }
  return tabs;
}

// ---------- Shared Translator Warmup & Dedicated Task Runner ----------

function makeTranslatorRetryNotice({
  chat,
  runAgain,
  taskLabel,
}) {
  chat.postNotice(
    `Click below to download the local Swedish ↔ English translator and ${taskLabel}.`,
    {
      actionLabel: "Download & Retry",
      onAction: async () => {
        const warm = await warmSwedishTranslators({
          onStatus: (s) => chat.setStatus(s),
        });
        chat.setStatus("");
        if (!warm.ready) {
          chat.postNotice(warm.error || "Translator download cancelled.");
          return;
        }
        await runAgain();
      },
    },
  );
}

async function executeDedicatedTaskPipeline({
  chat,
  aiMsg,
  taskArgs,
  onSuccess,
  retryTaskLabel,
  runAgain,
}) {
  const controller = new AbortController();
  chat.setBusy(true, controller);
  let settled = false;

  try {
    const res = await runDedicatedTask({
      ...taskArgs,
      signal: controller.signal,
      onChunk: (txt) => aiMsg.setMarkdown(txt),
      onStatus: (s) => chat.setStatus(s),
    });

    if (res.kind === "notice") {
      aiMsg.el.remove();
      chat.postNotice(res.text);
      settled = true;
      return;
    }

    onSuccess(res);
    settled = true;
  } catch (err) {
    if (controller.signal.aborted || err?.name === "AbortError") {
      aiMsg.setMeta("Stopped");
    } else if (isUserGestureError(err)) {
      aiMsg.el.remove();
      makeTranslatorRetryNotice({
        chat,
        runAgain,
        taskLabel: retryTaskLabel,
      });
    } else {
      aiMsg.el.classList.add("is-error");
      aiMsg.setMarkdown(`**Error:** ${err?.message || String(err)}`);
    }
    settled = true;
  } finally {
    if (!settled && controller.signal.aborted) {
      aiMsg.setMeta("Stopped");
    }
    chat.setBusy(false, null);
    chat.setStatus("");
  }
}

async function runCaptureOcrWritingTask({
  chat,
  capture,
  task,
  userLabel,
  badgeText,
  extraTaskArgs = {},
  onSuccess,
}) {
  const userImageUrl = capture.objectUrl;
  chat.registerObjectUrl(userImageUrl);
  chat.appendMessage("user", userLabel, { imageUrl: userImageUrl });

  const aiMsg = chat.appendMessage("ai", "", {
    badge: badgeText,
    meta: "OCR → local",
  });

  const controller = new AbortController();
  chat.setBusy(true, controller);

  try {
    const res = await ocrToWriting(capture.blob, {
      task,
      ...extraTaskArgs,
      signal: controller.signal,
      onChunk: (txt) => aiMsg.setMarkdown(txt),
      onStatus: (s) => chat.setStatus(s),
    });

    if (res.kind === "notice") {
      aiMsg.el.remove();
      chat.postNotice(res.text);
      return;
    }

    onSuccess(res, aiMsg);
  } catch (err) {
    if (controller.signal.aborted || err?.name === "AbortError") {
      aiMsg.setMeta("Stopped");
    } else {
      aiMsg.el.classList.add("is-error");
      aiMsg.setMarkdown(`**Error:** ${err?.message || String(err)}`);
    }
  } finally {
    chat.setBusy(false, null);
    chat.setStatus("");
  }
}

// ---------- Shared Source Resolution Waterfall ----------

async function resolveSingleTabOrSelection({
  attachedTabs,
  typedText,
  maxChars = 12000,
  emptyNotice,
  onStatus,
}) {
  if (attachedTabs.length) {
    onStatus?.("Reading attached tab...");
    const readRes = await readMultipleTabs([attachedTabs[0].id], {
      maxCharsPerTab: maxChars,
    });
    const tab = readRes.tabs[0];
    let text = tab?.text || "";
    if (tab?.isInactive && text.length < 100) {
      const top = await getTabTopChunks(tab.id, typedText || "summary", {
        maxChunks: 4,
      });
      text = top.chunks.map((c) => c.text).join("\n\n") || tab.title;
    }
    return {
      text,
      sourceTabs: [attachedTabs[0]],
      sourceLabel: `@${truncate(attachedTabs[0].title, 36)}`,
    };
  }

  const sel = await getActiveSelectionText(maxChars);
  if (sel.text) {
    return {
      text: sel.text,
      sourceTabs: sel.tab ? [sel.tab] : [],
      sourceLabel: "Selection",
    };
  }

  if (typedText) {
    return { text: typedText, sourceTabs: [], sourceLabel: "Composer" };
  }

  const active = await getActiveTabInfo();
  const pageText = active?.id ? await getPageText(maxChars, active.id) : "";
  if (!pageText.trim()) {
    return { notice: emptyNotice };
  }
  return {
    text: pageText,
    sourceTabs: active ? [active] : [],
    sourceLabel: "This Tab",
  };
}

// ---------- 1. Gemma 4 Chat Pipeline ----------

export async function runGemmaChatPipeline({
  chat,
  llm,
  text,
  scope,
  attachedTabs,
  capture,
  onQuotaChange,
}) {
  let userImageUrl = null;
  if (capture) {
    userImageUrl = capture.objectUrl;
    chat.registerObjectUrl(userImageUrl);
  }

  chat.appendMessage("user", text || "(Image attached)", {
    imageUrl: userImageUrl,
    chips: attachedTabs,
  });

  const aiMsg = chat.appendMessage("ai", "", {
    badge: "Gemma 4",
    meta: "thinking...",
  });

  const controller = new AbortController();
  chat.setBusy(true, controller);

  try {
    const contextParts = [];
    const sourceTabs = [...attachedTabs];

    if (attachedTabs.length) {
      chat.setStatus(`Reading ${attachedTabs.length} attached tab(s)...`);
      const readRes = await readMultipleTabs(
        attachedTabs.map((t) => t.id),
        { maxCharsPerTab: 3600 },
      );
      for (const t of readRes.tabs) {
        if (t.isInactive && (!t.text || t.text.length < 100)) {
          const top = await getTabTopChunks(t.id, text || t.title, {
            maxChunks: 3,
          });
          const chunkText = top.chunks.map((c) => c.text).join("\n\n");
          contextParts.push(
            `[Attached Tab #${t.id} (INACTIVE/DISCARDED — ${t.status}): ${t.title} | ${t.url}]\n${chunkText || "(No cached text; focus tab to reload)"}`,
          );
        } else {
          contextParts.push(
            `[Attached Tab #${t.id}: ${t.title} | ${t.url}]\n${t.text || "(No text)"}`,
          );
        }
      }
    } else if (!capture) {
      const sel = await getActiveSelectionText(4000);
      if (sel.text) {
        contextParts.push(
          `[Highlighted Selection on ${sel.tab?.title || "Active Tab"}]\n${sel.text}`,
        );
        if (sel.tab) sourceTabs.push(sel.tab);
      } else if (scope === "view") {
        const active = await getActiveTabInfo();
        const domText = active?.id ? await getPageText(3500, active.id) : "";
        if (domText.length >= CAPTURE_SPARSE_DOM_CHARS) {
          contextParts.push(
            `[Active Tab View: ${active.title} | ${active.url}]\n${domText}`,
          );
          sourceTabs.push(active);
        } else {
          chat.setStatus("Sparse DOM — capturing active view...");
          let viewAsset = null;
          try {
            viewAsset = await captureActiveTabAsset();
            const ctx = await extractCaptureContext(viewAsset, {
              maxChars: 3500,
              onStatus: (s) => chat.setStatus(s),
            });
            if (ctx.text) {
              contextParts.push(
                `[Active Tab View (${ctx.source}): ${active?.title || ""}]\n${ctx.text}`,
              );
            }
          } catch {
            if (domText) contextParts.push(`[Active Tab View]\n${domText}`);
          } finally {
            releaseCaptureAsset(viewAsset);
          }
        }
      } else if (scope === "tab") {
        const active = await getActiveTabInfo();
        if (active?.id) {
          const domText = await getPageText(4500, active.id);
          contextParts.push(
            `[Active Tab #${active.id}: ${active.title} | ${active.url}]\n${domText || "(Restricted or empty page)"}`,
          );
          sourceTabs.push(active);
        }
      } else if (scope === "group") {
        const groupTabsList = await chat.resolveTabsForScope("group");
        if (groupTabsList.length) {
          const readRes = await readMultipleTabs(
            groupTabsList.map((t) => t.id),
            { maxCharsPerTab: 1600 },
          );
          for (const t of readRes.tabs) {
            contextParts.push(
              `[Group Tab #${t.id} (${t.status}): ${t.title}]\n${t.text || "(Inactive/empty)"}`,
            );
            sourceTabs.push(t);
          }
        }
      } else if (scope === "all") {
        const allTabsList = await chat.resolveTabsForScope("all");
        if (text) {
          const sem = await semanticSearchTabs(text, {
            limit: 4,
            onStatus: (s) => chat.setStatus(s),
          });
          if (sem.results.length) {
            for (const r of sem.results) {
              contextParts.push(
                `[Semantic Match Tab #${r.tabId} (${r.status}): ${r.title} | ${r.url}]\n${r.snippet}`,
              );
              sourceTabs.push({
                id: r.tabId,
                title: r.title,
                url: r.url,
                isInactive: r.isInactive,
              });
            }
          }
        }
        if (!contextParts.length && allTabsList.length) {
          contextParts.push(
            `[Open Tabs Overview (${allTabsList.length} tabs)]\n` +
              allTabsList
                .slice(0, 15)
                .map((t) => `- #${t.id}: ${t.title} (${t.url})`)
                .join("\n"),
          );
        }
      }
    }

    const promptText =
      contextParts.length
        ? `${contextParts.join("\n\n---\n\n")}\n\nUser request: ${text || "Analyze the attached content."}`
        : text;

    let payload = promptText;
    let needsImage = false;
    if (capture?.blob) {
      needsImage = true;
      payload = [
        {
          role: "user",
          content: [
            { type: "text", value: promptText },
            { type: "image", value: capture.blob },
          ],
        },
      ];
    }

    chat.setStatus("Gemma 4 thinking...");
    const result = await llm.runTurn({
      payload,
      needsImage,
      historyText: text || "[Image attached]",
      signal: controller.signal,
      onChunk: (fullText) => aiMsg.setMarkdown(fullText),
      onToolStart: (name, args) => aiMsg.addToolStart(name, args),
      onToolFinish: (name, res) => {
        aiMsg.finishTool(name, res);
        const toolTabs = collectSourceTabsFromToolData(name, res?.data);
        if (toolTabs.length) sourceTabs.push(...toolTabs);
      },
      onQuotaChange: (q) => onQuotaChange?.(q, llm.getSessionInfo()),
      onStatus: (s) => chat.setStatus(s),
      onCompacted: () => {
        chat.postNotice(
          "Context reached 75% and was compacted locally via 0-token Summarizer.",
        );
      },
      confirmAction: (title, details) =>
        aiMsg.askConfirmation(title, details),
    });

    if (result.aborted) {
      aiMsg.setMeta("Stopped");
    } else {
      aiMsg.setMarkdown(result.text || "(No output)");
      aiMsg.setMeta(
        result.toolCallsExecuted > 0
          ? `${result.toolCallsExecuted} tool${result.toolCallsExecuted === 1 ? "" : "s"}`
          : "local",
      );
      aiMsg.setSources(sourceTabs);
    }
  } catch (err) {
    if (controller.signal.aborted || err?.name === "AbortError") {
      aiMsg.setMeta("Stopped");
    } else if (isCrashBreakerError(err)) {
      aiMsg.el.classList.add("is-error");
      aiMsg.setMarkdown(`**On-device model unavailable**\n\n${err.message}`);
    } else {
      aiMsg.el.classList.add("is-error");
      aiMsg.setMarkdown(`**Error:** ${err?.message || String(err)}`);
    }
  } finally {
    chat.setBusy(false, null);
    chat.setStatus("");
    onQuotaChange?.(llm.getQuota(), llm.getSessionInfo());
  }
}

// ---------- 2. Summarize Pipeline (0-Token) ----------

export async function runSummarizePipeline({
  chat,
  text,
  scope,
  attachedTabs,
  capture,
  summaryType,
  length,
}) {
  const formatLabel = SUMMARIZE_LABELS[summaryType] || summaryType;
  const lenLabel = LENGTH_LABELS[length] || length;

  if (capture) {
    await runCaptureOcrWritingTask({
      chat,
      capture,
      task: "summarize",
      userLabel: text || `Summarize capture (${formatLabel}, ${lenLabel})`,
      badgeText: `0-tok · ${formatLabel}`,
      extraTaskArgs: { context: text, summaryType, length },
      onSuccess: (res, aiMsg) => {
        aiMsg.setMarkdown(res.text);
        aiMsg.setMeta(
          `OCR ${res.ocr.blockCount} blocks${res.bridgedFromSv ? " · SV↔EN" : ""}`,
        );
      },
    });
    return;
  }

  const tabsToSummarize =
    attachedTabs.length
      ? attachedTabs
      : scope === "group" || scope === "all"
        ? await chat.resolveTabsForScope(scope)
        : [];

  if (tabsToSummarize.length > 1 || scope === "group" || scope === "all") {
    if (!tabsToSummarize.length) {
      chat.postNotice(
        scope === "group"
          ? "The active tab is not in a Chrome tab group."
          : "No open non-restricted tabs to summarize.",
      );
      return;
    }

    const capped = tabsToSummarize.slice(0, 6);
    chat.appendMessage(
      "user",
      text || `Summarize ${capped.length} tabs (${formatLabel}, ${lenLabel})`,
      { chips: capped },
    );
    const aiMsg = chat.appendMessage("ai", "", {
      badge: `0-tok · ${formatLabel}`,
      meta: `${capped.length} tabs`,
    });

    const controller = new AbortController();
    chat.setBusy(true, controller);

    try {
      const readRes = await readMultipleTabs(
        capped.map((t) => t.id),
        { maxCharsPerTab: 4500 },
      );

      const perTabDigests = [];
      for (let i = 0; i < readRes.tabs.length; i++) {
        if (controller.signal.aborted) break;
        const t = readRes.tabs[i];
        chat.setStatus(
          `Summarizing tab ${i + 1}/${readRes.tabs.length}: ${truncate(t.title, 28)}...`,
        );

        let bodyText = t.text || "";
        if (t.isInactive && bodyText.length < 100) {
          const top = await getTabTopChunks(t.id, text || t.title, {
            maxChunks: 4,
          });
          bodyText = top.chunks.map((c) => c.text).join("\n\n");
        }

        if (!bodyText.trim()) {
          perTabDigests.push(
            `### ${t.title}\n*(No readable text — ${t.status})*`,
          );
          continue;
        }

        const singleRes = await runDedicatedTask({
          task: "summarize",
          text: bodyText,
          context: text || `Summarize tab "${t.title}".`,
          summaryType,
          length: "short",
          signal: controller.signal,
          onStatus: (s) => chat.setStatus(s),
        });

        if (singleRes.kind === "notice") {
          aiMsg.el.remove();
          chat.postNotice(singleRes.text);
          return;
        }

        perTabDigests.push(
          `### ${t.title}${t.isInactive ? " *(inactive)*" : ""}\n${singleRes.text}`,
        );
        aiMsg.setMarkdown(perTabDigests.join("\n\n"));
      }

      if (controller.signal.aborted) {
        aiMsg.setMeta("Stopped");
        return;
      }

      if (perTabDigests.length > 1) {
        chat.setStatus("Reducing tab digests into combined summary...");
        const reduceRes = await runDedicatedTask({
          task: "summarize",
          text: perTabDigests.join("\n\n"),
          context: text || "Synthesize these per-tab summaries.",
          summaryType,
          length,
          signal: controller.signal,
          onChunk: (txt) => aiMsg.setMarkdown(txt),
          onStatus: (s) => chat.setStatus(s),
        });
        if (reduceRes.kind !== "notice") {
          aiMsg.setMarkdown(reduceRes.text);
        }
      }

      aiMsg.setSources(capped);
      aiMsg.setMeta(`${capped.length} tabs · 0-tok`);
    } catch (err) {
      if (controller.signal.aborted || err?.name === "AbortError") {
        aiMsg.setMeta("Stopped");
      } else if (isUserGestureError(err)) {
        aiMsg.el.remove();
        makeTranslatorRetryNotice({
          chat,
          taskLabel: "retry summarizing",
          runAgain: () =>
            runSummarizePipeline({
              chat,
              text,
              scope,
              attachedTabs,
              capture,
              summaryType,
              length,
            }),
        });
      } else {
        aiMsg.el.classList.add("is-error");
        aiMsg.setMarkdown(`**Error:** ${err?.message || String(err)}`);
      }
    } finally {
      chat.setBusy(false, null);
      chat.setStatus("");
    }
    return;
  }

  // Single-source summarize
  let sourceText = "";
  let sourceTabs = [];
  let sourceLabel = scope === "view" ? "View" : "This Tab";

  if (attachedTabs.length) {
    sourceTabs = [attachedTabs[0]];
    sourceLabel = `@${truncate(attachedTabs[0].title, 36)}`;
    const readRes = await readMultipleTabs([attachedTabs[0].id], {
      maxCharsPerTab: 12000,
    });
    const t = readRes.tabs[0];
    sourceText = t?.text || "";
    if (t?.isInactive && sourceText.length < 100) {
      const top = await getTabTopChunks(t.id, text || "summary", {
        maxChunks: 5,
      });
      sourceText = top.chunks.map((c) => c.text).join("\n\n");
    }
  } else {
    const sel = await getActiveSelectionText(10000);
    if (sel.text) {
      sourceText = sel.text;
      sourceLabel = "Selection";
      if (sel.tab) sourceTabs = [sel.tab];
    } else if (scope === "view") {
      const active = await getActiveTabInfo();
      const domText = active?.id ? await getPageText(8000, active.id) : "";
      if (domText.length >= CAPTURE_SPARSE_DOM_CHARS) {
        sourceText = domText;
        if (active) sourceTabs = [active];
      } else {
        chat.setStatus("Sparse DOM — capturing view for OCR...");
        let asset = null;
        try {
          asset = await captureActiveTabAsset();
          const ctx = await extractCaptureContext(asset, {
            maxChars: 8000,
            onStatus: (s) => chat.setStatus(s),
          });
          sourceText = ctx.text || domText;
          if (active) sourceTabs = [active];
        } catch {
          sourceText = domText;
        } finally {
          releaseCaptureAsset(asset);
          chat.setStatus("");
        }
      }
    } else {
      const active = await getActiveTabInfo();
      sourceText = active?.id ? await getPageText(12000, active.id) : "";
      if (active) sourceTabs = [active];
    }
  }

  if (!sourceText.trim()) {
    chat.postNotice(
      "No readable text found on this tab. Try Capture → See Tab for OCR.",
    );
    return;
  }

  chat.appendMessage(
    "user",
    text || `Summarize ${sourceLabel} (${formatLabel}, ${lenLabel})`,
    { chips: attachedTabs },
  );
  const aiMsg = chat.appendMessage("ai", "", {
    badge: `0-tok · ${formatLabel}`,
    meta: sourceLabel,
  });

  await executeDedicatedTaskPipeline({
    chat,
    aiMsg,
    taskArgs: {
      task: "summarize",
      text: sourceText,
      context: text,
      summaryType,
      length,
    },
    retryTaskLabel: "retry summarizing",
    runAgain: () =>
      runSummarizePipeline({
        chat,
        text,
        scope,
        attachedTabs,
        capture,
        summaryType,
        length,
      }),
    onSuccess: (res) => {
      aiMsg.setMarkdown(res.text);
      aiMsg.setSources(sourceTabs);
      aiMsg.setMeta(
        `${sourceLabel}${res.bridgedFromSv ? " · SV↔EN" : ""}${res.trimmed ? " · trimmed" : ""}`,
      );
    },
  });
}

// ---------- 3. Write Pipeline (0-Token) ----------

export async function runWritePipeline({
  chat,
  text,
  attachedTabs,
  tone,
  length,
}) {
  if (!text) {
    chat.postNotice("Enter a prompt describing what to write.");
    return;
  }

  let contextText = "";
  const sourceTabs = [...attachedTabs];

  if (attachedTabs.length) {
    chat.setStatus("Reading attached tab for Writer context...");
    const readRes = await readMultipleTabs(
      attachedTabs.map((t) => t.id),
      { maxCharsPerTab: 3000 },
    );
    contextText = readRes.tabs
      .map((t) => `[${t.title}]\n${t.text || ""}`)
      .join("\n\n");
    chat.setStatus("");
  } else {
    const sel = await getActiveSelectionText(3000);
    if (sel.text) {
      contextText = sel.text;
      if (sel.tab) sourceTabs.push(sel.tab);
    }
  }

  chat.appendMessage("user", text, { chips: attachedTabs });
  const aiMsg = chat.appendMessage("ai", "", {
    badge: `0-tok · Writer (${tone})`,
    meta: LENGTH_LABELS[length] || length,
  });

  await executeDedicatedTaskPipeline({
    chat,
    aiMsg,
    taskArgs: {
      task: "write",
      text,
      context: contextText,
      tone,
      length,
    },
    retryTaskLabel: "retry writing",
    runAgain: () =>
      runWritePipeline({ chat, text, attachedTabs, tone, length }),
    onSuccess: (res) => {
      aiMsg.setMarkdown(res.text);
      aiMsg.setSources(sourceTabs);
      aiMsg.setMeta(
        `Writer · ${tone}${res.bridgedFromSv ? " · SV↔EN" : ""}`,
      );
    },
  });
}

// ---------- 4. Rewrite Pipeline (0-Token) ----------

export async function runRewritePipeline({
  chat,
  text,
  attachedTabs,
  capture,
  tone,
  length,
}) {
  const toneLabel = REWRITE_TONE_LABELS[tone] || tone;
  const lenLabel = LENGTH_LABELS[length] || length;

  if (capture) {
    await runCaptureOcrWritingTask({
      chat,
      capture,
      task: "rewrite",
      userLabel: text || `Rewrite capture (${toneLabel}, ${lenLabel})`,
      badgeText: `0-tok · ${toneLabel}`,
      extraTaskArgs: { context: text, tone, length },
      onSuccess: (res, aiMsg) => {
        aiMsg.setMarkdown(res.text);
        aiMsg.setMeta(
          `OCR ${res.ocr.blockCount} blocks${res.bridgedFromSv ? " · SV↔EN" : ""}`,
        );
      },
    });
    return;
  }

  const resolved = await resolveSingleTabOrSelection({
    attachedTabs,
    typedText: text,
    maxChars: 10000,
    emptyNotice:
      "Select text, attach an @Tab, or type text to rewrite.",
    onStatus: (s) => chat.setStatus(s),
  });
  chat.setStatus("");
  if (resolved.notice) {
    chat.postNotice(resolved.notice);
    return;
  }

  chat.appendMessage(
    "user",
    text || `Rewrite ${resolved.sourceLabel} (${toneLabel}, ${lenLabel})`,
    { chips: attachedTabs },
  );
  const aiMsg = chat.appendMessage("ai", "", {
    badge: `0-tok · ${toneLabel}`,
    meta: resolved.sourceLabel,
  });

  await executeDedicatedTaskPipeline({
    chat,
    aiMsg,
    taskArgs: {
      task: "rewrite",
      text: resolved.text,
      context: resolved.sourceLabel === "Composer" ? "" : text,
      tone,
      length,
    },
    retryTaskLabel: "retry rewriting",
    runAgain: () =>
      runRewritePipeline({
        chat,
        text,
        attachedTabs,
        capture,
        tone,
        length,
      }),
    onSuccess: (res) => {
      aiMsg.setMarkdown(res.text);
      aiMsg.setSources(resolved.sourceTabs);
      aiMsg.setMeta(
        `${resolved.sourceLabel}${res.bridgedFromSv ? " · SV↔EN" : ""}`,
      );
    },
  });
}

// ---------- 5. Proofread Pipeline (0-Token · EN) ----------

export async function runProofreadPipeline({
  chat,
  text,
  attachedTabs,
  capture,
}) {
  if (capture) {
    await runCaptureOcrWritingTask({
      chat,
      capture,
      task: "proofread",
      userLabel: "Proofread capture",
      badgeText: "0-tok · Proofread",
      onSuccess: (res, aiMsg) => {
        if (res.diffSegments) {
          aiMsg.setProofreadDiff(res.diffSegments, res.text);
        } else {
          aiMsg.setMarkdown(res.text);
        }
        aiMsg.setMeta(
          `${res.corrections?.length ?? 0} fix${res.corrections?.length === 1 ? "" : "es"}`,
        );
      },
    });
    return;
  }

  const resolved = await resolveSingleTabOrSelection({
    attachedTabs,
    typedText: text,
    maxChars: 10000,
    emptyNotice:
      "Nothing to proofread. Select text, stage a capture, attach an @Tab, or type in the composer.",
    onStatus: (s) => chat.setStatus(s),
  });
  chat.setStatus("");
  if (resolved.notice) {
    chat.postNotice(resolved.notice);
    return;
  }

  chat.appendMessage("user", `Proofread (${resolved.sourceLabel})`, {
    chips: attachedTabs,
  });
  const aiMsg = chat.appendMessage("ai", "", {
    badge: "0-tok · Proofread",
    meta: resolved.sourceLabel,
  });

  await executeDedicatedTaskPipeline({
    chat,
    aiMsg,
    taskArgs: {
      task: "proofread",
      text: resolved.text,
    },
    retryTaskLabel: "retry proofreading",
    runAgain: () =>
      runProofreadPipeline({ chat, text, attachedTabs, capture }),
    onSuccess: (res) => {
      if (res.diffSegments) {
        aiMsg.setProofreadDiff(res.diffSegments, res.text);
      } else {
        aiMsg.setMarkdown(res.text);
      }
      aiMsg.setSources(resolved.sourceTabs);
      aiMsg.setMeta(
        `${res.corrections?.length ?? 0} fix${res.corrections?.length === 1 ? "" : "es"}`,
      );
    },
  });
}

// ---------- 6. Drawer Tab Workflows (Auto-Group & Find Duplicates) ----------

export async function runAutoGroupWorkflow({ chat, onMutated }) {
  chat.setStatus("Clustering open tabs by semantic similarity...");
  try {
    const res = await clusterOpenTabs({
      onStatus: (s) => chat.setStatus(s),
    });

    if (!res.clusters.length) {
      chat.postNotice(
        `No natural topic clusters found across ${res.totalIndexed} open tabs.`,
      );
      return;
    }

    const proposals = [];
    for (let i = 0; i < res.clusters.length; i++) {
      const cluster = res.clusters[i];
      chat.setStatus(
        `Generating group label ${i + 1}/${res.clusters.length}...`,
      );
      const titles = cluster.tabs.map((t) => t.title);
      const label = await generateShortHeadline(titles);
      proposals.push({
        title: label,
        color: GROUP_COLOR_PALETTE[i % GROUP_COLOR_PALETTE.length],
        tabIds: cluster.tabs.map((t) => t.tabId),
        tabs: cluster.tabs,
        avgSimilarity: cluster.avgSimilarity,
      });
    }

    const lines = proposals.map(
      (p) =>
        `- **${p.title}** (${p.color}, ${p.tabIds.length} tabs, sim ${p.avgSimilarity}): ${p.tabs
          .slice(0, 3)
          .map((t) => truncate(t.title, 35))
          .join(", ")}${p.tabs.length > 3 ? "…" : ""}`,
    );

    chat.postZeroTokenCard(
      "0-tok · Auto-Group Proposal",
      `Found **${proposals.length} topic cluster${proposals.length === 1 ? "" : "s"}**:\n\n${lines.join("\n")}`,
      proposals.flatMap((p) => p.tabs),
    );

    const approved = await chat.postConfirmationCard(
      `Create ${proposals.length} Chrome tab group${proposals.length === 1 ? "" : "s"}?`,
      proposals.map(
        (p) => `"${p.title}" (${p.color}): ${p.tabIds.length} tabs`,
      ),
    );

    if (!approved) {
      chat.postNotice("Auto-Group cancelled.");
      return;
    }

    for (const p of proposals) {
      await groupTabs(p.tabIds, { title: p.title, color: p.color });
    }
    chat.postNotice(
      `Created ${proposals.length} tab group${proposals.length === 1 ? "" : "s"}.`,
    );
    await chat.refreshActiveTabContext();
    onMutated?.();
  } catch (err) {
    chat.postNotice(`Auto-Group failed: ${err?.message || String(err)}`);
  } finally {
    chat.setStatus("");
  }
}

export async function runFindDuplicatesWorkflow({ chat, onMutated }) {
  chat.setStatus("Scanning for exact and semantic duplicate tabs...");
  try {
    const [exact, semantic] = await Promise.all([
      findExactDuplicateTabs({ currentWindowOnly: false }),
      findSemanticDuplicateTabs({ onStatus: (s) => chat.setStatus(s) }),
    ]);

    const closeIds = new Set();
    const detailLines = [];
    const sourceTabs = [];

    for (const grp of exact.groups) {
      const [keep, ...dupes] = grp.tabs;
      sourceTabs.push(...grp.tabs);
      for (const d of dupes) {
        closeIds.add(d.tabId);
        detailLines.push(
          `Exact: close #${d.tabId} "${truncate(d.title, 40)}" (keep #${keep.tabId})`,
        );
      }
    }

    for (const pair of semantic.pairs) {
      if (closeIds.has(pair.a.tabId) || closeIds.has(pair.b.tabId)) continue;
      const keep = pair.a.active ? pair.a : pair.b;
      const drop = keep === pair.a ? pair.b : pair.a;
      closeIds.add(drop.tabId);
      sourceTabs.push(keep, drop);
      detailLines.push(
        `Semantic (${pair.similarity}): close #${drop.tabId} "${truncate(drop.title, 40)}" (keep #${keep.tabId})`,
      );
    }

    if (!closeIds.size) {
      chat.postNotice("No exact or semantic duplicate tabs found.");
      return;
    }

    chat.postZeroTokenCard(
      "0-tok · Duplicate Scan",
      `Found **${closeIds.size} duplicate tab${closeIds.size === 1 ? "" : "s"}**:\n\n${detailLines.map((l) => `- ${l}`).join("\n")}`,
      sourceTabs,
    );

    const idsToClose = [...closeIds];
    const approved = await chat.postConfirmationCard(
      `Close ${idsToClose.length} duplicate tab${idsToClose.length === 1 ? "" : "s"}?`,
      detailLines.slice(0, 6),
    );

    if (!approved) {
      chat.postNotice("Duplicate cleanup cancelled.");
      return;
    }

    const closed = await closeTabs(idsToClose);
    chat.postNotice(
      `Closed ${closed.closedCount} duplicate tab${closed.closedCount === 1 ? "" : "s"}.`,
    );
    await chat.refreshActiveTabContext();
    onMutated?.();
  } catch (err) {
    chat.postNotice(`Duplicate scan failed: ${err?.message || String(err)}`);
  } finally {
    chat.setStatus("");
  }
}
