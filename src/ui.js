// Sovereign vanilla UI primitives: 24x24 SVG icon registry (zero innerHTML),
// concurrency-guarded View Transitions, and native <dialog closedby="any"> Capture Lightbox.

const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS = Object.freeze({
  check: "M20 6L9 17L4 12",
  close: "M18 6L6 18M6 6L18 18",
  spinner: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0",
  circle: "M12 5a7 7 0 1 0 0 14a7 7 0 1 0 0-14",
  send: "M2.01 21L23 12 2.01 3 2 10l15 2-15 2z",
  stop: "M6 6h12v12H6z",
});

const FILLED_ICONS = new Set(["send", "stop"]);

export function createIcon(name, className = "", doc = document) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);

  const d = ICON_PATHS[name];
  if (d) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("vector-effect", "non-scaling-stroke");
    if (FILLED_ICONS.has(name)) {
      path.setAttribute("fill", "currentColor");
      path.setAttribute("stroke", "none");
    } else {
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", "1.75");
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
    }
    if (name === "spinner") {
      path.setAttribute("stroke-dasharray", "14 10");
    }
    svg.appendChild(path);
  }
  return svg;
}

// ---------- Guarded View Transitions ----------

let transitionInFlight = false;

export function guardedTransition(mutateFn) {
  if (typeof mutateFn !== "function") return;
  if (
    transitionInFlight ||
    typeof document === "undefined" ||
    typeof document.startViewTransition !== "function" ||
    document.visibilityState === "hidden" ||
    globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
  ) {
    mutateFn();
    return;
  }

  transitionInFlight = true;
  try {
    const vt = document.startViewTransition(() => {
      mutateFn();
    });
    vt.finished
      .catch(() => {})
      .finally(() => {
        transitionInFlight = false;
      });
  } catch {
    transitionInFlight = false;
    mutateFn();
  }
}

// ---------- Custom Combo (button + popover replacing native <select>) ----------

// Converts a <select> into the same button + anchored-popover component as
// the context trigger, so every dropdown matches on all Chromes. The hidden
// <select> stays the value store (reads like .value and selectedIndex keep
// working); its <optgroup> label becomes the popover header, visible only
// while open.
export function comboify(select) {
  if (!select || select.dataset.comboified) return null;
  select.dataset.comboified = "true";
  const doc = select.ownerDocument;

  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "dock-ctl ui-input combo-btn truncate";
  const labelText = select.getAttribute("aria-label");
  btn.setAttribute("popovertarget", `${select.id}-popover`);
  btn.setAttribute("aria-expanded", "false");
  const label = doc.createElement("span");
  label.className = "truncate";
  btn.appendChild(label);
  select.after(btn);

  const pop = doc.createElement("div");
  pop.id = `${select.id}-popover`;
  pop.setAttribute("popover", "auto");
  pop.className = "context-popover ui-panel stack";
  if (labelText) pop.setAttribute("aria-label", labelText);
  const group = doc.createElement("div");
  group.className = "stack";
  const head = doc.createElement("div");
  head.className = "eyebrow";
  head.textContent =
    select.querySelector("optgroup")?.getAttribute("label") || labelText || "";
  group.appendChild(head);
  for (const opt of select.options) {
    const item = doc.createElement("button");
    item.type = "button";
    item.className = "ui-panel bar popover-item";
    item.textContent = opt.text;
    item.dataset.value = opt.value;
    item.addEventListener("click", () => {
      select.value = opt.value;
      sync();
      pop.hidePopover();
      btn.focus();
    });
    group.appendChild(item);
  }
  pop.appendChild(group);
  btn.after(pop);

  function sync() {
    label.textContent =
      select.options[select.selectedIndex]?.text || select.value;
    if (labelText)
      btn.setAttribute("aria-label", `${labelText}: ${label.textContent}`);
    for (const item of group.querySelectorAll("[data-value]")) {
      item.setAttribute(
        "aria-pressed",
        String(item.dataset.value === select.value),
      );
    }
  }
  pop.addEventListener("toggle", (e) => {
    btn.setAttribute("aria-expanded", String(e.newState === "open"));
  });
  select.hidden = true;
  sync();
  return { button: btn, popover: pop, sync };
}

// ---------- Native <dialog closedby="any"> Capture Lightbox ----------

function openUrlInTab(url) {
  if (!url) return;
  if (globalThis.chrome?.tabs?.create) {
    chrome.tabs.create({ url });
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function createLightbox(doc = document) {
  const dialog = doc.getElementById("captureLightbox");
  const titleEl = doc.getElementById("lightboxTitle");
  const badgeEl = doc.getElementById("lightboxBadge");
  const imgEl = doc.getElementById("lightboxImg");
  const openTabBtn = doc.getElementById("lightboxOpenTabBtn");

  if (!dialog || !imgEl) {
    return {
      open({ url }) {
        openUrlInTab(url);
      },
      close() {},
    };
  }

  let currentUrl = "";

  // Pin the intrinsic size once the capture loads so the layout box is
  // reserved (no CLS); CSS max-constraints still bound the display size.
  imgEl.addEventListener("load", () => {
    if (imgEl.naturalWidth) {
      imgEl.width = imgEl.naturalWidth;
      imgEl.height = imgEl.naturalHeight;
    }
  });

  // `closedby` needs Chrome 134+; the press-and-release-outside fallback
  // keeps backdrop-dismiss on older Chrome (graceful, Esc always works).
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    const outside = (e) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }

  openTabBtn?.addEventListener("click", () => {
    openUrlInTab(currentUrl);
  });

  return {
    open({ url, title = "Capture Preview", badge = "" } = {}) {
      if (!url) return;
      currentUrl = url;
      imgEl.src = url;
      if (titleEl) titleEl.textContent = title;
      if (badgeEl) {
        badgeEl.textContent = badge;
        badgeEl.hidden = !badge;
      }
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
