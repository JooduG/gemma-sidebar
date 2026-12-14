// Staged capture tray (extracted from chat.js). Owns the staged capture asset
// and its thumbnail rendering. The object-URL registry lives in the composer
// controller and is shared by reference so message-owned URLs are never
// revoked out from under the feed.

import { releaseCaptureAsset } from "./capture.js";

export function createCaptureTrayController({
  trayEl,
  thumbImgEl,
  titleEl,
  objectUrls,
  onChange,
}) {
  let staged = null;

  function renderCaptureTray() {
    if (!staged) {
      trayEl.hidden = true;
      return;
    }
    trayEl.hidden = false;
    thumbImgEl.src = staged.objectUrl;
    titleEl.textContent = `${staged.width}×${staged.height}px`;
  }

  function releaseStagedCapture(preserveUrl = null) {
    if (!staged) return;
    const url = staged.objectUrl;
    if (url && url !== preserveUrl && !objectUrls.includes(url)) {
      releaseCaptureAsset(staged);
    }
    staged = null;
    onChange();
  }

  function stageCapture(asset) {
    if (staged) {
      const prevUrl = staged.objectUrl;
      if (prevUrl && !objectUrls.includes(prevUrl)) {
        releaseCaptureAsset(staged);
      }
    }
    staged = asset;
    onChange();
  }

  return {
    get staged() {
      return staged;
    },
    stageCapture,
    releaseStagedCapture,
    renderCaptureTray,
  };
}
