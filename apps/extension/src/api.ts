// Talks to the user's AppReader sync server. Only the server address, the
// username and this browser's own key are stored (never the password).

export interface Settings {
  server: string;
  token: string;
  username?: string;
}

export interface SaveResult {
  title: string;
  duplicate: boolean;
}

export class ApiError extends Error {}

const KEY = "appreader.settings";

export async function getSettings(): Promise<Settings | null> {
  const got = await chrome.storage.local.get(KEY);
  const s = got[KEY] as Settings | undefined;
  return s?.server && s.token ? s : null;
}

export async function clearSettings(): Promise<void> {
  await chrome.storage.local.remove(KEY);
}

export function cleanServerUrl(input: string): string {
  let s = input.trim();
  if (!s) throw new ApiError("Enter your sync server's address.");
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new ApiError("That isn't a web address.");
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

async function call(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(`Can't reach your sync server at ${new URL(url).host}. Is it running?`);
  }
}

async function errorOf(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  if (res.status === 401) return new ApiError("This browser was signed out of the sync server. Sign in again in the extension's options.");
  return new ApiError(body.message ?? `The sync server answered ${res.status}.`);
}

/** Signs this browser in to an account on the server; only its own key is kept, never the password. */
export async function connect(serverInput: string, username: string, password: string, name = "Browser extension"): Promise<Settings> {
  const server = cleanServerUrl(serverInput);
  username = username.trim();
  if (!username || !password) throw new ApiError("Enter your username and password.");
  const info = await call(`${server}/api/info`, {});
  const body = (await info.json().catch(() => null)) as { app?: string; accounts?: boolean } | null;
  if (!info.ok || body?.app !== "appreader-sync") throw new ApiError(`${new URL(server).host} isn't an AppReader sync server.`);
  if (!body.accounts) throw new ApiError("That sync server is from before accounts: update it to the latest version.");
  const res = await call(`${server}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password, device: name }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { message?: string };
    throw new ApiError(err.message ?? `The sync server answered ${res.status}.`);
  }
  const signed = (await res.json()) as { token: string; user: { username: string } };
  const settings: Settings = { server, token: signed.token, username: signed.user.username };
  await chrome.storage.local.set({ [KEY]: settings });
  return settings;
}

/** Signs this browser out on the server (best effort) and forgets it here. */
export async function disconnect(): Promise<void> {
  const s = await getSettings();
  if (s) await fetch(`${s.server}/api/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${s.token}` } }).catch(() => {});
  await clearSettings();
}

export async function isSaved(s: Settings, url: string): Promise<{ saved: boolean; title?: string }> {
  const res = await call(`${s.server}/api/articles?url=${encodeURIComponent(url)}`, { headers: { Authorization: `Bearer ${s.token}` } });
  if (!res.ok) throw await errorOf(res);
  return (await res.json()) as { saved: boolean; title?: string };
}

/** Saves a page. With `html` (the page as you see it) the server cleans that; without, it downloads the page. */
export async function savePage(s: Settings, page: { url: string; html?: string; title?: string; tags?: string[] }): Promise<SaveResult> {
  const res = await call(`${s.server}/api/articles`, {
    method: "POST",
    headers: { Authorization: `Bearer ${s.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(page),
  });
  if (!res.ok) throw await errorOf(res);
  const body = (await res.json()) as { title: string; duplicate: boolean };
  return { title: body.title, duplicate: body.duplicate };
}

export const parseTags = (s: string) =>
  [...new Set(s.split(/[,\n]/).map((t) => t.trim().replace(/^#/, "")).filter(Boolean))];

/** Pages the extension can't read (the browser's own pages, the web store). */
export const isSavable = (url?: string) => !!url && /^https?:\/\//i.test(url);

/** Reads the page as you see it, in the tab. Runs only after you ask. */
export async function readTab(tabId: number): Promise<{ url: string; html: string; title: string }> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({ url: location.href, html: document.documentElement.outerHTML, title: document.title }),
  });
  const page = result?.result as { url: string; html: string; title: string } | undefined;
  if (!page) throw new ApiError("Couldn't read this page.");
  return page;
}

/** Saves a tab: the page as shown (so pages behind a sign-in work), or by address if it can't be read. */
export async function saveTab(s: Settings, tab: { id?: number; url?: string; title?: string }, tags: string[] = []): Promise<SaveResult> {
  if (!isSavable(tab.url)) throw new ApiError("This page can't be saved (only web pages can).");
  let page: { url: string; html?: string; title?: string } = { url: tab.url!, title: tab.title };
  if (tab.id !== undefined) {
    try {
      page = await readTab(tab.id);
    } catch {
      // No access (another extension's page, a PDF viewer…): the server downloads it.
    }
  }
  return savePage(s, { ...page, tags });
}
