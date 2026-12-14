import assert from "node:assert/strict";
import test from "node:test";
import {
  chunkText,
  clusterByCosine,
  findSimilarPairs,
  formatTokenCount,
  isRestrictedUrl,
  normalizeHttpUrl,
} from "../src/core.js";

test("isRestrictedUrl blocks internal, webstore, and unsafe schemes", () => {
  assert.equal(isRestrictedUrl(""), true);
  assert.equal(isRestrictedUrl("chrome://settings"), true);
  assert.equal(isRestrictedUrl("chrome-extension://abc/panel.html"), true);
  assert.equal(isRestrictedUrl("chrome-untrusted://crosh/"), true);
  assert.equal(isRestrictedUrl("chrome-search://local-ntp/"), true);
  assert.equal(
    isRestrictedUrl("devtools://devtools/bundled/inspector.html"),
    true,
  );
  assert.equal(isRestrictedUrl("view-source:https://example.com"), true);
  assert.equal(isRestrictedUrl("file:///C:/secret.txt"), true);
  assert.equal(
    isRestrictedUrl("data:text/html,<script>alert(1)</script>"),
    true,
  );
  assert.equal(isRestrictedUrl("javascript:alert(1)"), true);
  assert.equal(
    isRestrictedUrl("https://chromewebstore.google.com/detail/foo"),
    true,
  );
  assert.equal(
    isRestrictedUrl("https://chrome.google.com/webstore/detail/foo"),
    true,
  );
  assert.equal(isRestrictedUrl("https://example.com/article"), false);
  assert.equal(isRestrictedUrl("http://localhost:3000/"), false);
});

test("normalizeHttpUrl prepends https and rejects non-http protocols", () => {
  assert.equal(
    normalizeHttpUrl("example.com/path"),
    "https://example.com/path",
  );
  assert.equal(
    normalizeHttpUrl("http://localhost:8080"),
    "http://localhost:8080/",
  );
  assert.throws(() => normalizeHttpUrl(""), /required/i);
  assert.throws(() => normalizeHttpUrl("javascript:alert(1)"));
});

test("formatTokenCount formats thousands cleanly", () => {
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(950), "950");
  assert.equal(formatTokenCount(1250), "1.3k");
  assert.equal(formatTokenCount(9216), "9.2k");
});

test("chunkText splits long text with title prefix", () => {
  const longText = "Sentence one. ".repeat(100);
  const chunks = chunkText(longText, "My Page", {
    maxChunkChars: 400,
    maxChunks: 3,
  });
  assert.equal(chunks.length, 3);
  assert.ok(chunks[0].startsWith("My Page\n"));
});

test("clusterByCosine and findSimilarPairs group similar normalized vectors", () => {
  const items = [
    { id: 1, centroid: [1, 0, 0] },
    { id: 2, centroid: [0.99, 0.05, 0] },
    { id: 3, centroid: [0, 1, 0] },
  ];
  const { clusters, unclustered } = clusterByCosine(items, { threshold: 0.9 });
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].items.length, 2);
  assert.equal(unclustered.length, 1);
  assert.equal(unclustered[0].id, 3);

  const pairs = findSimilarPairs(items, { threshold: 0.9 });
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].a.id, 1);
  assert.equal(pairs[0].b.id, 2);
});
