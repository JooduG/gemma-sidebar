// Chrome tabs, tabGroups, bookmarks, history wrappers and all-frame readers.
// Strictly DOM-free in extension context; imports only core.js.

import {
  canonicalizeUrl,
  formatDateTime,
  isRestrictedUrl,
  normalizeHttpUrl,
  normalizeIds,
  truncate,
  VALID_GROUP_COLORS,
} from "./core.js";

export function isTabInactive(tab) {
  return Boolean(tab?.discarded || tab?.status === "unloaded");
}

export async function getActiveTabInfo() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

export async function getTabById(tabId) {
  const id = Number(tabId);
  if (!Number.isInteger(id)) return null;
  try {
    return await chrome.tabs.get(id);
  } catch {
    return null;
  }
}

export async function queryTabs({
  currentWindowOnly = false,
  query = "",
} = {}) {
  const filter = String(query || "")
    .trim()
    .toLowerCase();
  const allTabs = await chrome.tabs.query(
    currentWindowOnly ? { currentWindow: true } : {},
  );
  if (!filter) return allTabs;

  return allTabs.filter(
    (t) =>
      (t.title || "").toLowerCase().includes(filter) ||
      (t.url || "").toLowerCase().includes(filter),
  );
}

export async function listTabsAndGroups({
  currentWindowOnly = true,
  query = "",
  limit = 35,
} = {}) {
  const matched = await queryTabs({ currentWindowOnly, query });
  const groups = await chrome.tabGroups.query(
    currentWindowOnly ? { windowId: chrome.windows.WINDOW_ID_CURRENT } : {},
  );

  const cap = Math.max(1, Math.min(100, Number(limit) || 35));
  const compactTabs = matched.slice(0, cap).map((t) => ({
    id: t.id,
    windowId: t.windowId,
    title: truncate(t.title || "(untitled)", 80),
    url: truncate(t.url || "", 140),
    active: Boolean(t.active),
    pinned: Boolean(t.pinned),
    isInactive: isTabInactive(t),
    groupId: t.groupId ?? -1,
  }));

  const compactGroups = groups.map((g) => ({
    id: g.id,
    windowId: g.windowId,
    title: g.title || "",
    color: g.color,
    collapsed: Boolean(g.collapsed),
  }));

  return {
    totalMatched: matched.length,
    returned: compactTabs.length,
    groups: compactGroups,
    tabs: compactTabs,
  };
}

// ---------- All-Frame Page Text & Selection Readers ----------

export async function getTabTextById(tabId, maxChars = 10000, prefetchedTab = null) {
  const tab = prefetchedTab || (await getTabById(tabId));
  if (!tab?.id || isRestrictedUrl(tab.url) || isTabInactive(tab)) {
    return "";
  }

  const perFrameCap = Math.min(8000, Math.max(2000, maxChars));
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      args: [perFrameCap],
      func: (cap) => (document.body?.innerText || "").trim().slice(0, cap),
    });

    const ordered = [...results]
      .sort((a, b) =>
        a.frameId === 0 ? -1
        : b.frameId === 0 ? 1
        : a.frameId - b.frameId,
      )
      .map((entry) => entry.result)
      .filter(Boolean);

    return ordered.join("\n\n---\n\n").slice(0, maxChars);
  } catch {
    return "";
  }
}

export async function getPageText(maxChars = 12000, tabId = null) {
  if (tabId != null) {
    return getTabTextById(tabId, maxChars);
  }
  const tab = await getActiveTabInfo();
  if (!tab?.id || isRestrictedUrl(tab.url) || isTabInactive(tab)) {
    return "";
  }
  return getTabTextById(tab.id, maxChars, tab);
}

export async function getActiveSelectionText(maxChars = 8000) {
  const tab = await getActiveTabInfo();
  if (!tab?.id || isRestrictedUrl(tab.url) || isTabInactive(tab)) {
    return { text: "", tab };
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        const sel = window.getSelection()?.toString().trim();
        if (sel) return sel;

        const el = document.activeElement;
        if (
          el &&
          (el.tagName === "TEXTAREA" ||
            (el.tagName === "INPUT" &&
              /^(text|search|url|email|tel)$/i.test(el.type || "text"))) &&
          typeof el.selectionStart === "number" &&
          typeof el.selectionEnd === "number" &&
          el.selectionEnd > el.selectionStart
        ) {
          return el.value.slice(el.selectionStart, el.selectionEnd).trim();
        }
        return "";
      },
    });

    const ordered = [...results].sort((a, b) =>
      a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : a.frameId - b.frameId,
    );
    const hit = ordered.find((entry) => entry?.result);
    return { text: hit?.result ? hit.result.slice(0, maxChars) : "", tab };
  } catch {
    return { text: "", tab };
  }
}

export async function getSelectionOrPage(maxPageChars = 12000) {
  const { text: selected, tab } = await getActiveSelectionText(maxPageChars);
  if (selected) {
    return {
      source: "selection",
      text: selected,
      title: tab?.title || "",
      url: tab?.url || "",
      tabId: tab?.id ?? null,
    };
  }

  const pageText = tab?.id ? await getTabTextById(tab.id, maxPageChars) : "";
  return {
    source: "page",
    text: pageText,
    title: tab?.title || "",
    url: tab?.url || "",
    tabId: tab?.id ?? null,
  };
}

export async function readMultipleTabs(
  tabIds = [],
  { maxCharsPerTab = 8000 } = {},
) {
  const ids = normalizeIds(tabIds);
  if (!ids.length) return [];

  const allTabs = await chrome.tabs.query({});
  const tabMap = new Map(allTabs.map((t) => [t.id, t]));

  return Promise.all(
    ids.map(async (id) => {
      const tab = tabMap.get(id);
      if (!tab) {
        return {
          tabId: id,
          missing: true,
          restricted: false,
          isInactive: false,
          title: "",
          url: "",
          text: "",
          charCount: 0,
        };
      }

      const restricted = isRestrictedUrl(tab.url);
      const inactive = isTabInactive(tab);
      if (restricted || inactive) {
        return {
          tabId: tab.id,
          missing: false,
          restricted,
          isInactive: inactive,
          active: Boolean(tab.active),
          title: tab.title || "(untitled)",
          url: tab.url || "",
          text: "",
          charCount: 0,
        };
      }

      const text = await getTabTextById(tab.id, maxCharsPerTab);
      return {
        tabId: tab.id,
        missing: false,
        restricted: false,
        isInactive: false,
        active: Boolean(tab.active),
        title: tab.title || "(untitled)",
        url: tab.url || "",
        text,
        charCount: text.length,
      };
    }),
  );
}

// ---------- Tab Mutation Wrappers ----------

export async function openTab(rawUrl) {
  const href = normalizeHttpUrl(rawUrl);
  const parsed = new URL(href);
  const created = await chrome.tabs.create({ url: href });
  return { openedTabId: created.id, url: href, hostname: parsed.hostname };
}

export async function openUrlInNewTab(url) {
  if (!url) return null;
  try {
    return await chrome.tabs.create({ url });
  } catch {
    return null;
  }
}

export async function getTabGroupById(groupId) {
  if (typeof groupId !== "number" || groupId < 0) return null;
  try {
    return await chrome.tabGroups.get(groupId);
  } catch {
    return null;
  }
}

export async function resolveExistingTabs(tabIds = []) {
  const ids = normalizeIds(tabIds);
  if (!ids.length) return [];
  const allTabs = await chrome.tabs.query({});
  const tabMap = new Map(allTabs.map((t) => [t.id, t]));
  return ids.map((id) => tabMap.get(id)).filter(Boolean);
}

export async function focusTab(tabId) {
  const target = await getTabById(tabId);
  if (!target) {
    throw new Error(`Tab ${tabId} does not exist.`);
  }
  const wasInactive = isTabInactive(target);
  await chrome.tabs.update(target.id, { active: true });
  if (target.windowId != null) {
    try {
      await chrome.windows.update(target.windowId, { focused: true });
    } catch {
      // Window may have closed concurrently
    }
  }
  return {
    focusedTabId: target.id,
    title: target.title || "(untitled)",
    url: target.url || "",
    wasInactive,
  };
}

export async function setTabsPinned(tabIds, pinned) {
  const validTabs = await resolveExistingTabs(tabIds);
  if (!validTabs.length) {
    throw new Error("None of the provided tabIds exist.");
  }
  const flag = Boolean(pinned);
  await Promise.all(
    validTabs.map((t) => chrome.tabs.update(t.id, { pinned: flag })),
  );
  return {
    updatedCount: validTabs.length,
    pinned: flag,
    tabIds: validTabs.map((t) => t.id),
  };
}

export async function closeTabs(tabIds) {
  const validTabs = await resolveExistingTabs(tabIds);
  if (!validTabs.length) {
    return { closedCount: 0, closedTabIds: [], closedTabs: [] };
  }
  const ids = validTabs.map((t) => t.id);
  await chrome.tabs.remove(ids);
  return {
    closedCount: ids.length,
    closedTabIds: ids,
    closedTabs: validTabs.map((t) => ({
      id: t.id,
      title: truncate(t.title || t.url || "(untitled)", 70),
    })),
  };
}

export async function findExactDuplicateTabs({ currentWindowOnly = true } = {}) {
  const tabs = await chrome.tabs.query(
    currentWindowOnly ? { currentWindow: true } : {},
  );
  const byUrl = new Map();
  for (const tab of tabs) {
    if (!tab.url) continue;
    const key = canonicalizeUrl(tab.url);
    if (!byUrl.has(key)) byUrl.set(key, []);
    byUrl.get(key).push(tab);
  }

  const duplicates = [];
  for (const group of byUrl.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.index - b.index;
    });
    duplicates.push(...sorted.slice(1));
  }

  return duplicates;
}

export async function groupTabs(
  tabIds,
  { title, color, collapsed, ungroup = false } = {},
) {
  const validTabs = await resolveExistingTabs(tabIds);
  if (!validTabs.length) {
    throw new Error("None of the provided tabIds exist.");
  }

  if (ungroup) {
    const ids = validTabs.map((t) => t.id);
    await chrome.tabs.ungroup(ids);
    return { ungroupedCount: ids.length, tabIds: ids };
  }

  const targetWindowId = validTabs[0].windowId;
  const sameWindowIds = validTabs
    .filter((t) => t.windowId === targetWindowId)
    .map((t) => t.id);
  const skippedOtherWindowCount = validTabs.length - sameWindowIds.length;

  const groupId = await chrome.tabs.group({
    tabIds: sameWindowIds,
    createProperties: { windowId: targetWindowId },
  });

  const updateProps = {};
  if (typeof title === "string" && title.trim()) {
    updateProps.title = truncate(title.trim(), 32);
  }
  if (typeof color === "string") {
    const normalizedColor = color.toLowerCase().trim().replace("gray", "grey");
    if (VALID_GROUP_COLORS.has(normalizedColor)) {
      updateProps.color = normalizedColor;
    }
  }
  if (typeof collapsed === "boolean") {
    updateProps.collapsed = collapsed;
  }

  if (Object.keys(updateProps).length) {
    await chrome.tabGroups.update(groupId, updateProps);
  }

  return {
    groupId,
    windowId: targetWindowId,
    tabIds: sameWindowIds,
    tabCount: sameWindowIds.length,
    ...(skippedOtherWindowCount ? { skippedOtherWindowCount } : {}),
    ...updateProps,
  };
}

// ---------- Bookmarks & History Wrappers ----------

export async function searchBookmarks({ query = "", limit = 15 } = {}) {
  const q = String(query || "").trim();
  const cap = Math.max(1, Math.min(25, Number(limit) || 15));

  const raw =
    q ?
      await chrome.bookmarks.search(q)
    : await chrome.bookmarks.getRecent(cap);

  const bookmarks = raw
    .filter((b) => Boolean(b.url))
    .slice(0, cap)
    .map((b) => ({
      id: b.id,
      title: truncate(b.title || "(untitled)", 80),
      url: truncate(b.url, 140),
    }));

  return { count: bookmarks.length, bookmarks };
}

export async function createBookmark({ title = "", url = "" } = {}) {
  const activeTab = await getActiveTabInfo();
  const resolvedTitle = String(title || activeTab?.title || "").trim();
  const rawUrl = String(url || activeTab?.url || "").trim();

  if (!rawUrl || isRestrictedUrl(rawUrl)) {
    throw new Error("Cannot bookmark a missing or restricted URL.");
  }
  const resolvedUrl = normalizeHttpUrl(rawUrl);

  const created = await chrome.bookmarks.create({
    title: truncate(resolvedTitle || resolvedUrl, 100),
    url: resolvedUrl,
  });

  return { id: created.id, title: created.title, url: created.url };
}

export async function searchHistory({
  query = "",
  daysBack = 7,
  limit = 15,
} = {}) {
  const text = String(query || "").trim();
  const days = Math.max(0.1, Math.min(365, Number(daysBack) || 7));
  const maxResults = Math.max(1, Math.min(25, Number(limit) || 15));
  const startTime = Date.now() - days * 24 * 60 * 60 * 1000;

  const items = await chrome.history.search({
    text,
    startTime,
    maxResults,
  });

  const compact = items.map((item) => ({
    title: truncate(item.title || "(untitled)", 80),
    url: truncate(item.url || "", 140),
    visitCount: item.visitCount ?? 1,
    lastVisit: formatDateTime(item.lastVisitTime),
  }));

  return { count: compact.length, daysBack: days, items: compact };
}
