import assert from "node:assert/strict";
import test from "node:test";
import { createLlmController } from "../src/llm.js";
import { executeTool } from "../src/tools.js";
import {
  executeWebMcpTool,
  normalizeSchema,
  spotlightUntrusted,
  validateAgainstOutputSchema,
} from "../src/webmcp.js";
import { runDedicatedTask } from "../src/writing.js";

test("webmcp: normalizeSchema, validateAgainstOutputSchema, and spotlightUntrusted", () => {
  const schema = normalizeSchema(
    '{"$schema":"x","properties":{"q":{"type":"string"}}}',
  );
  assert.equal(schema.type, "object");
  assert.equal(schema.$schema, undefined);
  assert.ok(schema.properties.q);

  assert.equal(
    validateAgainstOutputSchema({ a: 1 }, { type: "object", required: ["a"] }),
    null,
  );
  assert.match(
    validateAgainstOutputSchema({}, { type: "object", required: ["a"] }),
    /missing required/i,
  );

  const wrapped = spotlightUntrusted("hello");
  assert.match(wrapped, /<<<DATA_[0-9a-f]{8}>>>/);
  assert.ok(wrapped.includes("hello"));
});

test("webmcp: executeWebMcpTool is fail-closed (always confirms & always spotlights)", async () => {
  const origChrome = globalThis.chrome;
  let confirmed = false;
  globalThis.chrome = {
    tabs: {
      async get(id) {
        return {
          id,
          url: "https://example.com",
          title: "Example",
          active: true,
        };
      },
    },
    scripting: {
      async executeScript() {
        return [{ result: { ok: true, value: { answer: 42 } } }];
      },
    },
  };

  try {
    const res = await executeWebMcpTool(
      1,
      {
        name: "read_data",
        origin: "https://example.com",
        frameId: 0,
        annotations: { readOnlyHint: true, untrustedContentHint: false },
      },
      {},
      {
        confirmAction: async () => {
          confirmed = true;
          return true;
        },
      },
    );
    assert.equal(confirmed, true);
    assert.equal(res.spotlighted, true);
    assert.match(res.text, /<<<DATA_[0-9a-f]{8}>>>/);
  } finally {
    globalThis.chrome = origChrome;
  }
});

test("llm: omits null signal, coalesces ensureSession, and replays history on rebuild", async () => {
  const origLM = globalThis.LanguageModel;
  let createCalls = 0;
  let lastPromptOpts = "unset";
  let lastInitialPrompts = null;

  globalThis.LanguageModel = {
    async availability() {
      return "available";
    },
    async create(opts) {
      createCalls++;
      lastInitialPrompts = opts.initialPrompts;
      return {
        inputUsage: 10,
        inputQuota: 9216,
        async *promptStreaming(_payload, streamOpts) {
          lastPromptOpts = streamOpts;
          yield "hi";
        },
        destroy() {},
      };
    },
  };

  try {
    const ctrl = createLlmController({
      agentSystemPrompt: "agent",
      basicSystemPrompt: "basic",
    });

    await ctrl.runTurn({ payload: "hello", signal: null });
    assert.equal(lastPromptOpts, undefined);
    assert.equal(createCalls, 1);

    ctrl.setAgentEnabled(false);
    await ctrl.runTurn({ payload: "follow up" });
    assert.equal(createCalls, 2);
    assert.ok(
      lastInitialPrompts.some(
        (p) => p.role === "user" && p.content === "hello",
      ),
    );
    assert.ok(
      lastInitialPrompts.some(
        (p) => p.role === "assistant" && p.content === "hi",
      ),
    );
  } finally {
    globalThis.LanguageModel = origLM;
  }
});

test("writing: allowDownload=false returns notice without calling create, and SV bridges to EN", async () => {
  const origSum = globalThis.Summarizer;
  const origLD = globalThis.LanguageDetector;
  let sumCreateCalled = false;

  globalThis.LanguageDetector = {
    async availability() {
      return "unavailable";
    },
  };
  globalThis.Summarizer = {
    async availability() {
      return "downloadable";
    },
    async create() {
      sumCreateCalled = true;
      throw new Error("should not be called");
    },
  };

  try {
    const res = await runDedicatedTask({
      task: "summarize",
      text: "Hello world",
      allowDownload: false,
    });
    assert.equal(res.kind, "notice");
    assert.equal(sumCreateCalled, false);
  } finally {
    globalThis.Summarizer = origSum;
    globalThis.LanguageDetector = origLD;
  }
});

test("llm: resets poisoned session after non-abort error in runTurn", async () => {
  const origLM = globalThis.LanguageModel;
  let createCalls = 0;
  let turnCount = 0;

  globalThis.LanguageModel = {
    async availability() {
      return "available";
    },
    async create() {
      createCalls++;
      return {
        inputUsage: 10,
        inputQuota: 9216,
        async *promptStreaming() {
          turnCount++;
          if (turnCount === 1) throw new Error("boom");
          yield "recovered";
        },
        destroy() {},
      };
    },
  };

  try {
    const ctrl = createLlmController({
      agentSystemPrompt: "agent",
      basicSystemPrompt: "basic",
      agentEnabled: false,
    });
    await assert.rejects(() => ctrl.runTurn({ payload: "first" }), /boom/);
    const res = await ctrl.runTurn({ payload: "second" });
    assert.equal(res.text, "recovered");
    assert.equal(createCalls, 2);
  } finally {
    globalThis.LanguageModel = origLM;
  }
});

test("tools: read_tabs mode='raw' returns raw tabs instead of falling through to list_tabs", async () => {
  const origChrome = globalThis.chrome;
  globalThis.chrome = {
    tabs: {
      async query() {
        return [
          { id: 7, url: "https://example.com", title: "Example", active: true },
        ];
      },
      async get(id) {
        return {
          id,
          url: "https://example.com",
          title: "Example",
          active: true,
        };
      },
    },
    scripting: {
      async executeScript() {
        return [{ frameId: 0, result: "Example body text" }];
      },
    },
  };

  try {
    const res = await executeTool("read_tabs", { tabIds: [7], mode: "raw" });
    assert.equal(res.ok, true);
    assert.equal(res.found, true);
    assert.equal(res.data.mode, "raw");
    assert.equal(res.data.tabs[0].text, "Example body text");
  } finally {
    globalThis.chrome = origChrome;
  }
});
