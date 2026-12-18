// Web articles ("read later"): a page is cleaned into a readable article
// (Mozilla Readability, the engine of Firefox's reader view), made safe, and
// saved in the vault as a self-contained HTML file in documents/ plus a book
// note in books/, like a book. Used by the sync server (pages saved from the
// browser extension), and by the apps (Add link). See docs/DESIGN.md.
//
// Nothing here needs a browser: the caller passes an HTML parser
// (DOMParser in browsers, linkedom on the server).

import { Readability } from "@mozilla/readability";
import { parseMarkdown, stringifyMarkdown } from "./frontmatter";
import type { VaultFS } from "./fs";
import { newId } from "./ids";
import { extname, joinPath, safeFileName } from "./paths";

/** Turns an HTML string into a Document (DOMParser, linkedom's DOMParser, …). */
export type ParseHTML = (html: string) => Document;

/** What a browser hands over: the page as the reader saw it. */
export interface PageInput {
  url: string;
  html: string;
  /** The tab's title, used if the page has none. */
  title?: string;
}

/** A cleaned article, ready to save. */
export interface Article {
  url: string;
  title: string;
  byline?: string;
  siteName?: string;
  excerpt?: string;
  lang?: string;
  published?: string;
  /** Safe HTML of the article body (no scripts, styles, frames or forms). */
  content: string;
  /** Minutes to read, at about 230 words a minute. */
  minutes: number;
}

export class ArticleError extends Error {
  constructor(
    readonly code: "bad_url" | "not_html" | "no_article" | "fetch_failed" | "too_large",
    message: string,
  ) {
    super(message);
  }
}

// ── URLs ─────────────────────────────────────────────────────────────────

const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|ref_src|si)$/i;

/** Checks a URL to save: only http(s). Returns it parsed. */
export function checkArticleUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new ArticleError("bad_url", `“${url}” isn't a web address.`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ArticleError("bad_url", `Only web pages (http or https) can be saved, not “${u.protocol}” links.`);
  return u;
}

/**
 * The form two addresses of the same page share: no #fragment, no tracking
 * parameters (utm_…, fbclid, …), host in lower case, no trailing "?" or "/".
 */
export function normalizeArticleUrl(url: string): string {
  const u = checkArticleUrl(url);
  u.hash = "";
  for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
  u.searchParams.sort();
  let out = u.toString();
  if (out.endsWith("?")) out = out.slice(0, -1);
  if (out.endsWith("/") && u.pathname !== "/") out = out.slice(0, -1);
  return out;
}

function absolute(raw: string | null, base: string): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v) return null;
  try {
    return new URL(v, base).toString();
  } catch {
    return null;
  }
}

// ── Cleaning ─────────────────────────────────────────────────────────────

/** Elements dropped with everything inside them. */
const DROP = new Set(
  "script style iframe frame frameset object embed applet form input button select textarea option noscript template link meta base canvas audio video source track svg math dialog portal".split(
    " ",
  ),
);

/** Elements kept (others are unwrapped: their contents stay). */
const KEEP = new Set(
  "p br hr h1 h2 h3 h4 h5 h6 ul ol li blockquote pre code em strong b i u s sub sup a img figure figcaption table thead tbody tfoot tr th td caption colgroup col dl dt dd span div section article aside header footer small mark abbr cite q time kbd var samp del ins details summary picture".split(
    " ",
  ),
);

/** Attributes kept, per element ("*" for all). */
const ATTRS: Record<string, string[]> = {
  "*": ["id", "lang", "dir", "title"],
  a: ["href"],
  img: ["src", "alt", "width", "height"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan", "scope"],
  col: ["span"],
  colgroup: ["span"],
  ol: ["start", "reversed", "type"],
  li: ["value"],
  time: ["datetime"],
  blockquote: ["cite"],
  q: ["cite"],
  del: ["cite", "datetime"],
  ins: ["cite", "datetime"],
  details: ["open"],
};

/** Image attributes lazy-loading scripts use instead of src. */
const LAZY_SRC = ["data-src", "data-original", "data-lazy-src", "data-url", "data-hi-res-src", "data-full-src"];

/** Picks the largest candidate of a srcset. */
function largestFromSrcset(srcset: string): string | null {
  let best: { url: string; size: number } | null = null;
  for (const part of srcset.split(/,\s+/)) {
    const [url, desc = "1x"] = part.trim().split(/\s+/);
    if (!url) continue;
    const size = parseFloat(desc) * (desc.endsWith("w") ? 1 : 1000);
    if (!best || size > best.size) best = { url, size };
  }
  return best?.url ?? null;
}

/**
 * Prepares a page for Readability: real image sources instead of lazy-load
 * placeholders, and every link and image made absolute (Readability would
 * use the parser's base, which linkedom doesn't know).
 */
function preparePage(doc: Document, base: string): void {
  for (const img of Array.from(doc.querySelectorAll("img"))) {
    const lazy = LAZY_SRC.map((a) => img.getAttribute(a)).find((v) => v && !v.startsWith("data:"));
    const fromSet = largestFromSrcset(img.getAttribute("data-srcset") ?? img.getAttribute("srcset") ?? "");
    const src = lazy ?? fromSet ?? img.getAttribute("src");
    const abs = src?.startsWith("data:image/") ? src : absolute(src ?? null, base);
    if (abs) img.setAttribute("src", abs);
    else img.remove();
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
  }
  // A <picture>'s best source becomes its <img>'s src.
  for (const pic of Array.from(doc.querySelectorAll("picture"))) {
    const img = pic.querySelector("img");
    const set = Array.from(pic.querySelectorAll("source"))
      .map((s) => largestFromSrcset(s.getAttribute("srcset") ?? ""))
      .find(Boolean);
    if (img && !img.getAttribute("src") && set) {
      const abs = absolute(set, base);
      if (abs) img.setAttribute("src", abs);
    }
  }
  for (const a of Array.from(doc.querySelectorAll("a[href]"))) {
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("#")) continue;
    const abs = absolute(href, base);
    if (abs) a.setAttribute("href", abs);
    else a.removeAttribute("href");
  }
}

function safeHref(value: string): string | null {
  if (value.startsWith("#")) return value;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** A link to a spot on the article's own page stays a "#spot" link. */
function inPage(href: string | null, base: string): string | null {
  if (!href || href.startsWith("#")) return href;
  try {
    const u = new URL(href);
    const b = new URL(base);
    if (u.hash && u.origin === b.origin && u.pathname === b.pathname && u.search === b.search) return u.hash;
  } catch {
    /* keep it */
  }
  return href;
}

function safeSrc(value: string): string | null {
  if (/^data:image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(value)) {
    // SVG can carry scripts: only as an <img> (where scripts never run), and
    // the reader blocks scripts anyway.
    return value.replace(/\s+/g, "");
  }
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Makes article HTML safe to keep and show: an allow-list of elements and
 * attributes; no scripts, styles, event handlers, frames, forms, or
 * javascript: links. Relative links are resolved against `base`.
 */
export function sanitizeArticleHtml(html: string, parse: ParseHTML, base: string): string {
  const doc = parse(`<!DOCTYPE html><html><head></head><body>${html}</body></html>`);
  const clean = (el: Element) => {
    for (const child of Array.from(el.children)) {
      const tag = child.tagName.toLowerCase();
      if (DROP.has(tag)) {
        child.remove();
        continue;
      }
      clean(child);
      if (!KEEP.has(tag)) {
        child.replaceWith(...Array.from(child.childNodes));
        continue;
      }
      const allowed = new Set([...(ATTRS["*"] ?? []), ...(ATTRS[tag] ?? [])]);
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        if (!allowed.has(name)) {
          child.removeAttribute(attr.name);
          continue;
        }
        if (name === "href") {
          const v = inPage(safeHref(absolute(attr.value, base) ?? (attr.value.startsWith("#") ? attr.value : "")), base);
          if (v) child.setAttribute("href", v);
          else child.removeAttribute("href");
        } else if (name === "src") {
          const raw = attr.value.startsWith("data:") ? attr.value : absolute(attr.value, base);
          const v = raw ? safeSrc(raw) : null;
          if (v) child.setAttribute("src", v);
          else child.removeAttribute("src");
        } else if (name === "cite") {
          const v = safeHref(absolute(attr.value, base) ?? "");
          if (v) child.setAttribute("cite", v);
          else child.removeAttribute("cite");
        }
      }
      if (tag === "img" && !child.getAttribute("src")) child.remove();
      if (tag === "a" && child.getAttribute("href")?.startsWith("http")) child.setAttribute("rel", "noopener noreferrer");
    }
  };
  // Comments can hide conditional markup: drop them.
  const dropComments = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 8) child.parentNode?.removeChild(child);
      else dropComments(child);
    }
  };
  dropComments(doc.body);
  clean(doc.body);
  return doc.body.innerHTML.trim();
}

function textOf(html: string, parse: ParseHTML): string {
  return parse(`<!DOCTYPE html><html><body>${html}</body></html>`).body.textContent ?? "";
}

/** Minutes to read: about 230 words a minute (or 500 characters for Chinese, Japanese and Korean). */
export function readingMinutes(text: string): number {
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) ?? []).length;
  const words = text.replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g, " ").split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 230 + cjk / 500));
}

const clip = (s: string | null | undefined, max: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/**
 * Cleans a page into an article. Throws ArticleError("no_article") when the
 * page has no readable text (a login wall, an app, a page of links).
 */
export function extractArticle(input: PageInput, parse: ParseHTML): Article {
  // Without #fragment and tracking parameters: the address it is saved under.
  const url = normalizeArticleUrl(input.url);
  const doc = parse(input.html);
  preparePage(doc, url);
  const lang = doc.documentElement?.getAttribute("lang") ?? undefined;
  const parsed = new Readability(doc, { charThreshold: 200 }).parse();
  let content = parsed?.content ?? "";
  if (!content || (parsed?.textContent ?? "").trim().length < 50) {
    // Readability found no article: keep the page's text if there is some.
    const body = parse(input.html).body;
    if (!body || (body.textContent ?? "").replace(/\s+/g, " ").trim().length < 50) {
      throw new ArticleError("no_article", "This page has no article text to save (a sign-in page or an app?).");
    }
    preparePage(body.ownerDocument, url);
    content = body.innerHTML;
  }
  const safe = sanitizeArticleHtml(content, parse, url);
  const text = textOf(safe, parse);
  const title = clip(parsed?.title || input.title || doc.title || new URL(url).hostname, 300);
  return {
    url,
    title,
    byline: clip(parsed?.byline, 200) || undefined,
    siteName: clip(parsed?.siteName, 100) || new URL(url).hostname.replace(/^www\./, ""),
    excerpt: clip(parsed?.excerpt, 300) || undefined,
    lang: clip(parsed?.lang ?? lang, 20) || undefined,
    published: clip(parsed?.publishedTime, 40) || undefined,
    content: safe,
    minutes: readingMinutes(text),
  };
}

// ── Images ───────────────────────────────────────────────────────────────

export interface InlineLimits {
  /** Largest single image kept, in bytes. */
  maxImageBytes: number;
  /** All images of one article together, in bytes. */
  maxTotalBytes: number;
  /** How many images to fetch at the same time. */
  concurrency: number;
}

export const DEFAULT_INLINE_LIMITS: InlineLimits = { maxImageBytes: 2 * 1024 * 1024, maxTotalBytes: 12 * 1024 * 1024, concurrency: 4 };

function base64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const IMAGE_TYPE = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i;

/**
 * Copies the article's images into it (as data: URLs), so it reads offline
 * and syncs as one file. Images that fail, are too big, or go over the total
 * keep their web address. Never throws.
 */
export async function inlineImages(article: Article, parse: ParseHTML, fetchImpl: typeof fetch, limits: InlineLimits = DEFAULT_INLINE_LIMITS): Promise<Article> {
  const doc = parse(`<!DOCTYPE html><html><body>${article.content}</body></html>`);
  const imgs = Array.from(doc.querySelectorAll("img")).filter((img) => /^https?:/.test(img.getAttribute("src") ?? ""));
  if (imgs.length === 0) return article;
  let total = 0;
  const cache = new Map<string, Promise<string | null>>();
  const load = async (src: string): Promise<string | null> => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15_000);
      try {
        const res = await fetchImpl(src, { signal: ctrl.signal });
        const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
        if (!res.ok || !IMAGE_TYPE.test(type)) return null;
        const declared = Number(res.headers.get("content-length") ?? 0);
        if (declared > limits.maxImageBytes) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > limits.maxImageBytes || total + bytes.length > limits.maxTotalBytes) return null;
        total += bytes.length;
        return `data:${type.toLowerCase()};base64,${base64(bytes)}`;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return null;
    }
  };
  const queue = [...imgs];
  const worker = async () => {
    for (let img = queue.shift(); img; img = queue.shift()) {
      const src = img.getAttribute("src")!;
      if (!cache.has(src)) cache.set(src, load(src));
      const data = await cache.get(src)!;
      if (data) img.setAttribute("src", data);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, limits.concurrency) }, worker));
  return { ...article, content: doc.body.innerHTML };
}

// ── Fetching a page ──────────────────────────────────────────────────────

/** Downloads a page (for "save link"): HTML only, at most `maxBytes`. */
export async function fetchPage(url: string, fetchImpl: typeof fetch, maxBytes = 5 * 1024 * 1024): Promise<PageInput> {
  const u = checkArticleUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  let res: Response;
  try {
    res = await fetchImpl(u.toString(), {
      signal: ctrl.signal,
      redirect: "follow",
      headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
    });
  } catch (e) {
    clearTimeout(timer);
    throw new ArticleError("fetch_failed", `Couldn't load ${u.host}: ${(e as Error).name === "AbortError" ? "it took too long" : e instanceof Error ? e.message : String(e)}.`);
  }
  try {
    if (!res.ok) throw new ArticleError("fetch_failed", `${u.host} answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}.`);
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (type && !/text\/html|application\/xhtml\+xml/.test(type)) throw new ArticleError("not_html", `That link isn't a web page (${type.split(";")[0]}).`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) throw new ArticleError("too_large", "That page is too large to save.");
    const charset = /charset=([\w-]+)/i.exec(type)?.[1] ?? sniffCharset(bytes) ?? "utf-8";
    let html: string;
    try {
      html = new TextDecoder(charset).decode(bytes);
    } catch {
      html = new TextDecoder("utf-8").decode(bytes);
    }
    return { url: res.url || u.toString(), html };
  } finally {
    clearTimeout(timer);
  }
}

function sniffCharset(bytes: Uint8Array): string | null {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  return /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? null;
}

// ── Saving in the vault ──────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The saved file: a plain HTML page that opens in any browser. */
export function articleDocumentHtml(a: Article, saved: string): string {
  const meta = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${esc(a.title)}</title>`,
    a.byline ? `<meta name="author" content="${esc(a.byline)}">` : "",
    `<meta name="appreader:url" content="${esc(a.url)}">`,
    a.siteName ? `<meta name="appreader:site" content="${esc(a.siteName)}">` : "",
    `<meta name="appreader:saved" content="${esc(saved)}">`,
    `<meta name="appreader:minutes" content="${a.minutes}">`,
  ].filter(Boolean);
  const by = [a.byline, a.siteName].filter(Boolean).map((s) => esc(s!)).join(" · ");
  return `<!DOCTYPE html>
<html${a.lang ? ` lang="${esc(a.lang)}"` : ""}>
<head>
${meta.join("\n")}
</head>
<body>
<article>
<header>
<h1>${esc(a.title)}</h1>
<p class="byline">${by ? `${by} · ` : ""}<a href="${esc(a.url)}" rel="noopener noreferrer">Original</a></p>
</header>
${a.content}
</article>
</body>
</html>
`;
}

export interface SaveArticleOptions {
  tags?: string[];
  /** ISO time it was saved (default now). */
  saved?: string;
}

export interface SavedArticle {
  id: string;
  title: string;
  /** Vault path of the HTML file. */
  source: string;
  /** Vault path of the book note. */
  notePath: string;
  /** true if this page was already in the vault: nothing was written. */
  duplicate: boolean;
}

/** Tags as Obsidian writes them: no "#", no spaces. */
export function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out = new Set<string>();
  for (const t of tags) {
    if (typeof t !== "string") continue;
    const v = t.trim().replace(/^#+/, "").replace(/\s+/g, "-").replace(/[,#[\]{}]/g, "").slice(0, 60);
    if (v) out.add(v);
  }
  return [...out].slice(0, 20);
}

async function uniquePath(fs: VaultFS, dir: string, base: string, ext: string): Promise<string> {
  for (let i = 1; ; i++) {
    const path = joinPath(dir, `${i === 1 ? base : `${base} (${i})`}.${ext}`);
    if (!(await fs.exists(path))) return path;
  }
}

/** The book note of an already saved copy of this page, if any. */
export async function findSavedArticle(fs: VaultFS, url: string): Promise<SavedArticle | null> {
  const key = normalizeArticleUrl(url);
  for (const entry of await fs.list("books")) {
    if (entry.kind !== "file" || extname(entry.name) !== "md") continue;
    const notePath = joinPath("books", entry.name);
    let data: Record<string, unknown>;
    try {
      data = parseMarkdown<Record<string, unknown>>(await fs.readText(notePath)).data;
    } catch {
      continue;
    }
    if (data.type !== "document" || typeof data.url !== "string") continue;
    let other: string;
    try {
      other = normalizeArticleUrl(data.url);
    } catch {
      continue;
    }
    if (other === key && typeof data.id === "string" && typeof data.source === "string") {
      return { id: data.id, title: typeof data.title === "string" ? data.title : entry.name, source: data.source, notePath, duplicate: true };
    }
  }
  return null;
}

/**
 * Saves an article in the vault: documents/<title>.html and its book note
 * books/<title>.md. A page saved before (same address, ignoring tracking
 * parameters) isn't saved twice.
 */
export async function saveArticle(fs: VaultFS, article: Article, opts: SaveArticleOptions = {}): Promise<SavedArticle> {
  const existing = await findSavedArticle(fs, article.url);
  if (existing) return existing;
  const saved = opts.saved ?? new Date().toISOString();
  const base = safeFileName(article.title);
  await fs.mkdir("documents");
  await fs.mkdir("books");
  const source = await uniquePath(fs, "documents", base, "html");
  const notePath = await uniquePath(fs, "books", base, "md");
  const id = newId("d");
  const tags = cleanTags(opts.tags);
  const data = {
    id,
    type: "document",
    format: "html",
    title: article.title,
    author: article.byline,
    source,
    url: article.url,
    site: article.siteName,
    excerpt: article.excerpt,
    minutes: article.minutes,
    progress: 0,
    status: "unread",
    tags,
    added: saved.slice(0, 10),
    saved,
  };
  const body = [`# ${article.title}`, "", `[Original](${article.url})${article.siteName ? ` · ${article.siteName}` : ""}`, ...(article.excerpt ? ["", `> ${article.excerpt}`] : []), ""].join("\n");
  // The note first, as for books: a library scan meanwhile must not adopt the file.
  await fs.writeText(notePath, stringifyMarkdown(data, body));
  try {
    await fs.writeText(source, articleDocumentHtml(article, saved));
  } catch (e) {
    await fs.remove(notePath).catch(() => {});
    throw e;
  }
  return { id, title: article.title, source, notePath, duplicate: false };
}
