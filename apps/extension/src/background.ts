// Right-click menus and the keyboard shortcut. The toolbar button opens the
// popup instead (popup.ts).
import { ApiError, getSettings, isSavable, savePage, saveTab } from "./api";

const MENU_PAGE = "save-page";
const MENU_LINK = "save-link";

chrome.runtime.onInstalled.addListener(async (details) => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: MENU_PAGE, title: "Save page to AppReader", contexts: ["page"], documentUrlPatterns: ["http://*/*", "https://*/*"] });
  chrome.contextMenus.create({ id: MENU_LINK, title: "Save link to AppReader", contexts: ["link"], targetUrlPatterns: ["http://*/*", "https://*/*"] });
  if (details.reason === "install" && !(await getSettings())) await chrome.runtime.openOptionsPage();
});

/** The result on the toolbar button: ✓ saved, = already saved, ! failed. */
async function badge(tabId: number | undefined, kind: "ok" | "dup" | "fail", title: string) {
  const text = { ok: "✓", dup: "=", fail: "!" }[kind];
  const color = { ok: "#1f7a4d", dup: "#55606e", fail: "#b42318" }[kind];
  await chrome.action.setBadgeBackgroundColor({ color, ...(tabId !== undefined ? { tabId } : {}) });
  await chrome.action.setBadgeText({ text, ...(tabId !== undefined ? { tabId } : {}) });
  await chrome.action.setTitle({ title, ...(tabId !== undefined ? { tabId } : {}) });
  setTimeout(() => {
    chrome.action.setBadgeText({ text: "", ...(tabId !== undefined ? { tabId } : {}) }).catch(() => {});
    chrome.action.setTitle({ title: "Save to AppReader", ...(tabId !== undefined ? { tabId } : {}) }).catch(() => {});
  }, 8000);
}

/** Saves and reports on the button. Also the result for tests (lastResult). */
async function run(tabId: number | undefined, save: () => Promise<{ title: string; duplicate: boolean }>) {
  const s = await getSettings();
  let result: { ok: boolean; message: string };
  if (!s) {
    result = { ok: false, message: "Connect the extension to your sync server first." };
    await chrome.runtime.openOptionsPage();
  } else {
    try {
      const saved = await save();
      result = { ok: true, message: saved.duplicate ? `Already saved: “${saved.title}”.` : `Saved “${saved.title}”.` };
      await badge(tabId, saved.duplicate ? "dup" : "ok", result.message);
    } catch (e) {
      result = { ok: false, message: e instanceof ApiError ? e.message : `Couldn't save: ${(e as Error).message}` };
    }
  }
  if (!result.ok) await badge(tabId, "fail", result.message);
  await chrome.storage.session?.set({ lastResult: { ...result, at: Date.now() } }).catch(() => {});
  return result;
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_LINK && info.linkUrl) {
    const url = info.linkUrl;
    void run(tab?.id, async () => savePage((await getSettings())!, { url }));
  } else if (info.menuItemId === MENU_PAGE && tab) {
    void run(tab.id, async () => saveTab((await getSettings())!, tab));
  }
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "save-page") return;
  tab ??= (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab || !isSavable(tab.url)) return;
  void run(tab.id, async () => saveTab((await getSettings())!, tab!));
});

// For tests: the same actions as the menus, without clicking a menu.
(globalThis as { appreaderTest?: unknown }).appreaderTest = {
  saveLink: (url: string, tabId?: number) => run(tabId, async () => savePage((await getSettings())!, { url })),
  savePageInTab: async (tabId: number) => {
    const tab = await chrome.tabs.get(tabId);
    return run(tabId, async () => saveTab((await getSettings())!, tab));
  },
};
