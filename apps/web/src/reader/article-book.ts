// A saved web article (documents/*.html) as a foliate-js "book": one section
// holding the article, its headings as the table of contents. Highlights,
// search, Ask and reading position then work as in any book. The page is
// cleaned again here (the file may have been edited, or copied in by hand),
// and the reader blocks scripts anyway.

import { sanitizeArticleHtml } from "@appreader/core";
import type { FoliateBook } from "./foliate";

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

const STYLE = `
img, video { max-width: 100%; height: auto; }
figure { margin: 1em 0; }
figcaption { font-size: 0.9em; opacity: 0.75; }
pre { white-space: pre-wrap; }
table { border-collapse: collapse; max-width: 100%; }
td, th { border: 1px solid rgba(128,128,128,0.4); padding: 0.25em 0.5em; }
header .byline { opacity: 0.75; font-size: 0.9em; }
a.remote-image { display: inline-block; font-size: 0.9em; opacity: 0.8; }
`;

export interface ArticleMeta {
  title: string;
  author?: string;
  url?: string;
  lang?: string;
}

/** Reads the title, author, address and language a saved page records about itself. */
export function readArticleMeta(html: string): ArticleMeta {
  const doc = parse(html);
  const meta = (name: string) => doc.querySelector(`meta[name="${name}"]`)?.getAttribute("content")?.trim() || undefined;
  return {
    title: doc.title.trim() || doc.querySelector("h1")?.textContent?.trim() || "",
    author: meta("author"),
    url: meta("appreader:url"),
    lang: doc.documentElement.getAttribute("lang") || undefined,
  };
}

export function makeArticleBook(html: string): FoliateBook {
  const meta = readArticleMeta(html);
  const source = parse(html);
  // Without the page's address, relative links and pictures can't be found.
  const NOWHERE = "https://appreader.invalid/";
  const body = sanitizeArticleHtml(source.body?.innerHTML ?? "", parse, meta.url ?? NOWHERE);

  // Headings get stable ids, so the contents (and links to them) can find them.
  const page = parse(`<!DOCTYPE html><html><head></head><body>${body}</body></html>`);
  for (const a of Array.from(page.querySelectorAll('a[href^="https://appreader.invalid/"]'))) a.removeAttribute("href");
  // Pictures not saved inside the page (too large, or relative in a page
  // saved by hand) aren't loaded from the web: the reader works offline and
  // doesn't tell sites what you read. They become a link to the picture.
  for (const img of Array.from(page.querySelectorAll("img"))) {
    const src = img.getAttribute("src") ?? "";
    if (src.startsWith("data:image/")) continue;
    if (src.startsWith(NOWHERE)) {
      img.remove();
      continue;
    }
    const a = page.createElement("a");
    a.href = src;
    a.className = "remote-image";
    a.textContent = `Picture${img.getAttribute("alt") ? `: ${img.getAttribute("alt")}` : ""} (not saved)`;
    img.replaceWith(a);
  }
  const toc: { label: string; href: string; subitems: { label: string; href: string }[] | null }[] = [];
  let n = 0;
  for (const h of Array.from(page.body.querySelectorAll("h1, h2, h3"))) {
    if (!h.id) h.id = `ar-h-${++n}`;
    const label = (h.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!label) continue;
    const item = { label, href: `0#${h.id}` };
    const last = toc[toc.length - 1];
    if (h.tagName === "H3" && last) (last.subitems ??= []).push(item);
    else toc.push({ ...item, subitems: null });
  }

  const lang = meta.lang ? ` lang="${meta.lang.replace(/"/g, "")}"` : "";
  const title = meta.title.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const str = `<!DOCTYPE html><html${lang}><head><meta charset="utf-8"><title>${title}</title><style>${STYLE}</style></head><body>${page.body.innerHTML}</body></html>`;
  const blob = new Blob([str], { type: "text/html" });
  let url: string | null = null;
  const firstImage = page.body.querySelector("img")?.getAttribute("src") ?? null;

  const book = {
    metadata: { title: meta.title, author: meta.author ? [{ name: meta.author }] : [], language: meta.lang, identifier: meta.url },
    dir: "ltr",
    rendition: { layout: "reflowable" },
    toc,
    sections: [
      {
        id: 0,
        // Images don't count towards the length (they'd skew progress).
        size: Math.max(1, blob.size - (str.match(/src="data:[^"]*"/g) ?? []).reduce((a, s) => a + s.length, 0)),
        linear: "yes",
        load: () => (url ??= URL.createObjectURL(blob)),
        unload: () => {
          if (url) URL.revokeObjectURL(url);
          url = null;
        },
        createDocument: () => parse(str),
      },
    ],
    resolveHref: (href: string) => {
      const [, id] = href.split("#");
      return { index: 0, anchor: (doc: globalThis.Document) => (id ? doc.getElementById(id) : null) };
    },
    splitTOCHref: (href: string) => {
      const [, id] = (href ?? "").split("#");
      return [0, id ?? null];
    },
    getTOCFragment: (doc: globalThis.Document, id: string) => doc.getElementById(id),
    isExternal: (href: string) => /^(https?|mailto):/i.test(href),
    // The article's first picture (when it is part of the file) is its cover.
    getCover: async () => (firstImage?.startsWith("data:image/") ? await (await fetch(firstImage)).blob() : null),
    destroy: () => book.sections[0]!.unload(),
  };
  return book as unknown as FoliateBook;
}
