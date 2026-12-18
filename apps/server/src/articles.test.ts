// Saving web pages on the server (v3 read later), over real HTTP, with a
// small local "web" serving the pages and images.
import * as fsp from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeSyncPath } from "@appreader/core/sync";
import { parseMarkdown } from "@appreader/core";
import { createSyncServer } from "./server";
import { Store } from "./store";

// ── A small web ─────────────────────────────────────────────────────────
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201e2a3b1d70000000049454e44ae426082", "hex");
const para = (n: number) => Array.from({ length: n }, (_, i) => `<p>Paragraph ${i + 1}: a map leaves things out so that you can see what matters for the trip you are planning.</p>`).join("");
const page = (title: string, extra = "") => `<!DOCTYPE html><html lang="en"><head><title>${title}</title><meta property="og:site_name" content="Test Web"></head>
<body><nav><a href="/">Home</a></nav><article><h1>${title}</h1>${para(8)}<img src="/img/dot.png" alt="Dot">${extra}<script>evil()</script></article></body></html>`;

let web: Server;
let webBase: string;
const hits: string[] = [];

beforeAll(async () => {
  web = createServer((req, res) => {
    hits.push(req.url ?? "");
    const u = req.url ?? "/";
    if (u === "/img/dot.png") return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    if (u.startsWith("/post")) return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(u === "/post-b" ? "Second post" : "A post about maps"));
    if (u === "/same-title") return res.writeHead(200, { "content-type": "text/html" }).end(page("A post about maps", "<p>Another page, same title.</p>"));
    if (u === "/moved") return res.writeHead(301, { location: "/post?from=moved" }).end();
    if (u === "/doc.pdf") return res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF-1.4");
    if (u === "/login") return res.writeHead(200, { "content-type": "text/html" }).end("<html><head><title>Sign in</title></head><body><form><input></form></body></html>");
    res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>");
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  webBase = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => web.close(r)));

// ── The sync server ─────────────────────────────────────────────────────
let dataDir: string;
let store: Store;
let server: ReturnType<typeof createSyncServer>;
let base: string;
let token: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "appreader-articles-"));
  store = await Store.open({ dataDir });
  server = createSyncServer(store, { scanIntervalMs: 3_600_000, articles: { maxPageBytes: 200_000 } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const admin = store.ensureAdminKey()!;
  const res = await fetch(`${base}/api/devices`, { method: "POST", headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Browser extension" }) });
  token = ((await res.json()) as { token: string }).token;
  hits.length = 0;
});

afterEach(async () => {
  server.stopBackground();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const auth = (t = token) => ({ Authorization: `Bearer ${t}` });

async function save(body: Record<string, unknown>, t = token) {
  const res = await fetch(`${base}/api/articles`, { method: "POST", headers: { ...auth(t), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}

async function lookup(url: string) {
  const res = await fetch(`${base}/api/articles?url=${encodeURIComponent(url)}`, { headers: auth() });
  return { status: res.status, body: (await res.json()) as any };
}

const readVault = (path: string) => fsp.readFile(join(dataDir, "vault", ...path.split("/")), "utf8");

describe("saving pages (v3 read later)", () => {
  it("saves the page the browser sends: cleaned, images inside, and devices get it through sync", async () => {
    const { status, body } = await save({ url: `${webBase}/post?utm_source=newsletter#comments`, html: page("A post about maps"), title: "Tab title", tags: ["maps", "#to read"] });
    expect(status).toBe(201);
    expect(body).toMatchObject({ title: "A post about maps", source: "documents/A post about maps.html", notePath: "books/A post about maps.md", duplicate: false });

    const html = await readVault(body.source);
    expect(html).toContain("Paragraph 8: a map leaves things out");
    expect(html).not.toMatch(/<script|evil\(\)|<nav/);
    expect(html).toContain(`src="data:image/png;base64,${PNG.toString("base64")}"`);
    expect(hits).toEqual(["/img/dot.png"]); // the page itself came from the browser

    const note = parseMarkdown<Record<string, any>>(await readVault(body.notePath)).data;
    expect(note).toMatchObject({ type: "document", format: "html", url: `${webBase}/post`, site: "Test Web", status: "unread", tags: ["maps", "to-read"], source: body.source });

    // Like any change: in the feed, and downloadable by every device.
    const changes = (await (await fetch(`${base}/api/changes?since=0`, { headers: auth() })).json()) as any;
    expect(changes.changes.map((c: any) => c.path).sort()).toEqual([body.notePath, body.source].sort());
    const file = await fetch(`${base}/api/files/${encodeSyncPath(body.source)}`, { headers: auth() });
    expect(await file.text()).toBe(html);
  });

  it("downloads the page itself when only a link is sent (following redirects)", async () => {
    const { status, body } = await save({ url: `${webBase}/moved` });
    expect(status).toBe(201);
    expect(body.title).toBe("A post about maps");
    expect(hits).toEqual(["/moved", "/post?from=moved", "/img/dot.png"]);
    const note = parseMarkdown<Record<string, any>>(await readVault(body.notePath)).data;
    expect(note.url).toBe(`${webBase}/post?from=moved`);
  });

  it("a page saved before isn't saved again, and the lookup finds it under any form of its address", async () => {
    const first = await save({ url: `${webBase}/post-b`, html: page("Second post") });
    expect((await lookup(`${webBase}/post-b?utm_medium=x#top`)).body).toMatchObject({ saved: true, id: first.body.id, title: "Second post" });
    hits.length = 0;
    const again = await save({ url: `${webBase}/post-b/?fbclid=1` });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, id: first.body.id });
    expect(hits).toEqual([]); // nothing downloaded
    expect((await lookup(`${webBase}/never-saved`)).body).toEqual({ saved: false });
  });

  it("two saves of the same page at the same moment make one copy", async () => {
    const [a, b] = await Promise.all([save({ url: `${webBase}/post`, html: page("A post about maps") }), save({ url: `${webBase}/post`, html: page("A post about maps") })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(await fsp.readdir(join(dataDir, "vault", "documents"))).toEqual(["A post about maps.html"]);
  });

  it("two different pages with the same title, at the same moment, both keep their own files", async () => {
    const [a, b] = await Promise.all([save({ url: `${webBase}/post` }), save({ url: `${webBase}/same-title` })]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect([a.body.source, b.body.source].sort()).toEqual(["documents/A post about maps (2).html", "documents/A post about maps.html"]);
    expect((await fsp.readdir(join(dataDir, "vault", "books"))).sort()).toEqual(["A post about maps (2).md", "A post about maps.md"]);
  });

  it("a book note with the same name on another device later becomes a conflict-free (2)", async () => {
    // A device uploaded a note with the name the article would take.
    const text = "---\ntype: document\n---\n";
    const { createHash } = await import("node:crypto");
    await fetch(`${base}/api/files/${encodeSyncPath("books/a post about maps.md")}`, { method: "PUT", headers: { ...auth(), "X-Base-Rev": "0", "X-Content-Hash": createHash("sha256").update(text).digest("hex") }, body: text });
    const { status, body } = await save({ url: `${webBase}/post` });
    expect(status).toBe(201);
    expect(body.notePath).toBe("books/A post about maps (2).md"); // not a name differing only in case
  });

  it("explains pages it can't save", async () => {
    expect(await save({ url: `${webBase}/doc.pdf` })).toMatchObject({ status: 422, body: { error: "not_html" } });
    expect(await save({ url: `${webBase}/gone` })).toMatchObject({ status: 502, body: { error: "fetch_failed", message: expect.stringMatching(/answered 404/) } });
    expect(await save({ url: `${webBase}/login` })).toMatchObject({ status: 422, body: { error: "no_article" } });
    expect(await save({ url: "javascript:alert(1)" })).toMatchObject({ status: 400, body: { error: "bad_url" } });
    expect(await save({ html: "<p>x</p>" })).toMatchObject({ status: 400, body: { error: "bad_url" } });
    expect(await save({ url: `http://127.0.0.1:1/nothing-listens` })).toMatchObject({ status: 502, body: { error: "fetch_failed" } });
    expect(await save({ url: `${webBase}/post`, html: "x".repeat(250_000) })).toMatchObject({ status: 413 });
    expect(await fsp.readdir(join(dataDir, "vault")).catch(() => [])).toEqual([]);
  });

  it("needs a device key", async () => {
    expect((await save({ url: `${webBase}/post` }, "nope")).status).toBe(401);
    expect((await fetch(`${base}/api/articles?url=x`)).status).toBe(401);
  });

  it("the browser extension may call it from any page (CORS)", async () => {
    const pre = await fetch(`${base}/api/articles`, { method: "OPTIONS", headers: { Origin: "chrome-extension://abc", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-methods")).toMatch(/POST/);
  });
});
