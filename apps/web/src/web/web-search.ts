import { isDesktop } from "../platform/platform";

/**
 * Built-in web search: plain search pages (no AI, no API), shown in the side
 * panel. The desktop app shows any search engine in a real browser view; the
 * web version can only embed a page that allows it, i.e. your own SearXNG.
 */
export type Engine = "google" | "duckduckgo" | "bing" | "searxng" | "custom";

export interface WebSearchSettings {
  engine: Engine;
  /** Your SearXNG address, e.g. http://localhost:8080 */
  searxng: string;
  /** Any search address, with %s where the search words go. */
  custom: string;
}

export const ENGINES: { id: Engine; label: string }[] = [
  { id: "google", label: "Google" },
  { id: "duckduckgo", label: "DuckDuckGo" },
  { id: "bing", label: "Bing" },
  { id: "searxng", label: "SearXNG" },
  { id: "custom", label: "Custom address" },
];

const TEMPLATES: Record<"google" | "duckduckgo" | "bing", string> = {
  google: "https://www.google.com/search?q=%s",
  duckduckgo: "https://duckduckgo.com/?q=%s",
  bing: "https://www.bing.com/search?q=%s",
};

const KEY = "appreader.webSearch";

export function loadWebSettings(): WebSearchSettings {
  const fallback: WebSearchSettings = { engine: isDesktop ? "google" : "searxng", searxng: "", custom: "" };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<WebSearchSettings> | null;
    return { ...fallback, ...saved };
  } catch {
    return fallback;
  }
}

export function saveWebSettings(s: WebSearchSettings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
}

function isWebAddress(text: string): boolean {
  try {
    const u = new URL(text);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** The page to show for what was typed: a web address as is, otherwise a search. Null if the engine isn't set up. */
export function searchUrl(s: WebSearchSettings, typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  if (isWebAddress(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(text) && !/\s/.test(text)) return `https://${text}`;
  const q = encodeURIComponent(text);
  if (s.engine === "searxng") {
    const base = s.searxng.trim().replace(/\/+$/, "");
    return isWebAddress(base) ? `${base}/search?q=${q}` : null;
  }
  if (s.engine === "custom") {
    const t = s.custom.trim();
    return t.includes("%s") && isWebAddress(t.replace("%s", "x")) ? t.replace("%s", q) : null;
  }
  return TEMPLATES[s.engine].replace("%s", q);
}

/** In the web version only your own SearXNG (or a custom page that allows it) can be shown inside the panel. */
export function canEmbed(s: WebSearchSettings): boolean {
  return isDesktop || s.engine === "searxng" || s.engine === "custom";
}

// ---- Desktop: the native browser view (apps/desktop/src-tauri/src/web.rs) ----

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(cmd, args);
}

export const desktopView = {
  open: (url: string, b: Bounds) => invoke<void>("web_open", { url, ...b }),
  place: (b: Bounds) => invoke<void>("web_place", { ...b }),
  hide: () => invoke<void>("web_hide"),
  go: (action: "back" | "forward" | "reload") => invoke<void>("web_go", { action }),
  /** Calls back with the address whenever a page starts or finishes loading. */
  async onPage(cb: (url: string, loading: boolean) => void): Promise<() => void> {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<{ url: string; loading: boolean }>("web-page", (e) => cb(e.payload.url, e.payload.loading));
  },
};
