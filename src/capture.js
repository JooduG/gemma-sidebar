// Headless capture pipelines (100% DOM-free in extension context):
// - Throttled active tab capture
// - Display window capture via getDisplayMedia + ImageCapture / MediaStreamTrackProcessor
// - Clipboard image PNG normalization via OffscreenCanvas
// - All-frames interactive click-to-pick scroll stitcher (Esc or Right-Click cancels cleanly)
// - Unified extractCaptureContext() with automatic sparse-DOM (<200 chars) OCR fallback
// Imports core.js, tabs.js, bridge.js.

import { extractTextFromBlob, isTextDetectorSupported } from "./bridge.js";
import {
  CAPTURE_MIN_INTERVAL_MS,
  CAPTURE_SPARSE_DOM_CHARS,
  GEMMA_NATIVE_MAX_DIM,
  isRestrictedUrl,
  MAX_STITCH_PHYSICAL_HEIGHT,
  MAX_STITCH_SLICES,
} from "./core.js";
import {
  getActiveTabInfo,
  getPageText,
  getTabById,
  getTabTextById,
} from "./tabs.js";

let lastCaptureTimestamp = 0;
let captureQueue = Promise.resolve();

function createStitchController() {
  return {
    stopRequested: false,
    _wakers: new Set(),
    requestStop() {
      this.stopRequested = true;
      for (const wake of this._wakers) wake();
      this._wakers.clear();
    },
    wait(ms) {
      if (this.stopRequested || ms <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this._wakers.delete(wake);
          resolve();
        }, ms);
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        this._wakers.add(wake);
      });
    },
  };
}

async function bitmapToPngBlob(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  return canvas.convertToBlob({ type: "image/png" });
}

export function classifyCaptureResolution(asset) {
  if (!asset) return { tier: "unknown", label: "" };
  if (
    asset.width <= GEMMA_NATIVE_MAX_DIM &&
    asset.height <= GEMMA_NATIVE_MAX_DIM
  ) {
    return { tier: "native", label: "1:1 native" };
  }
  if (asset.width > 2000 || asset.height > 2000) {
    return { tier: "warn", label: `Large (>${GEMMA_NATIVE_MAX_DIM}px)` };
  }
  return { tier: "downscale", label: `Downscales >${GEMMA_NATIVE_MAX_DIM}px` };
}

function makeCaptureAsset(
  blob,
  width,
  height,
  source,
  label,
  { tabId = null, url = "" } = {},
) {
  const objectUrl = URL.createObjectURL(blob);
  return { blob, objectUrl, width, height, source, label, tabId, url };
}

export function releaseCaptureAsset(asset) {
  if (asset?.objectUrl) {
    URL.revokeObjectURL(asset.objectUrl);
  }
}

async function decodeDataUrlToBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

async function throttleCaptureVisibleTab(windowId, controller = null) {
  const prev = captureQueue;
  let release;
  captureQueue = new Promise((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    const elapsed = Date.now() - lastCaptureTimestamp;
    if (elapsed < CAPTURE_MIN_INTERVAL_MS) {
      const waitMs = CAPTURE_MIN_INTERVAL_MS - elapsed;
      if (controller) {
        await controller.wait(waitMs);
        if (controller.stopRequested) return null;
      } else {
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId ?? null, {
      format: "png",
    });
    lastCaptureTimestamp = Date.now();
    return dataUrl;
  } finally {
    release();
  }
}

export async function captureActiveTabAsset() {
  const tab = await getActiveTabInfo();
  const dataUrl = await throttleCaptureVisibleTab(tab?.windowId ?? null);
  const bitmap = await decodeDataUrlToBitmap(dataUrl);
  const { width, height } = bitmap;
  bitmap.close();
  const blob = await (await fetch(dataUrl)).blob();
  return makeCaptureAsset(blob, width, height, "tab", "Tab", {
    tabId: tab?.id ?? null,
    url: tab?.url || "",
  });
}

async function grabFrameFromTrack(track) {
  await new Promise((r) => setTimeout(r, 120));

  if (typeof globalThis.ImageCapture !== "undefined") {
    try {
      const capturer = new ImageCapture(track);
      const bitmap = await capturer.grabFrame();
      if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
        return bitmap;
      }
      bitmap?.close?.();
    } catch {
      // Fall through to MediaStreamTrackProcessor
    }
  }

  if (typeof globalThis.MediaStreamTrackProcessor !== "undefined") {
    const processor = new MediaStreamTrackProcessor({ track });
    const reader = processor.readable.getReader();
    try {
      const readWithTimeout = Promise.race([
        reader.read(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out reading display frame.")),
            5000,
          ),
        ),
      ]);
      const { value: frame } = await readWithTimeout;
      if (!frame)
        throw new Error("No video frame received from display track.");
      try {
        return await createImageBitmap(frame);
      } finally {
        frame.close();
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  throw new Error(
    "Neither ImageCapture nor MediaStreamTrackProcessor is available for window capture.",
  );
}

export async function captureDisplayWindowAsset() {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: false,
  });

  try {
    const [track] = stream.getVideoTracks();
    if (!track) {
      throw new Error("Display capture stream has no video track.");
    }
    const bitmap = await grabFrameFromTrack(track);
    try {
      const blob = await bitmapToPngBlob(bitmap);
      return makeCaptureAsset(
        blob,
        bitmap.width,
        bitmap.height,
        "window",
        "Window",
      );
    } finally {
      bitmap.close();
    }
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

export async function assetFromPastedImage(file) {
  const bitmap = await createImageBitmap(file);
  const { width, height } = bitmap;
  try {
    const pngBlob =
      file.type === "image/png" ? file : await bitmapToPngBlob(bitmap);
    return makeCaptureAsset(pngBlob, width, height, "clipboard", "Clipboard");
  } finally {
    bitmap.close();
  }
}

// ---------- Interactive Click-to-Pick Scroll Pane (All Frames) ----------

async function pickScrollPane(tabId, { onCancelHandle = null } = {}) {
  const token = crypto.randomUUID();

  return new Promise((resolve, reject) => {
    let settled = false;
    let frameInfo = null;
    let boundsInfo = null;
    let safetyTimer = null;

    const cleanup = async () => {
      clearTimeout(safetyTimer);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      chrome.tabs.onRemoved.removeListener(onTabRemoved);
      chrome.tabs.onUpdated.removeListener(onTabUpdated);
      onCancelHandle?.(null);
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: () => {
            window.__gemmaPickerCleanup?.();
          },
        });
      } catch {
        // Tab may have closed or navigated
      }
    };

    const finish = async (result) => {
      if (settled) return;
      settled = true;
      await cleanup();
      resolve(result);
    };

    const onTabRemoved = (removedTabId) => {
      if (removedTabId === tabId) finish(null);
    };

    const onTabUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "loading") {
        finish(null);
      }
    };

    const tryResolve = () => {
      if (frameInfo && boundsInfo) {
        finish({ ...frameInfo, ...boundsInfo });
      }
    };

    const onRuntimeMessage = (msg, sender) => {
      if (!msg || msg.token !== token) return;
      if (sender.tab && sender.tab.id !== tabId) return;

      if (msg.type === "GEMMA_PICK_CANCEL") {
        finish(null);
        return;
      }

      if (msg.type === "GEMMA_PICK_FRAME") {
        frameInfo = {
          frameId: sender.frameId ?? 0,
          mode: msg.mode,
          originalScrollTop: msg.originalScrollTop,
          scrollHeight: msg.scrollHeight,
          clientHeight: msg.clientHeight,
        };
        if (msg.bounds) boundsInfo = msg.bounds;
        tryResolve();
        return;
      }

      if (msg.type === "GEMMA_PICK_BOUNDS") {
        boundsInfo = msg.bounds;
        tryResolve();
      }
    };

    onCancelHandle?.(() => finish(null));
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    chrome.tabs.onRemoved.addListener(onTabRemoved);
    chrome.tabs.onUpdated.addListener(onTabUpdated);
    safetyTimer = setTimeout(() => finish(null), 60000);

    chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        args: [token],
        func: (pickToken) => {
          window.__gemmaPickerCleanup?.();

          const overlay = document.createElement("div");
          overlay.style.cssText =
            "position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #a8c7fa;background:rgba(168,199,250,0.14);box-sizing:border-box;display:none;border-radius:4px;";

          const pill = document.createElement("div");
          pill.style.cssText =
            "position:absolute;top:4px;left:4px;background:#131314;color:#a8c7fa;border:1px solid #444746;border-radius:4px;padding:2px 6px;font:600 11px/1.3 system-ui,sans-serif;white-space:nowrap;";
          overlay.appendChild(pill);
          (document.body || document.documentElement).appendChild(overlay);

          const findScrollTarget = (startEl, allowFallback) => {
            let el = startEl instanceof Element ? startEl : null;
            while (
              el &&
              el !== document.body &&
              el !== document.documentElement
            ) {
              const st = getComputedStyle(el);
              if (
                ["auto", "scroll", "overlay"].includes(st.overflowY) &&
                el.scrollHeight > el.clientHeight + 20
              ) {
                return { target: el, mode: "element" };
              }
              el = el.parentElement;
            }

            const docEl = document.scrollingElement || document.documentElement;
            if (docEl.scrollHeight > window.innerHeight + 20) {
              return { target: docEl, mode: "document" };
            }

            if (allowFallback) {
              let best = null;
              let bestArea = 0;
              for (const node of document.querySelectorAll("*")) {
                if (
                  node === document.body ||
                  node === document.documentElement
                ) {
                  continue;
                }
                const st = getComputedStyle(node);
                if (st.display === "none" || st.visibility === "hidden") {
                  continue;
                }
                if (!["auto", "scroll", "overlay"].includes(st.overflowY)) {
                  continue;
                }
                if (node.scrollHeight <= node.clientHeight + 20) continue;
                const r = node.getBoundingClientRect();
                const visW =
                  Math.min(r.right, window.innerWidth) - Math.max(r.left, 0);
                const visH =
                  Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
                if (visW < 100 || visH < 100) continue;
                const area = visW * visH;
                if (area > bestArea) {
                  bestArea = area;
                  best = node;
                }
              }
              if (best) return { target: best, mode: "element" };
            }

            return { target: docEl, mode: "document" };
          };

          const getLocalRect = (target, mode) => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            if (mode === "document") {
              return { left: 0, top: 0, right: vw, bottom: vh };
            }
            const r = target.getBoundingClientRect();
            const st = getComputedStyle(target);
            const bLeft = parseFloat(st.borderLeftWidth) || 0;
            const bTop = parseFloat(st.borderTopWidth) || 0;
            const left = Math.max(0, r.left + bLeft);
            const top = Math.max(0, r.top + bTop);
            const right = Math.min(vw, left + target.clientWidth, r.right);
            const bottom = Math.min(vh, top + target.clientHeight, r.bottom);
            return { left, top, right, bottom };
          };

          const cancelPick = () => {
            window.__gemmaPickerCleanup?.();
            chrome.runtime.sendMessage({
              type: "GEMMA_PICK_CANCEL",
              token: pickToken,
            });
          };

          const onPointerMove = (e) => {
            const hit = e.target;
            if (hit instanceof Element && hit.tagName === "IFRAME") {
              overlay.style.display = "none";
              return;
            }
            const { target, mode } = findScrollTarget(hit, false);
            const rect = getLocalRect(target, mode);
            const w = rect.right - rect.left;
            const h = rect.bottom - rect.top;
            if (w < 20 || h < 20) {
              overlay.style.display = "none";
              return;
            }
            overlay.style.display = "block";
            overlay.style.left = `${rect.left}px`;
            overlay.style.top = `${rect.top}px`;
            overlay.style.width = `${w}px`;
            overlay.style.height = `${h}px`;
            pill.textContent = `Click to capture (${Math.round(target.scrollHeight)}px tall) · Esc / Right-click to cancel`;
          };

          const onPointerOut = (e) => {
            if (!e.relatedTarget) overlay.style.display = "none";
          };

          const onClick = (e) => {
            if (e.button !== 0) return;
            if (e.target instanceof Element && e.target.tagName === "IFRAME") {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();

            overlay.style.display = "none";

            const { target, mode } = findScrollTarget(e.target, true);
            if (mode === "element") {
              for (const old of document.querySelectorAll(
                '[data-gemma-scroll-target="1"]',
              )) {
                delete old.dataset.gemmaScrollTarget;
              }
              target.dataset.gemmaScrollTarget = "1";
            }

            const rect = getLocalRect(target, mode);
            const originalScrollTop = target.scrollTop;
            const scrollHeight = target.scrollHeight;
            const clientHeight =
              mode === "document" ? window.innerHeight : target.clientHeight;

            if (window === window.top) {
              const clipLeft = Math.max(0, rect.left);
              const clipTop = Math.max(0, rect.top);
              const clipWidth = Math.max(0, rect.right - clipLeft);
              const clipHeight = Math.max(0, rect.bottom - clipTop);

              chrome.runtime.sendMessage({
                type: "GEMMA_PICK_FRAME",
                token: pickToken,
                mode,
                originalScrollTop,
                scrollHeight,
                clientHeight,
                bounds: {
                  viewportWidth: window.innerWidth,
                  viewportHeight: window.innerHeight,
                  clipLeft,
                  clipTop,
                  clipWidth,
                  clipHeight,
                },
              });
            } else {
              chrome.runtime.sendMessage({
                type: "GEMMA_PICK_FRAME",
                token: pickToken,
                mode,
                originalScrollTop,
                scrollHeight,
                clientHeight,
              });
              window.parent.postMessage(
                { __gemmaLocate: pickToken, rect },
                "*",
              );
            }
          };

          const onContextMenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            cancelPick();
          };

          const onKeyDown = (e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              e.stopImmediatePropagation();
              cancelPick();
            }
          };

          const onMessage = (ev) => {
            if (!ev.data || ev.data.__gemmaLocate !== pickToken) return;
            let matched = null;
            for (const ifr of document.querySelectorAll("iframe")) {
              if (ifr.contentWindow === ev.source) {
                matched = ifr;
                break;
              }
            }
            if (!matched) return;

            const r = matched.getBoundingClientRect();
            const st = getComputedStyle(matched);
            const contentLeft =
              r.left +
              (parseFloat(st.borderLeftWidth) || 0) +
              (parseFloat(st.paddingLeft) || 0);
            const contentTop =
              r.top +
              (parseFloat(st.borderTopWidth) || 0) +
              (parseFloat(st.paddingTop) || 0);

            const child = ev.data.rect;
            const translated = {
              left: Math.max(contentLeft, contentLeft + child.left),
              top: Math.max(contentTop, contentTop + child.top),
              right: Math.min(r.right, contentLeft + child.right),
              bottom: Math.min(r.bottom, contentTop + child.bottom),
            };

            if (window === window.top) {
              const clipLeft = Math.max(0, translated.left);
              const clipTop = Math.max(0, translated.top);
              const clipRight = Math.min(window.innerWidth, translated.right);
              const clipBottom = Math.min(
                window.innerHeight,
                translated.bottom,
              );

              chrome.runtime.sendMessage({
                type: "GEMMA_PICK_BOUNDS",
                token: pickToken,
                bounds: {
                  viewportWidth: window.innerWidth,
                  viewportHeight: window.innerHeight,
                  clipLeft,
                  clipTop,
                  clipWidth: Math.max(0, clipRight - clipLeft),
                  clipHeight: Math.max(0, clipBottom - clipTop),
                },
              });
            } else {
              window.parent.postMessage(
                { __gemmaLocate: pickToken, rect: translated },
                "*",
              );
            }
          };

          document.addEventListener("pointermove", onPointerMove, true);
          document.addEventListener("pointerout", onPointerOut, true);
          document.addEventListener("click", onClick, true);
          document.addEventListener("contextmenu", onContextMenu, true);
          window.addEventListener("contextmenu", onContextMenu, true);
          document.addEventListener("keydown", onKeyDown, true);
          window.addEventListener("keydown", onKeyDown, true);
          window.addEventListener("message", onMessage);

          window.__gemmaPickerCleanup = () => {
            document.removeEventListener("pointermove", onPointerMove, true);
            document.removeEventListener("pointerout", onPointerOut, true);
            document.removeEventListener("click", onClick, true);
            document.removeEventListener("contextmenu", onContextMenu, true);
            window.removeEventListener("contextmenu", onContextMenu, true);
            document.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("message", onMessage);
            overlay.remove();
            delete window.__gemmaPickerCleanup;
          };
        },
      })
      .catch(async (err) => {
        await cleanup();
        reject(err);
      });
  });
}

export async function captureFullPageAsset({
  onStatus = null,
  onPhase = null,
  onSliceProgress = null,
  onCancelHandle = null,
  onController = null,
} = {}) {
  const tab = await getActiveTabInfo();
  if (!tab?.id || isRestrictedUrl(tab.url)) {
    throw new Error("Cannot capture full page on this restricted URL.");
  }

  onPhase?.("picking");
  onStatus?.(
    "Hover & click the pane to capture (Esc or right-click to cancel)...",
  );

  const info = await pickScrollPane(tab.id, { onCancelHandle });
  if (!info) {
    onPhase?.("cancelled");
    onStatus?.("");
    return null;
  }

  if (info.clipWidth < 10 || info.clipHeight < 10) {
    throw new Error("Selected pane has no visible area to capture.");
  }

  const controller = createStitchController();
  onController?.(controller);
  onPhase?.("capturing");

  const targetFrame = { tabId: tab.id, frameIds: [info.frameId] };
  const slices = [];
  let scaleX = 1;
  let scaleY = 1;
  let drawnBottomCss = 0;

  try {
    await chrome.scripting.executeScript({
      target: targetFrame,
      args: [info.mode],
      func: (mode) => {
        const el =
          mode === "element"
            ? document.querySelector('[data-gemma-scroll-target="1"]')
            : document.scrollingElement || document.documentElement;
        el?.scrollTo({ top: 0, behavior: "instant" });
      },
    });
    await controller.wait(140);
    if (controller.stopRequested) return null;

    const stepCss = Math.max(40, Math.min(info.clientHeight, info.clipHeight));
    const maxScroll = Math.max(0, info.scrollHeight - info.clientHeight);
    const plannedTotal = Math.min(
      MAX_STITCH_SLICES,
      Math.max(1, Math.ceil(info.scrollHeight / stepCss)),
    );

    for (let i = 0; i < MAX_STITCH_SLICES; i++) {
      if (controller.stopRequested) break;

      if (i === 0) {
        onSliceProgress?.(1, plannedTotal);
        onStatus?.(`Capturing slice 1 / ~${plannedTotal}...`);
        const dataUrl = await throttleCaptureVisibleTab(
          tab.windowId,
          controller,
        );
        if (!dataUrl || controller.stopRequested) break;

        const bitmap = await decodeDataUrlToBitmap(dataUrl);

        scaleX = bitmap.width / info.viewportWidth;
        scaleY = bitmap.height / info.viewportHeight;

        slices.push({
          bitmap,
          srcYCss: info.clipTop,
          heightCss: stepCss,
          destYCss: 0,
        });
        drawnBottomCss = stepCss;

        if (maxScroll <= 2) break;
      } else {
        if (i === 1) {
          await chrome.scripting.executeScript({
            target: targetFrame,
            args: [info.mode],
            func: (mode) => {
              const root =
                mode === "element"
                  ? document.querySelector('[data-gemma-scroll-target="1"]')
                  : document.body;
              if (!root) return;
              for (const el of root.querySelectorAll("*")) {
                const pos = getComputedStyle(el).position;
                if (pos === "fixed" || pos === "sticky") {
                  el.dataset.gemmaHidden = "1";
                  el.dataset.gemmaPrevVis = el.style.visibility || "";
                  el.style.setProperty("visibility", "hidden", "important");
                }
              }
            },
          });
        }

        const targetY = Math.min(i * stepCss, maxScroll);
        const scrollResults = await chrome.scripting.executeScript({
          target: targetFrame,
          args: [info.mode, targetY],
          func: (mode, y) => {
            const el =
              mode === "element"
                ? document.querySelector('[data-gemma-scroll-target="1"]')
                : document.scrollingElement || document.documentElement;
            if (!el) return y;
            el.scrollTo({ top: y, behavior: "instant" });
            return el.scrollTop;
          },
        });
        const actualY = scrollResults?.[0]?.result ?? targetY;

        await controller.wait(150);
        if (controller.stopRequested) break;

        const currentTab = await getTabById(tab.id);
        if (!currentTab?.active) break;

        onSliceProgress?.(i + 1, plannedTotal);
        onStatus?.(`Capturing slice ${i + 1} / ~${plannedTotal}...`);

        const dataUrl = await throttleCaptureVisibleTab(
          tab.windowId,
          controller,
        );
        if (!dataUrl || controller.stopRequested) break;

        const bitmap = await decodeDataUrlToBitmap(dataUrl);

        const overlapCss = Math.max(0, drawnBottomCss - actualY);
        const newHeightCss = stepCss - overlapCss;

        if (newHeightCss <= 1) {
          bitmap.close();
          break;
        }

        slices.push({
          bitmap,
          srcYCss: info.clipTop + overlapCss,
          heightCss: newHeightCss,
          destYCss: drawnBottomCss,
        });
        drawnBottomCss += newHeightCss;

        if (
          actualY >= maxScroll - 2 ||
          drawnBottomCss * scaleY >= MAX_STITCH_PHYSICAL_HEIGHT
        ) {
          break;
        }
      }
    }

    if (!slices.length) return null;

    onPhase?.("stitching");
    onStatus?.(
      controller.stopRequested
        ? `Stitching ${slices.length} captured slice(s)...`
        : "Stitching lossless PNG...",
    );

    const outWidth = Math.round(info.clipWidth * scaleX);
    const outHeight = Math.min(
      MAX_STITCH_PHYSICAL_HEIGHT,
      Math.round(drawnBottomCss * scaleY),
    );

    const canvas = new OffscreenCanvas(outWidth, outHeight);
    const ctx = canvas.getContext("2d");

    const srcX = Math.round(info.clipLeft * scaleX);
    const srcW = outWidth;

    for (const slice of slices) {
      const destY = Math.round(slice.destYCss * scaleY);
      const remaining = outHeight - destY;
      if (remaining <= 0) break;

      const drawH = Math.min(remaining, Math.round(slice.heightCss * scaleY));
      const srcY = Math.round(slice.srcYCss * scaleY);
      ctx.drawImage(
        slice.bitmap,
        srcX,
        srcY,
        srcW,
        drawH,
        0,
        destY,
        outWidth,
        drawH,
      );
    }

    const blob = await canvas.convertToBlob({ type: "image/png" });
    const baseLabel =
      info.frameId !== 0
        ? "Full Pane (iframe)"
        : info.mode === "element"
          ? "Full Pane"
          : "Full Page";
    const label = controller.stopRequested
      ? `${baseLabel} · stopped (${slices.length})`
      : baseLabel;

    return makeCaptureAsset(blob, outWidth, outHeight, "full", label, {
      tabId: tab.id,
      url: tab.url || "",
    });
  } finally {
    onController?.(null);
    slices.forEach((s) => s.bitmap.close());
    try {
      await chrome.scripting.executeScript({
        target: targetFrame,
        args: [info.mode, info.originalScrollTop],
        func: (mode, origTop) => {
          for (const el of document.querySelectorAll(
            '[data-gemma-scroll-target="1"]',
          )) {
            if (mode === "element") {
              el.scrollTo({ top: origTop, behavior: "instant" });
              delete el.dataset.gemmaScrollTarget;
            }
          }
          for (const el of document.querySelectorAll(
            '[data-gemma-hidden="1"]',
          )) {
            const prev = el.dataset.gemmaPrevVis;
            if (prev) el.style.visibility = prev;
            else el.style.removeProperty("visibility");
            delete el.dataset.gemmaHidden;
            delete el.dataset.gemmaPrevVis;
          }
          if (mode !== "element") {
            const docEl = document.scrollingElement || document.documentElement;
            docEl?.scrollTo({ top: origTop, behavior: "instant" });
          }
        },
      });
    } catch {
      // Tab or frame may have navigated mid-capture
    }
    onPhase?.("done");
    onStatus?.("");
  }
}

// ---------- Unified Capture Context Extraction (DOM + Sparse-DOM OCR Fallback) ----------

export async function extractCaptureContext(
  asset,
  {
    maxChars = 6000,
    sparseThreshold = CAPTURE_SPARSE_DOM_CHARS,
    onStatus = null,
  } = {},
) {
  if (!asset?.blob) {
    return {
      text: "",
      source: "none",
      label: "",
      charCount: 0,
      blockCount: 0,
      truncated: false,
      fallbackReason: null,
    };
  }

  const isWebCapture = asset.source === "tab" || asset.source === "full";
  let domText = "";
  let fallbackReason = null;

  if (isWebCapture) {
    domText =
      asset.tabId != null
        ? await getTabTextById(asset.tabId, maxChars)
        : await getPageText(maxChars);

    if (domText.length >= sparseThreshold) {
      return {
        text: domText,
        source: "dom",
        label: "Visible webpage text",
        charCount: domText.length,
        blockCount: 0,
        truncated: domText.length >= maxChars,
        fallbackReason: null,
      };
    }

    fallbackReason =
      domText.length === 0
        ? "empty-dom"
        : `sparse-dom (<${sparseThreshold} chars: ${domText.length})`;
  } else {
    fallbackReason = `non-dom-source (${asset.source})`;
  }

  if (isTextDetectorSupported()) {
    try {
      onStatus?.("Running local OCR on full-res capture...");
      const ocr = await extractTextFromBlob(asset.blob, { maxChars });
      if (ocr.text.trim()) {
        return {
          text: ocr.text,
          source: "ocr",
          label: "Local OCR text extracted from full-resolution image",
          charCount: ocr.text.length,
          blockCount: ocr.blockCount,
          truncated: ocr.truncated,
          fallbackReason,
        };
      }
    } catch (err) {
      console.warn("[Capture OCR] Skipped:", err);
    } finally {
      onStatus?.("");
    }
  }

  if (domText) {
    return {
      text: domText,
      source: "dom",
      label: "Visible webpage text",
      charCount: domText.length,
      blockCount: 0,
      truncated: false,
      fallbackReason,
    };
  }

  return {
    text: "",
    source: "none",
    label: "",
    charCount: 0,
    blockCount: 0,
    truncated: false,
    fallbackReason,
  };
}
