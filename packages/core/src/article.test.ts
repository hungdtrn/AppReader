import { DOMParser as LinkedomParser } from "linkedom";
import { describe, expect, test } from "vitest";
import {
  ArticleError,
  articleDocumentHtml,
  cleanTags,
  extractArticle,
  fetchPage,
  inlineImages,
  normalizeArticleUrl,
  readingMinutes,
  sanitizeArticleHtml,
  saveArticle,
} from "./article";
import { parseMarkdown } from "./frontmatter";
import { MemoryFS } from "./memory-fs";
import { Vault } from "./vault";

const parse = (html: string) => new LinkedomParser().parseFromString(html, "text/html") as unknown as Document;

const para = (n: number, word = "territory") =>
  Array.from({ length: n }, (_, i) => `<p>Paragraph ${i + 1}: the map is not the ${word}, and every model leaves something out of the picture it draws for us.</p>`).join("\n");

const BLOG = `<!DOCTYPE html>
<html lang="en">
<head>
  <title>Why every map is a model | The Cartographer</title>
  <meta property="og:title" content="Why every map is a model">
  <meta property="og:site_name" content="The Cartographer">
  <meta name="author" content="Ada Mapmaker">
  <meta name="description" content="Maps leave things out on purpose.">
  <style>body { color: red }</style>
  <script>window.tracking = 1</script>
</head>
<body>
  <nav><a href="/">Home</a> <a href="/about">About</a> <a href="/archive">Archive</a></nav>
  <aside class="sidebar"><h3>Subscribe</h3><form action="/subscribe"><input name="email"><button>Go</button></form></aside>
  <div class="ad"><iframe src="https://ads.example/banner"></iframe></div>
  <main>
    <article>
      <h1>Why every map is a model</h1>
      <p class="byline">By Ada Mapmaker</p>
      ${para(6)}
      <p>See the <a href="/maps/scale" onclick="steal()">notes on scale</a>, the <a href="javascript:alert(1)">bad link</a> and <a href="#fn1">a footnote</a>.</p>
      <figure><img src="/img/placeholder.gif" data-src="/img/coast.png" alt="A coastline" onerror="x()"><figcaption>The coast</figcaption></figure>
      <img srcset="/img/small.jpg 400w, /img/large.jpg 1600w" alt="Responsive">
      <p style="color: red">Styled paragraph with <span onmouseover="y()">a span</span> and <custom-tag>custom text</custom-tag>.</p>
      <!-- <script>hidden()</script> -->
      ${para(4, "land")}
      <p id="fn1">1. A footnote.</p>
    </article>
  </main>
  <footer>© The Cartographer · <a href="/privacy">Privacy</a></footer>
  <script src="/app.js"></script>
</body>
</html>`;

describe("extractArticle", () => {
  const a = extractArticle({ url: "https://maps.example/posts/why-maps?utm_source=x#top", html: BLOG }, parse);

  test("is saved under its address without tracking or #fragment", () => {
    expect(a.url).toBe("https://maps.example/posts/why-maps");
  });

  test("finds the title, author, site, language and an excerpt", () => {
    expect(a.title).toBe("Why every map is a model");
    expect(a.byline).toMatch(/Ada Mapmaker/);
    expect(a.siteName).toBe("The Cartographer");
    expect(a.lang).toBe("en");
    expect(a.excerpt).toBe("Maps leave things out on purpose.");
    expect(a.minutes).toBeGreaterThanOrEqual(1);
  });

  test("keeps the article and drops the page around it", () => {
    expect(a.content).toContain("Paragraph 1: the map is not the territory");
    expect(a.content).toContain("Paragraph 4: the map is not the land");
    expect(a.content).not.toMatch(/Subscribe|Privacy|ads\.example/);
  });

  test("leaves no scripts, styles, handlers, forms, frames or comments", () => {
    expect(a.content).not.toMatch(/<script|<style|<iframe|<form|<input|onclick|onerror|onmouseover|style=|javascript:|<!--|hidden\(\)/i);
    expect(a.content).not.toContain("<custom-tag");
    expect(a.content).toContain("custom text");
  });

  test("makes links and images absolute, and uses the real image behind lazy loading", () => {
    expect(a.content).toContain('href="https://maps.example/maps/scale"');
    expect(a.content).toContain('src="https://maps.example/img/coast.png"');
    expect(a.content).not.toContain("placeholder.gif");
    expect(a.content).toContain('src="https://maps.example/img/large.jpg"');
    expect(a.content).not.toContain("srcset");
    expect(a.content).toContain('href="#fn1"');
  });

  test("a page without article text is refused", () => {
    const login = `<html><head><title>Sign in</title></head><body><form><input name="u"><input type="password"><button>Sign in</button></form></body></html>`;
    expect(() => extractArticle({ url: "https://x.example/login", html: login }, parse)).toThrow(ArticleError);
  });

  test("a short page that Readability skips still keeps its text", () => {
    const short = `<html><head><title>Short note</title></head><body><div>${"A short page with a few sentences of real text in it. ".repeat(3)}</div></body></html>`;
    const s = extractArticle({ url: "https://x.example/short", html: short }, parse);
    expect(s.title).toBe("Short note");
    expect(s.content).toContain("A short page");
  });

  test("only web addresses", () => {
    expect(() => extractArticle({ url: "file:///etc/passwd", html: BLOG }, parse)).toThrow(/Only web pages/);
    expect(() => extractArticle({ url: "not a url", html: BLOG }, parse)).toThrow(/isn't a web address/);
  });
});

describe("sanitizeArticleHtml", () => {
  test("keeps safe images and drops unsafe ones", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const html = sanitizeArticleHtml(
      `<img src="${png}"><img src="data:text/html;base64,PHNjcmlwdD4="><img src="javascript:x"><svg><script>x()</script></svg><math><mi>x</mi></math>`,
      parse,
      "https://a.example/",
    );
    expect(html).toBe(`<img src="${png}">`);
  });

  test("relative links resolve against the page; links open nothing else", () => {
    const html = sanitizeArticleHtml(`<a href="../x" target="_top" onclick="f()">x</a><a href="mailto:a@b.c">m</a><a href="data:text/html,hi">d</a>`, parse, "https://a.example/b/c");
    const links = [...parse(`<body>${html}</body>`).querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.getAttribute("rel"), a.getAttribute("target"), a.getAttribute("onclick")]);
    expect(links).toEqual([
      ["https://a.example/x", "noopener noreferrer", null, null],
      ["mailto:a@b.c", null, null, null],
      [null, null, null, null],
    ]);
  });

  test("tables, lists and quotes keep their useful attributes only", () => {
    const html = sanitizeArticleHtml(
      `<table class="t" border="1"><tr><td colspan="2" bgcolor="red">a</td></tr></table><ol start="3"><li>x</li></ol><blockquote cite="/src">q</blockquote>`,
      parse,
      "https://a.example/",
    );
    expect(html.replace(/<\/?tbody>/g, "")).toBe(`<table><tr><td colspan="2">a</td></tr></table><ol start="3"><li>x</li></ol><blockquote cite="https://a.example/src">q</blockquote>`);
  });
});

describe("normalizeArticleUrl", () => {
  test("the same page with tracking, a #fragment or a trailing slash is one page", () => {
    const n = normalizeArticleUrl("https://Example.com/a/b/?utm_source=tw&utm_medium=x&fbclid=1#section");
    expect(n).toBe("https://example.com/a/b");
    expect(normalizeArticleUrl("https://example.com/a/b")).toBe(n);
  });

  test("real parameters stay, in a fixed order", () => {
    expect(normalizeArticleUrl("https://e.com/p?b=2&a=1")).toBe("https://e.com/p?a=1&b=2");
    expect(normalizeArticleUrl("https://e.com/?id=7")).toBe("https://e.com/?id=7");
    expect(normalizeArticleUrl("https://e.com/")).toBe("https://e.com/");
  });

  test("refuses other schemes", () => {
    expect(() => normalizeArticleUrl("javascript:alert(1)")).toThrow(ArticleError);
    expect(() => normalizeArticleUrl("ftp://e.com/x")).toThrow(ArticleError);
  });
});

test("reading time counts words, and Chinese/Japanese/Korean characters", () => {
  expect(readingMinutes("word ".repeat(460))).toBe(2);
  expect(readingMinutes("")).toBe(1);
  expect(readingMinutes("地".repeat(1500))).toBe(3);
  expect(readingMinutes("Bản đồ không phải là lãnh thổ ".repeat(80))).toBe(2);
});

test("cleanTags: no #, spaces become dashes, no duplicates", () => {
  expect(cleanTags(["#maps", "read later", "maps", "", 3, "a,b"])).toEqual(["maps", "read-later", "ab"]);
  expect(cleanTags("x")).toEqual([]);
});

// A fake web: path → response.
function fakeFetch(routes: Record<string, { status?: number; type?: string; body?: Uint8Array | string; length?: number }>, calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const r = routes[url];
    if (!r) throw new TypeError("network error");
    const body = typeof r.body === "string" ? new TextEncoder().encode(r.body) : (r.body ?? new Uint8Array());
    const headers = new Headers();
    if (r.type) headers.set("content-type", r.type);
    if (r.length !== undefined) headers.set("content-length", String(r.length));
    const res = new Response(body as BodyInit, { status: r.status ?? 200, headers });
    Object.defineProperty(res, "url", { value: url });
    return res;
  }) as typeof fetch;
}

describe("inlineImages", () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const base = { url: "https://a.example/p", title: "T", content: "", minutes: 1 };

  test("small images become part of the article; others keep their address", async () => {
    const calls: string[] = [];
    const f = fakeFetch(
      {
        "https://a.example/ok.png": { type: "image/png", body: png },
        "https://a.example/big.png": { type: "image/png", body: new Uint8Array(3000) },
        "https://a.example/declared-big.png": { type: "image/png", body: png, length: 10_000_000 },
        "https://a.example/missing.png": { status: 404, type: "text/html" },
        "https://a.example/page.html": { type: "text/html", body: "<html>" },
      },
      calls,
    );
    const content = ["ok.png", "big.png", "declared-big.png", "missing.png", "page.html", "down.png", "ok.png"].map((n) => `<img src="https://a.example/${n}">`).join("");
    const out = await inlineImages({ ...base, content }, parse, f, { maxImageBytes: 1000, maxTotalBytes: 5000, concurrency: 2 });
    const srcs = [...out.content.matchAll(/src="([^"]+)"/g)].map((m) => m[1]);
    expect(srcs[0]).toBe("data:image/png;base64,iVBORw0KGgoBAgM=");
    expect(srcs.slice(1, 6)).toEqual(["big.png", "declared-big.png", "missing.png", "page.html", "down.png"].map((n) => `https://a.example/${n}`));
    expect(srcs[6]).toBe(srcs[0]);
    expect(calls.filter((c) => c.endsWith("ok.png"))).toHaveLength(1);
  });

  test("stops copying images at the total limit", async () => {
    const f = fakeFetch(Object.fromEntries([1, 2, 3].map((i) => [`https://a.example/${i}.png`, { type: "image/png", body: new Uint8Array(400) }])));
    const content = [1, 2, 3].map((i) => `<img src="https://a.example/${i}.png">`).join("");
    const out = await inlineImages({ ...base, content }, parse, f, { maxImageBytes: 1000, maxTotalBytes: 900, concurrency: 1 });
    expect((out.content.match(/data:image/g) ?? []).length).toBe(2);
  });
});

describe("fetchPage", () => {
  test("reads the page in its own character set", async () => {
    const latin1 = new Uint8Array([...new TextEncoder().encode("<p>caf"), 0xe9, ...new TextEncoder().encode("</p>")]);
    const f = fakeFetch({ "https://a.example/": { type: "text/html; charset=windows-1252", body: latin1 } });
    expect((await fetchPage("https://a.example/", f)).html).toBe("<p>café</p>");
  });

  test("explains what went wrong", async () => {
    const f = fakeFetch({ "https://a.example/pdf": { type: "application/pdf" }, "https://a.example/gone": { status: 404 }, "https://a.example/huge": { type: "text/html", body: "x".repeat(2000) } });
    await expect(fetchPage("https://a.example/pdf", f)).rejects.toThrow(/isn't a web page/);
    await expect(fetchPage("https://a.example/gone", f)).rejects.toThrow(/answered 404/);
    await expect(fetchPage("https://a.example/huge", f, 1000)).rejects.toThrow(/too large/);
    await expect(fetchPage("https://a.example/down", f)).rejects.toThrow(/Couldn't load a.example/);
  });
});

test("the saved page escapes the title and records where it came from", () => {
  const html = articleDocumentHtml({ url: "https://a.example/?q=<x>", title: "<script>x</script> & co", content: "<p>Hi</p>", minutes: 2, byline: "Ann", siteName: "A" }, "2026-12-18T10:00:00.000Z");
  expect(html).toContain("<title>&lt;script&gt;x&lt;/script&gt; &amp; co</title>");
  expect(html).not.toContain("<script>");
  expect(html).toContain('<meta name="appreader:url" content="https://a.example/?q=&lt;x&gt;">');
  expect(html).toContain("<p>Hi</p>");
});

describe("saving in the vault", () => {
  const article = extractArticle({ url: "https://maps.example/posts/why-maps", html: BLOG }, parse);

  test("writes the page and a book note that the library lists", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    const { doc, duplicate } = await vault.saveArticle(article, { tags: ["#maps", "to read"], saved: "2026-12-18T10:00:00.000Z" });
    expect(duplicate).toBe(false);
    expect(doc.source).toBe("documents/Why every map is a model.html");
    expect(doc.notePath).toBe("books/Why every map is a model.md");
    expect(doc).toMatchObject({ format: "html", status: "unread", tags: ["maps", "to-read"], url: "https://maps.example/posts/why-maps", site: "The Cartographer", saved: "2026-12-18T10:00:00.000Z", added: "2026-12-18" });
    const note = parseMarkdown<Record<string, unknown>>(await fs.readText(doc.notePath));
    expect(note.data.type).toBe("document");
    expect(note.body).toContain("[Original](https://maps.example/posts/why-maps) · The Cartographer");
    expect(await fs.readText(doc.source)).toContain("Paragraph 1: the map is not the territory");
    const docs = await vault.listDocuments();
    expect(docs.map((d) => d.title)).toEqual(["Why every map is a model"]);
  });

  test("the same page again (tracking, #fragment) isn't saved twice", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    const first = await vault.saveArticle(article);
    const again = await vault.saveArticle({ ...article, url: "https://maps.example/posts/why-maps/?utm_campaign=z#c" });
    expect(again.duplicate).toBe(true);
    expect(again.doc.id).toBe(first.doc.id);
    expect((await fs.list("documents")).length).toBe(1);
    expect((await vault.findArticle("https://maps.example/posts/why-maps#x"))?.id).toBe(first.doc.id);
    expect(await vault.findArticle("https://maps.example/other")).toBeNull();
  });

  test("another page with the same title gets its own files", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    await vault.saveArticle(article);
    const other = await vault.saveArticle({ ...article, url: "https://maps.example/posts/why-maps-2" });
    expect(other.doc.source).toBe("documents/Why every map is a model (2).html");
    expect(other.doc.notePath).toBe("books/Why every map is a model (2).md");
  });

  test("archiving is kept in the note", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    const { doc } = await vault.saveArticle(article);
    await vault.updateDocument(doc, { status: "archived" });
    const [again] = await vault.listDocuments();
    expect(again?.status).toBe("archived");
  });

  test("a failed write of the page leaves no note behind", async () => {
    const fs = new MemoryFS();
    const failing = Object.assign(Object.create(Object.getPrototypeOf(fs)), fs, {
      writeText: async (path: string, data: string) => {
        if (path.endsWith(".html")) throw new Error("disk full");
        return fs.writeText(path, data);
      },
    });
    await expect(saveArticle(failing, article)).rejects.toThrow("disk full");
    expect(await fs.list("books")).toEqual([]);
  });

  test("an HTML file copied into documents/ by hand is adopted like a book", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    await fs.writeText("documents/Saved page.html", "<html><body><p>Hi</p></body></html>");
    const { adopted } = await vault.scanLibrary();
    expect(adopted.map((d) => [d.title, d.format])).toEqual([["Saved page", "html"]]);
  });
});
