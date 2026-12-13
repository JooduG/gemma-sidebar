// Sovereign vanilla UI primitives: 24x24 SVG icon registry (zero innerHTML),
// concurrency-guarded View Transitions, and native <dialog> Capture Lightbox.

const SVG_NS = "http://www.w3.org/2000/svg";

export const ICON_PATHS = Object.freeze({
  chevron_down: "M7.41,8.58L12,13.17L16.59,8.58L18,10L12,16L6,10L7.41,8.58Z",
  chevron_right: "M9 18L15 12L9 6",
  check: "M20 6L9 17L4 12",
  close: "M18 6L6 18M6 6L18 18",
  copy: "M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2zM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
  trash: "M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
  send: "M2.01 21L23 12 2.01 3 2 10l15 2-15 2z",
  octagon: "M8 3h8l5 5v8l-5 5H8l-5-5V8Z",
  camera: "M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2zM8 13a4 4 0 1 0 8 0a4 4 0 1 0-8 0",
  settings:
    "M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.488.488 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z",
  sparkles: "M12 3L14.4 9.6L21 12L14.4 14.4L12 21L9.6 14.4L3 12L9.6 9.6Z",
  terminal: "M4 17L10 11L4 5M12 19H20",
  layers: "M12 2L2 7L12 12L22 7L12 2ZM2 17L12 22L22 17M2 12L12 17L22 12",
  spinner: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0",
  circle: "M12 5a7 7 0 1 0 0 14a7 7 0 1 0 0-14",
  external: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  wand: "M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8L19 13M17.8 6.2L19 5M3 21l9-9M12.2 6.2L11 5",
});

const FILLED_ICONS = new Set(["chevron_down", "send", "settings"]);

export function createIcon(name, className = "icon", doc = document) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);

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
    vt.finished.finally(() => {
      transitionInFlight = false;
    });
  } catch {
    transitionInFlight = false;
    mutateFn();
  }
}

// ---------- Native <dialog> Capture Lightbox ----------

export function createLightbox(doc = document) {
  const dialog = doc.getElementById("captureLightbox");
  const titleEl = doc.getElementById("lightboxTitle");
  const badgeEl = doc.getElementById("lightboxBadge");
  const imgEl = doc.getElementById("lightboxImg");
  const closeBtn = doc.getElementById("lightboxCloseBtn");
  const doneBtn = doc.getElementById("lightboxDoneBtn");
  const openTabBtn = doc.getElementById("lightboxOpenTabBtn");

  if (!dialog || !imgEl) {
    return {
      open({ url }) {
        if (url && globalThis.chrome?.tabs?.create) {
          chrome.tabs.create({ url });
        }
      },
      close() {},
    };
  }

  let currentUrl = "";

  const close = () => {
    if (dialog.open) dialog.close();
  };

  closeBtn?.addEventListener("click", close);
  doneBtn?.addEventListener("click", close);

  openTabBtn?.addEventListener("click", () => {
    if (!currentUrl) return;
    if (globalThis.chrome?.tabs?.create) {
      chrome.tabs.create({ url: currentUrl });
    } else {
      window.open(currentUrl, "_blank", "noopener,noreferrer");
    }
  });

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) close();
  });

  return {
    open({ url, title = "Capture Preview", badge = "" } = {}) {
      if (!url) return;
      currentUrl = url;
      imgEl.src = url;
      if (titleEl) titleEl.textContent = title;
      if (badgeEl) {
        badgeEl.textContent = badge;
        badgeEl.classList.toggle("hidden", !badge);
      }
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    },
    close,
  };
}
