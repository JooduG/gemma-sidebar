// Pure Markdown + Proofreader Diff AST parsers and safe DocumentFragment DOM
// builders (zero innerHTML, zero placeholder collisions).

// ---------- Inline & Block Markdown AST ----------

export function parseInlineMarkdown(text = "") {
  const input = String(text ?? "");
  const tokens = [];
  let cursor = 0;

  const pushText = (chunk) => {
    if (!chunk) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === "text") {
      prev.text += chunk;
    } else {
      tokens.push({ kind: "text", text: chunk });
    }
  };

  while (cursor < input.length) {
    if (input[cursor] === "`") {
      const closeIdx = input.indexOf("`", cursor + 1);
      if (closeIdx > cursor + 1) {
        tokens.push({
          kind: "code",
          text: input.slice(cursor + 1, closeIdx),
        });
        cursor = closeIdx + 1;
        continue;
      }
    }

    if (input.startsWith("**", cursor)) {
      const closeIdx = input.indexOf("**", cursor + 2);
      if (closeIdx > cursor + 2) {
        tokens.push({
          kind: "strong",
          children: parseInlineMarkdown(input.slice(cursor + 2, closeIdx)),
        });
        cursor = closeIdx + 2;
        continue;
      }
    }

    if (input[cursor] === "*") {
      const closeIdx = input.indexOf("*", cursor + 1);
      if (closeIdx > cursor + 1 && !input.startsWith("**", cursor)) {
        tokens.push({
          kind: "em",
          children: parseInlineMarkdown(input.slice(cursor + 1, closeIdx)),
        });
        cursor = closeIdx + 1;
        continue;
      }
    }

    pushText(input[cursor]);
    cursor++;
  }

  return tokens;
}

export function parseMarkdownBlocks(rawText = "") {
  const source = String(rawText ?? "").replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  const blocks = [];
  let i = 0;

  const isBlockStart = (line) =>
    /^```/.test(line) ||
    /^(#{1,6})\s+/.test(line) ||
    /^[-*_]{3,}\s*$/.test(line.trim()) ||
    /^>\s?/.test(line) ||
    /^\s*[-*•]\s+/.test(line) ||
    /^\s*\d+[.)]\s+/.test(line);

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceMatch = line.match(/^```([\w-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "";
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code_block", lang, text: codeLines.join("\n") });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1].length,
        inline: parseInlineMarkdown(headingMatch[2]),
      });
      i++;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({
        kind: "blockquote",
        inline: parseInlineMarkdown(quoteLines.join(" ")),
      });
      continue;
    }

    // Lists (supports 1 level of nested sublists)
    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const parseListLevel = (minIndent = 0) => {
        const firstLine = lines[i];
        const firstOrdered = firstLine.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
        const firstBullet = firstLine.match(/^(\s*)[-*•]\s+(.*)$/);
        const ordered = Boolean(firstOrdered);
        const start = firstOrdered ? Number(firstOrdered[2]) : 1;
        const baseIndent = (firstOrdered || firstBullet)[1].length;
        const items = [];

        while (i < lines.length) {
          const cur = lines[i];
          const ordMatch = cur.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
          const bulMatch = cur.match(/^(\s*)[-*•]\s+(.*)$/);
          const match = ordMatch || bulMatch;
          if (!match) break;

          const indent = match[1].length;
          if (indent < minIndent) break;
          if (indent > baseIndent) {
            if (items.length > 0) {
              items[items.length - 1].children.push(parseListLevel(indent));
              continue;
            }
            break;
          }

          const isOrd = Boolean(ordMatch);
          if (isOrd !== ordered) break;

          items.push({
            inline: parseInlineMarkdown(match[3] ?? match[2]),
            children: [],
          });
          i++;
        }

        return { kind: "list", ordered, start, items };
      };

      blocks.push(parseListLevel(0));
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length) {
      blocks.push({
        kind: "paragraph",
        inline: parseInlineMarkdown(paraLines.join(" ")),
      });
    } else {
      i++;
    }
  }

  return blocks;
}

// ---------- Proofreader Diff AST ----------

export function buildProofreadDiffSegments(
  originalText = "",
  correctedText = "",
  corrections = [],
) {
  const original = String(originalText ?? "");
  const corrected = String(correctedText ?? "");
  const list = Array.isArray(corrections) ? corrections : [];

  if (!list.length || original === corrected) {
    return {
      isClean: true,
      changeCount: 0,
      segments: [{ kind: "equal", text: corrected || original }],
    };
  }

  const sorted = [...list]
    .filter(
      (c) =>
        typeof c?.startIndex === "number" && typeof c?.endIndex === "number",
    )
    .sort((a, b) => a.startIndex - b.startIndex);

  if (!sorted.length) {
    return {
      isClean: false,
      changeCount: list.length,
      segments: [
        { kind: "delete", text: original },
        { kind: "insert", text: corrected },
      ],
    };
  }

  const segments = [];
  let cursor = 0;

  for (const item of sorted) {
    const start = Math.max(cursor, item.startIndex);
    const end = Math.max(start, item.endIndex);
    if (start > cursor) {
      segments.push({ kind: "equal", text: original.slice(cursor, start) });
    }
    const deleted = original.slice(start, end);
    const inserted = String(item.correction ?? "");
    if (deleted) {
      segments.push({ kind: "delete", text: deleted });
    }
    if (inserted) {
      segments.push({ kind: "insert", text: inserted });
    }
    cursor = end;
  }

  if (cursor < original.length) {
    segments.push({ kind: "equal", text: original.slice(cursor) });
  }

  return {
    isClean: false,
    changeCount: sorted.length,
    segments,
  };
}

// ---------- Safe DocumentFragment DOM Builders (Zero innerHTML) ----------

function appendInlineNodes(parent, inlineTokens, doc) {
  for (const token of inlineTokens) {
    if (token.kind === "text") {
      parent.appendChild(doc.createTextNode(token.text));
    } else if (token.kind === "code") {
      const el = doc.createElement("code");
      el.textContent = token.text;
      parent.appendChild(el);
    } else if (token.kind === "strong") {
      const el = doc.createElement("strong");
      appendInlineNodes(el, token.children || [], doc);
      parent.appendChild(el);
    } else if (token.kind === "em") {
      const el = doc.createElement("em");
      appendInlineNodes(el, token.children || [], doc);
      parent.appendChild(el);
    }
  }
}

function renderListNode(listBlock, doc) {
  const listEl = doc.createElement(listBlock.ordered ? "ol" : "ul");
  if (listBlock.ordered && listBlock.start !== 1) {
    listEl.start = listBlock.start;
  }
  for (const item of listBlock.items) {
    const li = doc.createElement("li");
    appendInlineNodes(li, item.inline, doc);
    for (const childList of item.children) {
      li.appendChild(renderListNode(childList, doc));
    }
    listEl.appendChild(li);
  }
  return listEl;
}

export function renderMarkdownToFragment(markdownText = "", doc = document) {
  const fragment = doc.createDocumentFragment();
  const blocks = parseMarkdownBlocks(markdownText);

  for (const block of blocks) {
    if (block.kind === "code_block") {
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      code.textContent = block.text;
      pre.appendChild(code);
      fragment.appendChild(pre);
    } else if (block.kind === "heading") {
      const h = doc.createElement(`h${Math.min(6, Math.max(1, block.level))}`);
      appendInlineNodes(h, block.inline, doc);
      fragment.appendChild(h);
    } else if (block.kind === "hr") {
      fragment.appendChild(doc.createElement("hr"));
    } else if (block.kind === "blockquote") {
      const bq = doc.createElement("blockquote");
      appendInlineNodes(bq, block.inline, doc);
      fragment.appendChild(bq);
    } else if (block.kind === "list") {
      fragment.appendChild(renderListNode(block, doc));
    } else if (block.kind === "paragraph") {
      const p = doc.createElement("p");
      appendInlineNodes(p, block.inline, doc);
      fragment.appendChild(p);
    }
  }

  return fragment;
}

export function renderProofreadDiffToFragment(diffResult, doc = document) {
  const fragment = doc.createDocumentFragment();
  if (!diffResult) return fragment;

  if (diffResult.isClean) {
    const cleanDiv = doc.createElement("div");
    cleanDiv.className = "diff-clean";
    const strong = doc.createElement("strong");
    strong.textContent = "No issues found.";
    cleanDiv.appendChild(strong);
    cleanDiv.appendChild(doc.createElement("br"));
    cleanDiv.appendChild(
      doc.createTextNode(diffResult.segments?.[0]?.text || ""),
    );
    fragment.appendChild(cleanDiv);
    return fragment;
  }

  const summary = doc.createElement("div");
  summary.className = "diff-summary";
  const count = diffResult.changeCount || 0;
  summary.textContent = `${count} correction${count === 1 ? "" : "s"} (Copy button copies clean fixed text)`;
  fragment.appendChild(summary);

  const box = doc.createElement("div");
  box.className = "diff-box";
  for (const seg of diffResult.segments || []) {
    if (seg.kind === "equal") {
      box.appendChild(doc.createTextNode(seg.text));
    } else if (seg.kind === "delete") {
      const del = doc.createElement("del");
      del.className = "diff-del";
      del.textContent = seg.text;
      box.appendChild(del);
    } else if (seg.kind === "insert") {
      const ins = doc.createElement("ins");
      ins.className = "diff-ins";
      ins.textContent = seg.text;
      box.appendChild(ins);
    }
  }
  fragment.appendChild(box);
  return fragment;
}
