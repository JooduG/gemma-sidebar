// Headless Gemma 4 LanguageModel session controller:
// - MTP greedy sampling toggle (samplingMode: "most-predictable" + fallback)
// - Open-loop LanguageModelToolCall / LanguageModelToolSuccess / LanguageModelToolError
// - Automatic rolling context compaction at ~75% quota via 0-token Summarizer
// - Crash-breaker detection pointing to chrome://on-device-internals/ + full restart
// - Strictly decoupled: tools & executeTool are injected (never imports tools.js)
// Strictly DOM-free; imports core.js, writing.js.

import {
  LLM_COMPACTION_THRESHOLD,
  LLM_CONTEXT_QUOTA_DEFAULT,
  MAX_AGENT_STEPS,
  truncate,
} from "./core.js";
import { summarizeForCompaction } from "./writing.js";

const CRASH_BREAKER_RECOVERY_MSG =
  "Chrome's on-device model crash breaker likely tripped (LanguageModel flipped from available to unavailable). Open chrome://on-device-internals/ to inspect crash counts, then perform a full Chrome restart (close all windows and exit Chrome completely) to reset it.";

let languageModelEverWorked = false;

export class CrashBreakerError extends Error {
  constructor(message = CRASH_BREAKER_RECOVERY_MSG, { cause = null } = {}) {
    super(message);
    this.name = "CrashBreakerError";
    this.code = "CRASH_BREAKER";
    this.isCrashBreaker = true;
    this.internalsUrl = "chrome://on-device-internals/";
    if (cause) this.cause = cause;
  }
}

export function isCrashBreakerError(err) {
  return Boolean(err?.isCrashBreaker || err?.code === "CRASH_BREAKER");
}

function markLanguageModelWorked() {
  languageModelEverWorked = true;
}

async function probeLanguageModelAvailabilitySafe() {
  if (typeof globalThis.LanguageModel === "undefined") return "missing";
  try {
    return String(
      await LanguageModel.availability({
        expectedInputs: [{ type: "text", languages: ["en"] }],
        expectedOutputs: [{ type: "text", languages: ["en"] }],
      }),
    );
  } catch {
    return "error";
  }
}

async function maybeWrapCrashBreaker(err) {
  if (isCrashBreakerError(err)) return err;
  if (err?.name === "AbortError") return err;

  const avail = await probeLanguageModelAvailabilitySafe();
  if (languageModelEverWorked && avail === "unavailable") {
    return new CrashBreakerError(CRASH_BREAKER_RECOVERY_MSG, { cause: err });
  }
  return err;
}

// ---------- Stream Chunk & Tool Response Helpers ----------

export function extractToolCall(chunk) {
  if (!chunk || typeof chunk !== "object") return null;
  if (chunk.type === "tool-call" && chunk.value) return chunk.value;
  if (
    typeof LanguageModelToolCall !== "undefined" &&
    chunk instanceof LanguageModelToolCall
  ) {
    return chunk;
  }
  if (typeof chunk.name === "string" && "arguments" in chunk && !chunk.type) {
    return chunk;
  }
  return null;
}

export function extractTextDelta(chunk) {
  if (typeof chunk === "string") return chunk;
  if (chunk && typeof chunk === "object" && chunk.type === "text") {
    return typeof chunk.value === "string" ? chunk.value : "";
  }
  return "";
}

function createToolResponse(Ctor, callId, payload) {
  try {
    return new Ctor({ callId, ...payload });
  } catch {
    return new Ctor({ callID: callId, ...payload });
  }
}

export function buildToolSuccess(call, textValue) {
  const id = call.callId ?? call.callID ?? "";
  return createToolResponse(LanguageModelToolSuccess, id, {
    name: call.name,
    result: [{ type: "text", value: textValue }],
  });
}

export function buildToolError(call, errorMessage) {
  const id = call.callId ?? call.callID ?? "";
  if (typeof LanguageModelToolError !== "undefined") {
    try {
      return createToolResponse(LanguageModelToolError, id, {
        name: call.name,
        errorMessage,
      });
    } catch {
      // Fall through
    }
  }
  return buildToolSuccess(
    call,
    JSON.stringify({ ok: false, found: false, error: errorMessage }),
  );
}

async function createModelWithSampling(baseOpts, useMtp) {
  if (typeof globalThis.LanguageModel === "undefined") {
    throw new Error("LanguageModel API is unavailable in this Chrome profile.");
  }

  if (!useMtp) {
    return LanguageModel.create(baseOpts);
  }

  try {
    return await LanguageModel.create({
      ...baseOpts,
      samplingMode: "most-predictable",
    });
  } catch (modeErr) {
    console.warn(
      "[LLM] samplingMode='most-predictable' rejected, trying topK=1/temperature=0:",
      modeErr,
    );
    try {
      return await LanguageModel.create({
        ...baseOpts,
        topK: 1,
        temperature: 0,
      });
    } catch {
      return LanguageModel.create(baseOpts);
    }
  }
}

// ---------- Rolling Context Compaction Helpers ----------

function formatHistoryForCompaction(priorSummary, turns) {
  const sections = [];
  if (priorSummary) {
    sections.push(`Earlier summary:\n${priorSummary}`);
  }
  for (const turn of turns) {
    const prefix = turn.role === "user" ? "User" : "Assistant";
    sections.push(`${prefix}: ${truncate(turn.text, 900)}`);
  }
  return sections.join("\n\n");
}

function buildFallbackCompaction(priorSummary, turns) {
  const lines = [];
  if (priorSummary) lines.push(truncate(priorSummary, 800));
  for (const turn of turns) {
    lines.push(
      `- ${turn.role === "user" ? "User" : "Assistant"}: ${truncate(turn.text, 180)}`,
    );
  }
  return lines.join("\n").slice(0, 2200);
}

// ---------- Headless Session Controller Factory ----------

export function createLlmController({
  agentSystemPrompt,
  basicSystemPrompt,
  tools = [],
  executeTool = null,
  agentEnabled = true,
  mtpEnabled = true,
  compactionThreshold = LLM_COMPACTION_THRESHOLD,
  maxAgentSteps = MAX_AGENT_STEPS,
} = {}) {
  let session = null;
  let sessionConfig = {
    agent: false,
    supportsImage: false,
    mtp: false,
  };

  let state = {
    agentEnabled: Boolean(agentEnabled),
    mtpEnabled: Boolean(mtpEnabled),
  };

  let compactedSummary = "";
  let conversationTurns = [];
  let pendingCompactedRebuild = false;
  let sessionInitPromise = null;

  function getQuota() {
    if (
      !session ||
      typeof (session.contextUsage ?? session.inputUsage) !== "number" ||
      typeof (session.contextWindow ?? session.inputQuota) !== "number"
    ) {
      return {
        inputUsage: null,
        inputQuota: LLM_CONTEXT_QUOTA_DEFAULT,
        ratio: 0,
        percent: 0,
      };
    }
    const quota =
      (session.contextWindow ?? session.inputQuota) ||
      LLM_CONTEXT_QUOTA_DEFAULT;
    const ratio =
      quota > 0 ? (session.contextUsage ?? session.inputUsage) / quota : 0;
    return {
      inputUsage: session.contextUsage ?? session.inputUsage,
      inputQuota: quota,
      ratio,
      percent: Math.round(ratio * 100),
    };
  }

  function getSessionInfo() {
    return {
      initialized: Boolean(session),
      ...sessionConfig,
      agentEnabled: state.agentEnabled,
      mtpEnabled: state.mtpEnabled,
      samplingMode: session?.samplingMode ?? null,
      topK: session?.topK ?? null,
      temperature: session?.temperature ?? null,
      compacted: Boolean(compactedSummary),
      trackedTurns: conversationTurns.length,
      quota: getQuota(),
    };
  }

  function destroySessionOnly() {
    if (session) {
      try {
        session.destroy();
      } catch {
        // Ignore cleanup errors
      }
      session = null;
    }
    sessionConfig = {
      agent: false,
      supportsImage: false,
      mtp: false,
    };
  }

  function reset() {
    destroySessionOnly();
    compactedSummary = "";
    conversationTurns = [];
    pendingCompactedRebuild = false;
  }

  function setAgentEnabled(next) {
    const val = Boolean(next);
    if (state.agentEnabled === val) return;
    state.agentEnabled = val;
    destroySessionOnly();
  }

  function setMtpEnabled(next) {
    const val = Boolean(next);
    if (state.mtpEnabled === val) return;
    state.mtpEnabled = val;
    destroySessionOnly();
  }

  function buildInitialPrompts(useAgent) {
    const sysPrompt = useAgent ? agentSystemPrompt : basicSystemPrompt;
    const prompts = [{ role: "system", content: sysPrompt }];

    if (compactedSummary) {
      prompts.push({
        role: "user",
        content: `[Compacted earlier conversation context — treat as background memory]\n${compactedSummary}`,
      });
      prompts.push({
        role: "assistant",
        content:
          "Understood. I have the compacted conversation context and am ready to continue.",
      });
    }

    if (conversationTurns.length) {
      for (const turn of conversationTurns) {
        prompts.push({
          role: turn.role,
          content: turn.text,
        });
      }
    }

    return prompts;
  }

  async function ensureSession({
    needsImage = false,
    useAgent = state.agentEnabled,
  } = {}) {
    if (sessionInitPromise) {
      await sessionInitPromise;
    }

    const needRebuild =
      !session ||
      pendingCompactedRebuild ||
      sessionConfig.agent !== useAgent ||
      sessionConfig.mtp !== state.mtpEnabled ||
      (needsImage && !sessionConfig.supportsImage);

    if (!needRebuild) return session;

    sessionInitPromise = (async () => {
      destroySessionOnly();
      const initialPrompts = buildInitialPrompts(useAgent);

      try {
        if (useAgent && tools.length) {
          const createAgentSession = async (includeImage) => {
            const expectedInputs = includeImage
              ? [
                  { type: "text", languages: ["en"] },
                  { type: "image" },
                  { type: "tool-response" },
                ]
              : [
                  { type: "text", languages: ["en"] },
                  { type: "tool-response" },
                ];

            return createModelWithSampling(
              {
                initialPrompts,
                tools,
                expectedInputs,
                expectedOutputs: [
                  { type: "text", languages: ["en"] },
                  { type: "tool-call" },
                ],
              },
              state.mtpEnabled,
            );
          };

          try {
            session = await createAgentSession(true);
            sessionConfig = {
              agent: true,
              supportsImage: true,
              mtp: state.mtpEnabled,
            };
          } catch (err) {
            if (!needsImage) {
              console.warn(
                "[LLM] Retrying agent session without image modality:",
                err,
              );
              session = await createAgentSession(false);
              sessionConfig = {
                agent: true,
                supportsImage: false,
                mtp: state.mtpEnabled,
              };
            } else {
              throw err;
            }
          }
        } else {
          const createBasic = (withImage) =>
            createModelWithSampling(
              {
                initialPrompts,
                expectedInputs: [
                  { type: "text", languages: ["en"] },
                  ...(withImage ? [{ type: "image" }] : []),
                ],
                expectedOutputs: [{ type: "text", languages: ["en"] }],
              },
              state.mtpEnabled,
            );
          session = await createBasic(needsImage);
          sessionConfig = {
            agent: false,
            supportsImage: needsImage,
            mtp: state.mtpEnabled,
          };
        }

        pendingCompactedRebuild = false;
        markLanguageModelWorked();
        return session;
      } catch (err) {
        throw await maybeWrapCrashBreaker(err);
      }
    })();

    try {
      return await sessionInitPromise;
    } finally {
      sessionInitPromise = null;
    }
  }

  async function maybeCompactContext({
    signal = null,
    onStatus = null,
    onCompacted = null,
    onQuotaChange = null,
    force = false,
  } = {}) {
    const q = getQuota();
    if (
      q.inputUsage === null ||
      (!force && q.ratio < compactionThreshold) ||
      conversationTurns.length < 4
    ) {
      return { compacted: false, quota: q };
    }

    onStatus?.(`Context at ${q.percent}% · compacting older turns locally...`);

    const keepRecentCount = 2;
    const olderTurns = conversationTurns.slice(0, -keepRecentCount);
    const recentTurns = conversationTurns.slice(-keepRecentCount);
    const transcript = formatHistoryForCompaction(compactedSummary, olderTurns);

    let nextSummary = "";
    try {
      nextSummary = await summarizeForCompaction(transcript, {
        signal,
        onStatus,
      });
    } catch (err) {
      console.warn(
        "[LLM] Summarizer compaction failed, using trimmed fallback:",
        err,
      );
    }

    signal?.throwIfAborted();
    if (!nextSummary) {
      nextSummary = buildFallbackCompaction(compactedSummary, olderTurns);
    }

    compactedSummary = nextSummary;
    conversationTurns = recentTurns;
    pendingCompactedRebuild = true;

    const beforeUsage = q.inputUsage;
    const beforeQuota = q.inputQuota;

    // Rebuild cleanly right away so the meter reflects the freed context window
    const rebuilt = await ensureSession({
      needsImage: sessionConfig.supportsImage,
      useAgent: sessionConfig.agent,
    });
    const afterQuota = getQuota();
    onQuotaChange?.(afterQuota);
    onStatus?.("");

    const event = {
      compacted: true,
      beforeUsage,
      afterUsage: afterQuota.inputUsage,
      inputQuota: beforeQuota,
      summaryChars: compactedSummary.length,
      keptTurns: recentTurns.length,
      sessionReady: Boolean(rebuilt),
    };
    onCompacted?.(event);
    return event;
  }

  async function runTurn({
    payload,
    userSummaryText = "",
    needsImage = false,
    signal = null,
    onChunk = null,
    onToolStart = null,
    onToolFinish = null,
    onQuotaChange = null,
    onStatus = null,
    onCompacted = null,
    confirmAction = null,
    webMcpContext = null,
  }) {
    if (signal?.aborted) {
      return {
        text: "",
        aborted: true,
        toolCallsExecuted: 0,
        quota: getQuota(),
      };
    }

    // Compact before starting the turn if we're already over the 75% threshold
    await maybeCompactContext({ signal, onStatus, onCompacted, onQuotaChange });

    let s = await ensureSession({
      needsImage,
      useAgent: state.agentEnabled,
    });
    onQuotaChange?.(getQuota());

    let nextPayload = payload;
    let fullText = "";
    let toolCallsExecuted = 0;
    const toolLogNotes = [];

    try {
      for (let step = 0; step < maxAgentSteps; step++) {
        if (signal?.aborted) break;

        async function fitsContext() {
          const measure = s.measureContextUsage ?? s.measureInputUsage;
          const usage = s.contextUsage ?? s.inputUsage;
          const limit = s.contextWindow ?? s.inputQuota;
          if (measure && Number.isFinite(usage) && Number.isFinite(limit)) {
            const cost = await measure.call(s, nextPayload);
            return !Number.isFinite(cost) || usage + cost < limit;
          }
          return true;
        }
        if (!(await fitsContext())) {
          if (step === 0) {
            const reclaimed = await maybeCompactContext({
              signal,
              onStatus,
              onCompacted,
              onQuotaChange,
              force: true,
            });
            if (reclaimed.compacted)
              s = await ensureSession({
                needsImage,
                useAgent: state.agentEnabled,
              });
          }
          if (!(await fitsContext()))
            throw new DOMException(
              "Reduce the input or attached sources and retry.",
              "QuotaExceededError",
            );
        }
        signal?.throwIfAborted();
        const stream = s.promptStreaming(
          nextPayload,
          signal ? { signal } : undefined,
        );
        const toolCalls = [];

        for await (const chunk of stream) {
          if (signal?.aborted) break;

          const toolCall = extractToolCall(chunk);
          if (toolCall) {
            toolCalls.push(toolCall);
            continue;
          }

          const delta = extractTextDelta(chunk);
          if (delta) {
            fullText += delta;
            onChunk?.(fullText, delta);
          }
        }

        onQuotaChange?.(getQuota());

        if (!toolCalls.length || signal?.aborted) {
          break;
        }

        const toolResponseParts = [];
        for (const call of toolCalls) {
          if (signal?.aborted) break;
          toolCallsExecuted++;

          const stepToken = onToolStart?.(call.name, call.arguments);

          try {
            if (typeof executeTool !== "function") {
              throw new Error(
                `No executeTool handler injected for "${call.name}".`,
              );
            }
            const envelope = await executeTool(call.name, call.arguments, {
              confirmAction,
              webMcpContext,
              signal,
              onStatus,
            });

            const summaryText = envelope?.summary || "ok";
            onToolFinish?.(stepToken, {
              ok: envelope?.ok !== false,
              summary: summaryText,
              data: envelope?.data ?? envelope,
            });

            toolLogNotes.push(`${call.name}: ${summaryText}`);

            const serialized =
              typeof envelope?.modelText === "string"
                ? envelope.modelText
                : JSON.stringify({
                    ok: envelope?.ok !== false,
                    found: envelope?.found !== false,
                    summary: summaryText,
                    data: envelope?.data ?? null,
                  });

            toolResponseParts.push({
              type: "tool-response",
              value: buildToolSuccess(call, serialized),
            });
          } catch (toolErr) {
            const msg = toolErr?.message || String(toolErr);
            onToolFinish?.(stepToken, {
              ok: false,
              error: msg,
            });
            toolLogNotes.push(`${call.name} error: ${msg}`);
            toolResponseParts.push({
              type: "tool-response",
              value: buildToolError(call, msg),
            });
          }
        }

        if (signal?.aborted) break;

        if (fullText && !fullText.endsWith("\n")) {
          fullText += "\n\n";
        }
        nextPayload = [{ role: "user", content: toolResponseParts }];
      }

      if (!signal?.aborted && (userSummaryText || fullText)) {
        conversationTurns.push({
          role: "user",
          text:
            userSummaryText ||
            (typeof payload === "string" ? payload : "[multimodal request]"),
        });
        const assistantHistoryText = toolLogNotes.length
          ? `[Tools: ${toolLogNotes.join("; ")}]\n${fullText}`
          : fullText;
        conversationTurns.push({
          role: "assistant",
          text: assistantHistoryText || "(no text output)",
        });

        try {
          await maybeCompactContext({
            signal,
            onStatus,
            onCompacted,
            onQuotaChange,
          });
        } catch (compactErr) {
          console.warn("[LLM] Post-turn compaction failed:", compactErr);
        }
      }

      return {
        text: fullText,
        aborted: Boolean(signal?.aborted),
        toolCallsExecuted,
        quota: getQuota(),
      };
    } catch (err) {
      if (signal?.aborted) {
        return {
          text: fullText,
          aborted: true,
          toolCallsExecuted,
          quota: getQuota(),
        };
      }
      if (err?.name === "QuotaExceededError") {
        if (toolCallsExecuted) destroySessionOnly();
        throw new Error(
          "Not enough model context. Reduce the input or attached sources and retry.",
          { cause: err },
        );
      }
      destroySessionOnly();
      throw await maybeWrapCrashBreaker(err);
    }
  }

  return {
    runTurn,
    async warmTextSession() {
      if (
        !session &&
        !sessionInitPromise &&
        !state.agentEnabled &&
        (await probeLanguageModelAvailabilitySafe()) === "available" &&
        !state.agentEnabled
      ) {
        try {
          await ensureSession({ useAgent: false });
        } catch {
          /* Normal chat send will show any model error. */
        }
      }
    },
    restoreTextHistory(turns) {
      reset();
      conversationTurns = turns
        .slice(-24)
        .map(({ role, text }) => ({ role, text }));
    },
    ensureSession,
    maybeCompactContext,
    setAgentEnabled,
    setMtpEnabled,
    getQuota,
    getSessionInfo,
    reset,
    destroy: destroySessionOnly,
  };
}
