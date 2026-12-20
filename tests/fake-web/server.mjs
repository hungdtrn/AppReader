// A stand-in website for end-to-end tests of saving pages (read later): an
// article with the clutter real sites have (menus, ads, scripts, lazy-loaded
// pictures), a second article, a sign-in page with no article, and a PDF.
// Records every request, so tests can tell who downloaded what.

import { createServer } from "node:http";

// A 4x4 red PNG.
export const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000004000000040802000000269309290000001049444154789c6338a3a404470cc47100c4e311016090419f0000000049454e44ae426082",
  "hex",
);

const para = (i, word) => `<p>Paragraph ${i}: every ${word} leaves things out, so that you can see what matters for the journey you are planning today.</p>`;

export const ARTICLES = {
  "/articles/maps": {
    title: "How maps lie",
    site: "The Cartographer",
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>How maps lie — The Cartographer</title>
<meta property="og:title" content="How maps lie"><meta property="og:site_name" content="The Cartographer"><meta name="author" content="Ada Mapmaker">
<meta name="description" content="Every map is a model: it leaves things out on purpose.">
<style>body{font-family:sans-serif}</style><script>window.tracker = true</script></head>
<body><nav><a href="/">Home</a> · <a href="/about">About</a></nav>
<aside><h3>Newsletter</h3><form><input name="email"><button>Subscribe</button></form></aside>
<div class="ad"><iframe src="/ads/banner"></iframe></div>
<main><article>
<h1>How maps lie</h1><p class="byline">By Ada Mapmaker</p>
${[1, 2, 3, 4].map((i) => para(i, "map")).join("")}
<h2>The coastline problem</h2>
<figure><img src="/img/placeholder.gif" data-src="/img/coast.png" alt="A rocky coastline" onerror="steal()"><figcaption>A coastline, measured twice.</figcaption></figure>
<p>A cartographer measuring a coastline gets a longer answer with a shorter ruler.<sup><a href="#fn1">1</a></sup></p>
${[5, 6, 7].map((i) => para(i, "model")).join("")}
<h2>What to do about it</h2>
${[8, 9, 10].map((i) => para(i, "summary")).join("")}
<p id="fn1">1. Lewis Fry Richardson noticed this first.</p>
</article></main>
<footer><a href="/privacy">Privacy</a></footer><script src="/tracker.js"></script></body></html>`,
  },
  "/articles/second": {
    title: "A second article",
    site: "The Cartographer",
    html: `<!DOCTYPE html><html lang="en"><head><title>A second article</title><meta property="og:site_name" content="The Cartographer"></head>
<body><article><h1>A second article</h1>${[1, 2, 3, 4, 5, 6].map((i) => para(i, "atlas")).join("")}</article></body></html>`,
  },
  "/articles/shared": {
    title: "Shared from a phone",
    site: "The Cartographer",
    html: `<!DOCTYPE html><html lang="en"><head><title>Shared from a phone</title><meta property="og:site_name" content="The Cartographer"></head>
<body><article><h1>Shared from a phone</h1>${[1, 2, 3, 4, 5, 6].map((i) => para(i, "compass")).join("")}</article></body></html>`,
  },
  "/articles/vietnamese": {
    title: "Bản đồ và lãnh thổ",
    site: "Báo Bản Đồ",
    html: `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Bản đồ và lãnh thổ</title><meta property="og:site_name" content="Báo Bản Đồ"></head>
<body><article><h1>Bản đồ và lãnh thổ</h1>${[1, 2, 3, 4, 5, 6].map((i) => `<p>Đoạn ${i}: bản đồ không phải là lãnh thổ, và mỗi mô hình đều bỏ qua một vài điều để ta thấy điều quan trọng.</p>`).join("")}</article></body></html>`,
  },
};

export const MEMBERS_LETTER = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>The members' letter</title></head>
<body><nav>Members area</nav><main><article><h1>The members' letter</h1>
${[1, 2, 3, 4, 5].map((i) => para(i, "letter")).join("")}
</article></main></body></html>`;

export async function startFakeWeb({ host = "127.0.0.1", port = 0 } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    requests.push(req.url ?? "/");
    const a = ARTICLES[path];
    if (a) return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(a.html);
    if (path === "/img/coast.png") return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    if (path === "/img/placeholder.gif") return res.writeHead(200, { "content-type": "image/gif" }).end(Buffer.from("R0lGODlhAQABAAAAACw=", "base64"));
    // A page only members see: with the cookie it's a letter, without it the
    // sign-in page. Only the browser has the cookie (the extension sends the
    // page as shown; a server downloading it gets the sign-in page).
    if (path === "/members/letter") {
      if (/(^|;\s*)member=1/.test(req.headers.cookie ?? "")) return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(MEMBERS_LETTER);
      return res.writeHead(200, { "content-type": "text/html" }).end("<html><head><title>Sign in</title></head><body><form><input name=u><input type=password><button>Sign in</button></form></body></html>");
    }
    if (path === "/login") return res.writeHead(200, { "content-type": "text/html" }).end("<html><head><title>Sign in</title></head><body><form><input name=u><input type=password><button>Sign in</button></form></body></html>");
    if (path === "/report.pdf") return res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF-1.4\n");
    if (path === "/old-address") return res.writeHead(301, { location: "/articles/second" }).end();
    res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>");
  });
  await new Promise((r) => server.listen(port, host, r));
  const url = `http://${host}:${server.address().port}`;
  return { url, requests, close: () => new Promise((r) => server.close(r)) };
}
