import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProofreadDiffSegments,
  parseMarkdownBlocks,
} from "../src/render.js";

test("parseMarkdownBlocks parses headings, code, lists, and preserves literal null-byte/script text", () => {
  const md = [
    "# Title **Bold**",
    "",
    "Paragraph with `code` and <script>alert(1)</script> and \u0000INLINE0\u0000.",
    "",
    "1. First",
    "2. Second",
    "",
    "```js",
    "const x = 1;",
    "```",
  ].join("\n");

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].kind, "heading");
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].kind, "paragraph");
  assert.ok(
    blocks[1].inline.some(
      (t) =>
        t.kind === "text" &&
        t.text.includes("<script>alert(1)</script>") &&
        t.text.includes("\u0000INLINE0\u0000"),
    ),
  );
  assert.equal(blocks[2].kind, "list");
  assert.equal(blocks[2].ordered, true);
  assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[3].kind, "code_block");
  assert.equal(blocks[3].text, "const x = 1;");
});

test("buildProofreadDiffSegments produces clean and diff segments", () => {
  const clean = buildProofreadDiffSegments("Hello world.", "Hello world.", []);
  assert.equal(clean.isClean, true);
  assert.equal(clean.changeCount, 0);

  const diff = buildProofreadDiffSegments("Helo wrld.", "Hello world.", [
    { startIndex: 0, endIndex: 4, correction: "Hello" },
    { startIndex: 5, endIndex: 9, correction: "world" },
  ]);
  assert.equal(diff.isClean, false);
  assert.equal(diff.changeCount, 2);
  assert.deepEqual(
    diff.segments.filter((s) => s.kind !== "equal"),
    [
      { kind: "delete", text: "Helo" },
      { kind: "insert", text: "Hello" },
      { kind: "delete", text: "wrld" },
      { kind: "insert", text: "world" },
    ],
  );
});
