// Feed message builder + notice / zero-token cards.
// Extracted from chat.js so the composer controller stays readable. Owns
// scroll position; needs only the feed element, the lightbox (for attached
// capture thumbnails), and a status callback for focus-failure messages.

import { renderMarkdownToFragment } from "./render.js";
import { focusTab } from "./tabs.js";
import { createIcon } from "./ui.js";

// Bar tint per message kind: the inset bar rides the message tint while
// the headline stays a plain eyebrow (no pill, no wash).
const TINT_BY_CLASS = Object.freeze({
  "is-gemma": "var(--color-blue)",
  "is-zero": "var(--color-teal)",
  "is-write": "var(--color-purple)",
  "is-rewrite": "var(--color-pink)",
  "is-warn": "var(--color-yellow)",
  "is-danger": "var(--color-red)",
});

export function createFeedController({ feedEl, lightbox, onStatus = null }) {
  function scrollFeedToBottom() {
    feedEl.scrollTop = feedEl.scrollHeight;
  }

  function appendMessage({
    role = "ai",
    engine = "gemma",
    badge = "",
    badgeClass = null,
    text = "",
    meta = "",
    imageUrl = null,
    showCopy = role === "ai",
  }) {
    const msgEl = document.createElement("article");
    msgEl.className = `msg ui-panel stack ${role}`;
    // The inset bar rides the message tint (user keeps the frozen
    // default; notice/error set theirs in CSS).
    const tintClass =
      badgeClass ||
      (engine === "zero-token"
        ? "is-zero"
        : engine === "notice"
          ? "is-warn"
          : "is-gemma");
    msgEl.style.setProperty(
      "--tint",
      TINT_BY_CLASS[tintClass] || "var(--color-frozen)",
    );

    let badgeEl = null;
    let bridgeTagEl = null;
    if (badge) {
      const headerEl = document.createElement("div");
      headerEl.className = "bar";

      badgeEl = document.createElement("span");
      badgeEl.className = "eyebrow";
      badgeEl.textContent = badge;
      headerEl.appendChild(badgeEl);

      bridgeTagEl = document.createElement("span");
      bridgeTagEl.className = "eyebrow";
      bridgeTagEl.hidden = true;
      bridgeTagEl.textContent = "sv↔en";
      headerEl.appendChild(bridgeTagEl);

      msgEl.appendChild(headerEl);
    }

    const traceEl =
      role === "ai"
        ? (() => {
            const el = document.createElement("div");
            el.className = "stack";
            msgEl.appendChild(el);
            return el;
          })()
        : null;

    const bodyEl = document.createElement("div");
    bodyEl.className = "msg-body";
    bodyEl.textContent = text;
    if (role === "ai" && text.endsWith("…")) {
      const cursor = document.createElement("span");
      cursor.className = "stream-cursor";
      cursor.setAttribute("role", "status");
      cursor.setAttribute("aria-label", "Generating");
      cursor.textContent = "▌";
      bodyEl.appendChild(cursor);
    }
    msgEl.appendChild(bodyEl);

    if (imageUrl) {
      const previewBtn = document.createElement("button");
      previewBtn.type = "button";
      previewBtn.className = "msg-preview";
      previewBtn.setAttribute("aria-label", "Inspect full-size capture");
      previewBtn.onclick = () =>
        lightbox.open({ url: imageUrl, title: "Attached Capture" });
      const img = document.createElement("img");
      img.src = imageUrl;
      img.alt = "";
      img.loading = "lazy";
      previewBtn.appendChild(img);
      msgEl.appendChild(previewBtn);
    }

    const sourcesEl = document.createElement("div");
    sourcesEl.className = "cluster";
    msgEl.appendChild(sourcesEl);

    const actionRowEl = document.createElement("div");
    actionRowEl.className = "cluster";
    msgEl.appendChild(actionRowEl);

    let rawText = text;
    let statusLineEl = null;
    const footerEl = document.createElement("div");
    footerEl.className = "bar";

    const metaEl = document.createElement("small");
    metaEl.textContent = meta;
    footerEl.appendChild(metaEl);

    let copyBtn = null;
    if (showCopy) {
      copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "ui-button copy-btn";
      copyBtn.textContent = "Copy";
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(rawText);
          copyBtn.textContent = "Copied ✓";
        } catch {
          copyBtn.textContent = "Failed";
        }
        setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1400);
      };
      footerEl.appendChild(copyBtn);
    }

    if (meta || showCopy) {
      msgEl.appendChild(footerEl);
    }

    feedEl.appendChild(msgEl);
    scrollFeedToBottom();

    let frame = null;
    function cancelPending() {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    }
    function renderMarkdown() {
      cancelPending();
      bodyEl.replaceChildren(renderMarkdownToFragment(rawText));
      scrollFeedToBottom();
    }
    return {
      el: msgEl,
      setLanguage(lang) {
        bodyEl.lang = lang || "";
      },
      setStreamingMarkdown(md) {
        rawText = String(md ?? "");
        frame ??= requestAnimationFrame(renderMarkdown);
      },
      flushMarkdown() {
        if (frame !== null) renderMarkdown();
      },
      body: bodyEl,
      setMarkdown(md) {
        rawText = String(md ?? "");
        renderMarkdown();
      },
      setText(plain) {
        cancelPending();
        rawText = String(plain ?? "");
        bodyEl.textContent = rawText;
        scrollFeedToBottom();
      },
      setError(errText) {
        cancelPending();
        rawText = String(errText ?? "");
        msgEl.classList.add("error");
        statusLineEl?.remove();
        statusLineEl = null;
        if (badgeEl) {
          badgeEl.className = "eyebrow";
          badgeEl.textContent = "Error";
        }
        copyBtn?.remove();
        metaEl.textContent = "";
        bodyEl.textContent = rawText;
        scrollFeedToBottom();
      },
      setBridged(bridged) {
        if (bridgeTagEl) bridgeTagEl.hidden = !bridged;
      },
      setMeta(nextMeta) {
        metaEl.textContent = nextMeta || "";
      },
      setStatusLine(text) {
        const next = String(text ?? "");
        if (!next) {
          statusLineEl?.remove();
          statusLineEl = null;
        } else {
          if (!statusLineEl) {
            statusLineEl = document.createElement("div");
            statusLineEl.className = "msg-status";
            bodyEl.after(statusLineEl);
          }
          statusLineEl.textContent = next;
        }
        scrollFeedToBottom();
      },
      setSources(tabs = []) {
        sourcesEl.replaceChildren();
        for (const tab of tabs) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = tab.isInactive ? "ui-badge" : "ui-badge is-zero";
          btn.textContent = tab.title;
          btn.onclick = async () => {
            try {
              await focusTab(tab.tabId);
            } catch (err) {
              onStatus?.(`Could not focus tab: ${err.message}`);
              setTimeout(() => onStatus?.(""), 2200);
            }
          };
          sourcesEl.appendChild(btn);
        }
        scrollFeedToBottom();
      },
      addActionButton(label, onClick, variant = "is-zero") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `ui-button ${variant}`;
        btn.textContent = label;
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await onClick(btn);
          } finally {
            btn.disabled = false;
          }
        };
        actionRowEl.appendChild(btn);
        scrollFeedToBottom();
        return btn;
      },
      addToolStep(toolName, args) {
        if (!traceEl) return null;

        const details = document.createElement("details");

        const summary = document.createElement("summary");
        let iconEl = createIcon("spinner");
        const nameSpan = document.createElement("strong");
        nameSpan.textContent = toolName;
        const resultSpan = document.createElement("span");
        resultSpan.textContent = "running…";

        summary.append(iconEl, nameSpan, resultSpan);
        const pre = document.createElement("pre");
        pre.tabIndex = 0;
        pre.setAttribute("role", "region");
        pre.setAttribute("aria-label", `${toolName} trace`);
        // Code content rides in a <code> element (html.md §2: never bare
        // <pre> for code); the trace JSON is computer language, not prose.
        const traceCode = document.createElement("code");
        traceCode.textContent = `args: ${JSON.stringify(args ?? {}, null, 2)}`;
        pre.append(traceCode);
        details.append(summary, pre);
        traceEl.appendChild(details);
        scrollFeedToBottom();

        return {
          finish({ ok, found = true, summary: summaryText, data, error }) {
            const setIcon = (name) => {
              const next = createIcon(name);
              iconEl.replaceWith(next);
              iconEl = next;
            };
            if (!ok || error) {
              details.classList.add("is-err");
              setIcon("close");
              resultSpan.textContent = error || summaryText || "error";
              traceCode.textContent = `args: ${JSON.stringify(args ?? {}, null, 2)}\n\nerror: ${error || summaryText}`;
              return;
            }
            details.classList.add(found ? "is-ok" : "is-empty");
            setIcon(found ? "check" : "circle");
            resultSpan.textContent = summaryText || "ok";
            traceCode.textContent = `args: ${JSON.stringify(args ?? {}, null, 2)}\n\nresult: ${JSON.stringify({ ok, found, summary: summaryText, data }, null, 2)}`;
          },
        };
      },
      askConfirmation(
        title,
        items = [],
        { confirmLabel = "Confirm", danger = true, signal = null } = {},
      ) {
        return new Promise((resolve) => {
          const host = traceEl || bodyEl;

          const card = document.createElement("div");
          card.className = "ui-panel stack";
          const titleEl = document.createElement("strong");
          titleEl.textContent = title;
          card.appendChild(titleEl);

          if (items.length) {
            const ul = document.createElement("ul");
            for (const item of items) {
              const li = document.createElement("li");
              li.textContent = item;
              ul.appendChild(li);
            }
            card.appendChild(ul);
          }

          const actions = document.createElement("div");
          actions.className = "cluster";
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "ui-button";
          cancelBtn.textContent = "Cancel";
          const okBtn = document.createElement("button");
          okBtn.type = "button";
          okBtn.className = `ui-button ${danger ? "is-danger" : "is-zero"}`;
          okBtn.textContent = confirmLabel;

          const settle = (approved) => {
            signal?.removeEventListener("abort", onAbort);
            card.remove();
            resolve(approved);
          };
          const onAbort = () => settle(false);
          cancelBtn.onclick = () => settle(false);
          okBtn.onclick = () => settle(true);
          signal?.addEventListener("abort", onAbort, { once: true });

          actions.append(cancelBtn, okBtn);
          card.appendChild(actions);
          host.appendChild(card);
          scrollFeedToBottom();
        });
      },
    };
  }

  function postNotice(
    text,
    {
      badge = "Notice",
      retryAction = null,
      retryLabel = "Download language pack",
    } = {},
  ) {
    const msg = appendMessage({
      role: "notice",
      engine: "notice",
      badge,
      text,
      showCopy: false,
    });
    if (typeof retryAction === "function") {
      msg.addActionButton(retryLabel, () => retryAction(msg));
    }
    return msg;
  }

  function postZeroTokenCard({
    badge,
    badgeClass = "is-zero",
    markdown,
    meta = "",
    sources = [],
    bridged = false,
  }) {
    const msg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge,
      badgeClass,
      text: "",
      meta,
    });
    msg.setBridged(bridged);
    msg.setMarkdown(markdown);
    if (sources.length) msg.setSources(sources);
    return msg;
  }

  async function askConfirmationInFeed(title, items = [], opts = {}) {
    const msg = appendMessage({
      role: "ai",
      engine: "zero-token",
      badge: "Confirm",
      text: "",
      showCopy: false,
    });
    const approved = await msg.askConfirmation(title, items, opts);
    msg.el.remove();
    return approved;
  }

  return {
    appendMessage,
    postNotice,
    postZeroTokenCard,
    askConfirmationInFeed,
    scrollFeedToBottom,
  };
}
