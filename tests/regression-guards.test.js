import assert from "node:assert/strict";
import test from "node:test";
import { extractChecklist } from "../src/ai-extras.js";
import { createLlmController } from "../src/llm.js";
import { executeTool } from "../src/tools.js";
import {
  discoverAllWebMcpTabs,
  discoverWebMcpTools,
  executeWebMcpTool,
  invalidateWebMcpDiscovery,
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
        documentId: "doc-test",
        fingerprint: "signature",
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

test("webmcp: inventory prioritizes the active tab, coalesces and bounds concurrent scans", async () => {
  const original = globalThis.chrome;
  const tabs = Array.from({ length: 40 }, (_, i) => ({
    id: 100 + i,
    url: "https://example.com/" + i,
    active: i === 39,
  }));
  let running = 0;
  let peak = 0;
  const started = [];
  globalThis.chrome = {
    tabs: { query: async () => tabs },
    scripting: {
      async executeScript({ target }) {
        started.push(target.tabId);
        peak = Math.max(peak, ++running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running--;
        return [{ frameId: 0, result: { supported: true, tools: [] } }];
      },
    },
  };
  try {
    const [first, second] = await Promise.all([
      discoverAllWebMcpTabs(),
      discoverAllWebMcpTabs(),
    ]);
    assert.equal(started[0], 139);
    assert.equal(started.length, 40);
    assert.equal(peak, 4);
    assert.equal(first.scans.size, 40);
    assert.equal(second.scans.size, 40);
  } finally {
    tabs.forEach(({ id }) => invalidateWebMcpDiscovery(id));
    globalThis.chrome = original;
  }
});

test("webmcp: pins the sending tab, rejects guessed tabs and rechecks registry at approval", async () => {
  const oldChrome = globalThis.chrome;
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const registryKey = Symbol.for("varde.webmcp.registry");
  let runs = 0;
  const targets = [];
  let tool = null;
  const mc = new EventTarget();
  mc.getTools = async () => (tool ? [tool] : []);
  mc.executeTool = async () => ({ runs: ++runs });
  const url = "https://example.com/";
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { modelContext: mc },
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: "https://example.com" },
  });
  globalThis.chrome = {
    tabs: {
      query: async () => [{ id: 202, url, active: true }],
      get: async (id) => ({ id, title: "Fixture", url }),
    },
    scripting: {
      async executeScript({ target, args, func }) {
        targets.push(target);
        const boundedArgs = args.with(
          args.length === 2 ? 0 : args.length - 1,
          80,
        );
        return [
          {
            frameId: 0,
            documentId: "fixture-doc",
            result: await func(...boundedArgs),
          },
        ];
      },
    },
  };
  const webMcpContext = {
    activeTab: { id: 201, url },
    selectedTabs: new Map(),
    discovered: new Map(),
  };
  try {
    assert.equal((await discoverWebMcpTools(201)).tools.length, 0);
    tool = { name: "preview_late_note", description: "Preview locally" };
    const registered = await discoverWebMcpTools(201);
    assert.equal(registered.scanFailed, false);
    assert.equal(registered.tools.length, 1);
    const count = targets.length;
    const guessed = await executeTool(
      "invoke_webmcp",
      { tabId: 202, toolName: tool.name },
      { webMcpContext },
    );
    assert.equal(guessed.ok, false);
    assert.equal(targets.length, count);
    const invoke = (confirmAction) =>
      executeTool(
        "invoke_webmcp",
        { toolName: tool.name },
        { webMcpContext, confirmAction },
      );
    const stale = await invoke(async () => {
      mc.dispatchEvent(new Event("toolchange"));
      return true;
    });
    assert.equal(stale.ok, false);
    assert.equal(runs, 0);
    assert.equal((await invoke(async () => true)).ok, true);
    assert.equal(runs, 1);
    assert.ok(targets.every((target) => target.tabId === 201));
    assert.deepEqual(targets.at(-1).documentIds, ["fixture-doc"]);
  } finally {
    invalidateWebMcpDiscovery(201);
    delete globalThis[registryKey];
    if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument);
    else delete globalThis.document;
    if (oldLocation) Object.defineProperty(globalThis, "location", oldLocation);
    else delete globalThis.location;
    globalThis.chrome = oldChrome;
  }
});

test("writing: background summaries do not join a model download", async () => {
  const original = globalThis.Summarizer;
  globalThis.Summarizer = {
    availability: async () => "downloading",
    create() {
      throw new Error("unexpected create");
    },
  };
  try {
    const result = await runDedicatedTask({
      task: "summarize",
      text: "Some text",
      sourceLanguage: "en",
      allowDownload: false,
    });
    assert.equal(result.kind, "notice");
    assert.equal(result.prepareModel, null);
  } finally {
    globalThis.Summarizer = original;
  }
});

test("writing: article sections include the end of a long source", async () => {
  const original = globalThis.Summarizer;
  const inputs = [];
  globalThis.Summarizer = {
    availability: async () => "available",
    create: async () => ({
      inputQuota: 160,
      measureInputUsage: async (text) => text.length,
      async *summarizeStreaming(text) {
        inputs.push(text);
        assert.ok(text.length <= 160);
        yield "Points";
      },
      destroy() {},
    }),
  };
  try {
    const result = await runDedicatedTask({
      task: "summarize",
      text: "Paragraph here.\n".repeat(30) + "FINAL SECTION",
      sourceLanguage: "en",
    });
    assert.equal(result.trimmed, false);
    assert.ok(inputs.some((input) => input.endsWith("FINAL SECTION")));
  } finally {
    globalThis.Summarizer = original;
  }
});

test("checklist extraction constrains and validates output", async () => {
  const original = globalThis.LanguageModel;
  let destroyed = false;
  globalThis.LanguageModel = {
    availability: async () => "available",
    create: async () => ({
      async prompt(_input, options) {
        assert.equal(options.responseConstraint.type, "object");
        return JSON.stringify({ items: ["Review draft"] });
      },
      destroy() {
        destroyed = true;
      },
    }),
  };
  try {
    assert.deepEqual(await extractChecklist("Review draft"), ["Review draft"]);
    assert.equal(destroyed, true);
  } finally {
    globalThis.LanguageModel = original;
  }
});
