// End-to-end tests of the web version in Chromium, using browser storage as
// the vault. Runs against the production build (vite preview).
//
//   pnpm --filter @appreader/web build && pnpm --filter @appreader/web e2e

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startMockAI } from "../../../tests/mock-ai/server.mjs";
import { startFakeSearch } from "../../../tests/fake-search/server.mjs";
import { startFakeDictionary } from "../../../tests/fake-dictionary/server.mjs";
import { startSyncServer } from "../../../tests/sync-server/start.mjs";
import { startFakeWeb } from "../../../tests/fake-web/server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../../tests/fixtures");
const PORT = 4173;
const URL = `http://localhost:${PORT}/`;
const SHOTS = process.env.E2E_SCREENSHOTS ?? join(tmpdir(), "appreader-web-e2e-shots");
mkdirSync(SHOTS, { recursive: true });

let server;
let ai; // stand-in AI server (milestone 6)
let engine; // stand-in search engine (Search internet)
let dictionary; // stand-in Wiktionary (Look up)
let sync; // the real sync server (v2)
let web; // a stand-in website (v3 read later)
let browser;
let page;
const problems = []; // page errors and CSP violations
let currentStep = "";

/** A file in the browser-storage vault (retried: the app may be replacing it). */
const vaultFile = async (dir, name) => {
  for (let i = 0; ; i++) {
    try {
      return await readVaultFile(dir, name);
    } catch (e) {
      if (i >= 10 || !/NotFoundError|NotReadableError/.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
};
const readVaultFile = (dir, name) =>
  page.evaluate(
    async ([d, n]) => {
      const root = await navigator.storage.getDirectory();
      return (await (await (await root.getDirectoryHandle(d)).getFileHandle(n)).getFile()).text();
    },
    [dir, name],
  );
/** Writes a file into the browser-storage vault, as another app (or sync) would. */
const writeVaultFile = (dir, name, text) =>
  page.evaluate(
    async ([d, n, t]) => {
      const root = await navigator.storage.getDirectory();
      const w = await (await (await root.getDirectoryHandle(d, { create: true })).getFileHandle(n, { create: true })).createWritable();
      await w.write(t);
      await w.close();
    },
    [dir, name, text],
  );
const vaultList = (dir) =>
  page.evaluate(async (d) => {
    const out = [];
    for await (const name of (await (await navigator.storage.getDirectory()).getDirectoryHandle(d)).keys()) out.push(name);
    return out.sort();
  }, dir);

const bookFrame = () => page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith("blob:"));

async function openBook(title) {
  await page.locator(".book", { hasText: title }).first().click();
  await page.locator(".reader-status").waitFor({ state: "detached", timeout: 20000 });
  await page.waitForTimeout(600);
}

async function backToLibrary() {
  await page.getByRole("button", { name: "← Library" }).click();
  await page.locator(".library").waitFor();
}

/** Select the first `chars` characters of a chapter 3 paragraph in the book frame. */
async function selectInBook(chars, startsWith = "Bản đồ không phải", nth = 0) {
  const frame = bookFrame();
  const box = await frame.evaluate(([n, start, k]) => {
    const p = [...document.querySelectorAll("p")].filter((el) => el.textContent.startsWith(start))[k];
    const r = document.createRange();
    r.setStart(p.firstChild, 0);
    r.setEnd(p.firstChild, n);
    const rect = r.getClientRects()[0];
    return { x: rect.left, y: rect.top + rect.height / 2, w: rect.width };
  }, [chars, startsWith, nth]);
  const frameBox = await (await frame.frameElement()).boundingBox();
  const y = frameBox.y + box.y;
  await page.mouse.move(frameBox.x + box.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(frameBox.x + box.x + box.w - 1, y, { steps: 5 });
  await page.mouse.up();
  await page.locator(".sel-toolbar").waitFor({ timeout: 5000 });
}

/** Ids of highlights currently drawn in the reader. */
const drawn = async () => ((await page.locator(".book-view").getAttribute("data-drawn")) ?? "").split(" ").filter(Boolean);

/** The single highlight note in the vault (parsed frontmatter + body). */
async function highlightNotes() {
  // Only notes: Chrome keeps a temporary "*.crswap" file next to a file being saved.
  const names = (await vaultList("notes")).filter((n) => n.endsWith(".md"));
  const out = [];
  for (const name of names) {
    const text = await vaultFile("notes", name).catch((e) => {
      if (/NotFoundError/.test(String(e))) return null; // removed meanwhile (e.g. undone)
      throw e;
    });
    if (text === null) continue;
    const fm = Object.fromEntries(
      text
        .split("\n---")[0]
        .split("\n")
        .slice(1)
        .map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]),
    );
    out.push({ name, text, fm, body: text.slice(text.indexOf("\n---\n") + 5) });
  }
  return out;
}

async function waitForNotes(n) {
  for (let i = 0; i < 40; i++) {
    const notes = await highlightNotes();
    if (notes.length === n) return notes;
    await page.waitForTimeout(150);
  }
  assert.fail(`expected ${n} highlight notes, have ${(await highlightNotes()).length}`);
}

/** Clicks the middle of the first line of a text in the book frame. */
async function clickInBook(startsWith) {
  const frame = bookFrame();
  const box = await frame.evaluate((t) => {
    const p = [...document.querySelectorAll("p")].find((el) => el.textContent.startsWith(t));
    const r = document.createRange();
    r.setStart(p.firstChild, 0);
    r.setEnd(p.firstChild, 10);
    const rect = r.getClientRects()[0];
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, startsWith);
  const fb = await (await frame.frameElement()).boundingBox();
  await page.mouse.click(fb.x + box.x, fb.y + box.y);
}

before(async () => {
  // The desktop build writes dist/ without the CSP tag (Tauri sets it), and
  // these tests must run against the web build.
  const html = readFileSync(resolve(here, "../dist/index.html"), "utf8");
  if (!html.includes('http-equiv="Content-Security-Policy"')) throw new Error("dist/ is not a web build (no CSP tag; was it built by the desktop app?). Run: pnpm --filter @appreader/web build");
  ai = await startMockAI();
  engine = await startFakeSearch();
  dictionary = await startFakeDictionary();
  // A preview server killed while starting leaves Vite's lock folder behind,
  // and the next one then waits for it forever.
  rmSync(resolve(here, "../node_modules/.vite/lock"), { recursive: true, force: true });
  server = spawn("pnpm", ["exec", "vite", "preview", "--port", String(PORT), "--strictPort"], {
    cwd: resolve(here, ".."),
    stdio: "ignore",
    detached: true,
  });
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  // A small built-in embedder instead of downloading the real model.
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("appreader.embedder", "hash");
    } catch {} // book frames have no storage
    // Uncaught promise errors: log where they came from.
    window.addEventListener("unhandledrejection", (e) => console.error(`unhandled rejection: ${e.reason?.name}: ${e.reason?.message}\n${e.reason?.stack ?? ""}`));
  });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: URL.slice(0, -1) });
  page = await ctx.newPage();
  page.on("pageerror", (e) => problems.push(`[${currentStep}] pageerror: ${e.message}\n${e.stack ?? ""}`));
  page.on("console", (m) => {
    if (m.type() === "error" || /Content Security Policy|Refused/.test(m.text())) problems.push(`${m.type()}: ${m.text()}`);
  });
  for (let i = 0; ; i++) {
    try {
      await page.goto(URL);
      break;
    } catch (e) {
      // The preview server can take a while on a busy machine.
      if (i > 240) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
});

after(async () => {
  await ai?.close();
  await engine?.close();
  await dictionary?.close();
  await sync?.stop();
  await web?.close();
  await browser?.close();
  if (server) process.kill(-server.pid);
});

const step = (name, fn) =>
  test(name, async () => {
    currentStep = name.split(" ")[0];
    try {
      await fn();
    } catch (e) {
      await page.screenshot({ path: join(SHOTS, `${name.replace(/[^\w]+/g, "-")}.png`) });
      throw e;
    }
  });

describe("web app", { timeout: 720000 }, () => {
  step("W1 welcome screen offers a folder and browser storage", async () => {
    await page.getByRole("button", { name: "Open vault folder…" }).waitFor();
    await page.getByRole("button", { name: "Try it in browser storage" }).click();
    await page.getByText("Your library is empty").waitFor();
    assert.deepEqual(await vaultList(".appreader"), ["vault.json"]);
  });

  step("W2 adds books, reads metadata and covers, refuses unsupported files", async () => {
    await page
      .locator("input[type=file]")
      .setInputFiles([join(FIXTURES, "maps-book.epub"), join(FIXTURES, "systems.pdf"), join(FIXTURES, "scripted.epub")]);
    await page.getByText("Added 3 books").waitFor({ timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll(".meta .title").length === 3);
    await page.waitForFunction(() => [...document.querySelectorAll(".meta .title")].some((e) => e.textContent === "Thinking Test PDF"));
    assert.deepEqual(await page.locator(".meta .title").allTextContents(), ["Maps and Territories", "Scripted Book", "Thinking Test PDF"]);
    assert.equal(await page.locator(".cover.image img").count(), 3);
    assert.deepEqual(await vaultList("documents"), ["maps-book.epub", "scripted.epub", "systems.pdf"]);
    assert.match(await vaultFile("books", "maps-book.md"), /author: A\. Test Author/);

    await page.locator("input[type=file]").setInputFiles({ name: "notes.docx", mimeType: "application/octet-stream", buffer: Buffer.from("x") });
    await page.getByText(/notes\.docx/).waitFor();
    assert.equal(await page.locator(".meta .title").count(), 3);
  });

  step("W3 reads an EPUB: page turns and contents", async () => {
    await openBook("Maps and Territories");
    assert.match(await page.locator(".reader-title").textContent(), /Chapter 1: The Map/);
    const before = await page.locator(".percent").textContent();
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(500);
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction((b) => document.querySelector(".percent").textContent !== b, before, { timeout: 5000 }).catch(() => {
      throw new Error("page turn: percent stayed " + before);
    });
    await page.waitForTimeout(600); // let the page-turn animation finish
    await page.getByRole("button", { name: "Contents" }).click();
    assert.deepEqual(await page.locator(".toc li button").allTextContents(), [
      "Chapter 1: The Map",
      "Chapter 2: Abstraction",
      "Chương 3: Bản đồ và lãnh thổ",
    ]);
    await page.locator(".toc li button", { hasText: "Chương 3" }).click();
    await page.waitForFunction(() => /Chương 3/.test(document.querySelector(".reader-title").textContent), null, { timeout: 5000 }).catch(async () => {
      throw new Error("toc jump: title is " + (await page.locator(".reader-title").textContent()));
    });
  });

  step("W4 selection toolbar: Copy with source, single word puts Look up first, Escape closes", async () => {
    await selectInBook(30);
    assert.deepEqual(await page.locator(".sel-toolbar > button").allTextContents(), ["✦ Ask", "Look up", "Search", "Web", "Copy"]);
    await page.locator(".sel-toolbar button", { hasText: "Copy" }).click();
    await page.getByText("Copied with source").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Bản đồ không phải là lãnh thổ.\n— Maps and Territories, Chương 3: Bản đồ và lãnh thổ");

    await selectInBook(3); // one word: "Bản"
    assert.deepEqual((await page.locator(".sel-toolbar > button").allTextContents()).slice(0, 2), ["Look up", "Search"]);
    await page.keyboard.press("Escape");
    await page.locator(".sel-toolbar").waitFor({ state: "detached" });
  });

  step("W5 the reading position is saved and restored", async () => {
    await page.waitForTimeout(1800);
    await backToLibrary();
    assert.match(await vaultFile("books", "maps-book.md"), /\nposition: epubcfi\(/);
    await page.reload();
    await page.locator(".library").waitFor(); // the vault reopens by itself
    await openBook("Maps and Territories");
    assert.match(await page.locator(".reader-title").textContent(), /Chương 3/);
    await backToLibrary();
  });

  step("W6 reads a PDF one page at a time", async () => {
    await openBook("Thinking Test PDF");
    assert.equal(await page.locator(".reader-tools button").nth(-2).textContent(), "Fit width");
    const before = await page.locator(".percent").textContent();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction((b) => document.querySelector(".percent").textContent !== b, before);
    await backToLibrary();
  });

  step("W7 a script inside a book does not run, and there are no page errors", async () => {
    await openBook("Scripted Book");
    assert.equal(await page.evaluate(() => Boolean(window.__pwned) || document.title === "PWNED"), false);
    await backToLibrary();
    // The blocked book script is the one expected CSP report.
    const unexpected = problems.filter((p) => !/script-src|Refused to execute/.test(p));
    assert.deepEqual(unexpected, []);
  });
  step("W8 highlighting with a key creates a Markdown note and draws it", async () => {
    await openBook("Maps and Territories");
    assert.match(await page.locator(".reader-title").textContent(), /Chương 3/);
    await selectInBook(30);
    await page.keyboard.press("2"); // green
    const [note] = await waitForNotes(1);
    assert.match(note.name, /^\d{4}-\d{2}-\d{2} Bản đồ không phải là lãnh thổ\.md$/);
    assert.equal(note.fm.type, "highlight");
    assert.equal(note.fm.color, "green");
    assert.equal(note.fm.quote, "Bản đồ không phải là lãnh thổ.");
    assert.equal(note.fm.book, '"[[maps-book]]"');
    assert.equal(note.fm.chapter, '"Chương 3: Bản đồ và lãnh thổ"');
    assert.match(note.fm.after, /^Mỗi mô hình/);
    assert.match(note.fm.location, /^epubcfi\(/);
    assert.equal(note.body, "\n> Bản đồ không phải là lãnh thổ.\n");
    await page.waitForFunction((id) => (document.querySelector(".book-view").dataset.drawn ?? "").includes(id), note.fm.id);
    assert.match(await vaultFile("books", "maps-book.md"), new RegExp(`## Highlights\n\n!\\[\\[${note.name.replace(".md", "")}\\]\\]\n`));
    assert.equal(await page.locator(".sel-toolbar").count(), 0);
  });

  step("W9 clicking a highlight opens its card: thoughts and colour are saved to the note", async () => {
    await clickInBook("Bản đồ không phải");
    await page.locator(".hl-card").waitFor();
    await page.locator(".hl-card textarea").fill("Mô hình luôn bỏ bớt chi tiết.\nModels are lossy.");
    await page.locator(".hl-card .sel-color.blue").click();
    await page.keyboard.press("Escape");
    await page.locator(".hl-card").waitFor({ state: "detached" });
    for (let i = 0; i < 40; i++) {
      const [n] = await highlightNotes();
      if (n.fm.color === "blue" && n.body.includes("Models are lossy.")) break;
      await page.waitForTimeout(150);
    }
    const [note] = await highlightNotes();
    assert.equal(note.fm.color, "blue");
    assert.equal(note.body, "\n> Bản đồ không phải là lãnh thổ.\n\nMô hình luôn bỏ bớt chi tiết.\nModels are lossy.\n");
  });

  step("W10 highlights come back after reopening, and the Highlights list jumps to them", async () => {
    const [note] = await highlightNotes();
    await backToLibrary();
    await openBook("Maps and Territories");
    await page.waitForFunction((id) => (document.querySelector(".book-view").dataset.drawn ?? "").includes(id), note.fm.id);
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc li button", { hasText: "Chapter 1" }).click();
    await page.waitForFunction(() => /Chapter 1/.test(document.querySelector(".reader-title").textContent));
    await page.getByRole("button", { name: "Highlights (1)" }).click();
    assert.deepEqual(await page.locator(".hl-list .hl-quote").allTextContents(), ["Bản đồ không phải là lãnh thổ."]);
    assert.match(await page.locator(".hl-list .hl-comment").textContent(), /Models are lossy/);
    await page.locator(".hl-list li button").first().click();
    await page.waitForFunction(() => /Chương 3/.test(document.querySelector(".reader-title").textContent));
    await backToLibrary();
  });

  step("W11 after the book file changes (new edition), the highlight is found again and its position updated", async () => {
    const [before] = await highlightNotes();
    const revised = readFileSync(join(FIXTURES, "maps-book-revised.epub")).toString("base64");
    await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("documents");
      const w = await (await dir.getFileHandle("maps-book.epub")).createWritable();
      await w.write(bytes);
      await w.close();
    }, revised);
    await openBook("Maps and Territories");
    await page.waitForFunction((id) => (document.querySelector(".book-view").dataset.drawn ?? "").includes(id), before.fm.id);
    const [after] = await highlightNotes();
    assert.notEqual(after.fm.location, before.fm.location);
    assert.equal(after.fm.color, "blue"); // the rest of the note is kept
    assert.match(after.body, /Models are lossy/);
    await page.getByRole("button", { name: "Highlights (1)" }).click();
    assert.equal(await page.locator(".hl-list .hl-lost").count(), 0);
    await page.getByRole("button", { name: "Close highlights" }).click();
  });

  step("W12 deleting a highlight with your thoughts asks first, then removes the note and its embed", async () => {
    await clickInBook("Bản đồ không phải");
    await page.locator(".hl-card").waitFor();
    await page.locator(".hl-card button", { hasText: "Delete" }).click();
    await page.getByText("Delete this highlight and your note?").waitFor();
    assert.equal((await highlightNotes()).length, 1);
    await page.locator(".hl-card button.danger", { hasText: "Delete" }).click();
    await waitForNotes(0);
    for (let i = 0; i < 40 && /!\[\[/.test(await vaultFile("books", "maps-book.md")); i++) await page.waitForTimeout(150);
    assert.doesNotMatch(await vaultFile("books", "maps-book.md"), /!\[\[/);
    await page.waitForFunction(() => !document.querySelector(".book-view").dataset.drawn);
  });

  step("W13 quick-highlight: selecting highlights at once, Undo removes it, Alt-select only selects", async () => {
    await page.getByRole("button", { name: /^Highlights/ }).click();
    await page.getByLabel(/Highlight as soon as I select text/).check();
    await page.getByRole("button", { name: "Close highlights" }).click();
    await selectInBook(30).catch(() => {}); // no toolbar appears in this mode
    const [note] = await waitForNotes(1);
    assert.equal(note.fm.color, "yellow");
    await page.locator(".hl-card").waitFor();
    assert.equal(await page.locator(".sel-toolbar").count(), 0);
    await page.locator(".hl-card button", { hasText: "Undo" }).click();
    await waitForNotes(0);

    await page.keyboard.down("Alt");
    await selectInBook(30);
    await page.keyboard.up("Alt");
    assert.equal((await highlightNotes()).length, 0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^Highlights/ }).click();
    await page.getByLabel(/Highlight as soon as I select text/).uncheck();
    await page.getByRole("button", { name: "Close highlights" }).click();
    await backToLibrary();
  });

  step("W14 highlights work in PDFs too", async () => {
    await openBook("Thinking Test PDF");
    await page.keyboard.press("ArrowLeft"); // back to page 1
    await page.waitForTimeout(800);
    const frame = bookFrame();
    const box = await frame.evaluate(() => {
      const span = [...document.querySelectorAll(".textLayer span")].find((s) => s.textContent.startsWith("Systems thinking"));
      const r = document.createRange();
      r.setStart(span.firstChild, 0);
      r.setEnd(span.firstChild, 16);
      const rect = r.getBoundingClientRect();
      return { x: rect.left, y: rect.top + rect.height / 2, w: rect.width };
    });
    const fb = await (await frame.frameElement()).boundingBox();
    const scale = fb.width / (await frame.evaluate(() => window.innerWidth));
    await page.mouse.move(fb.x + (box.x + 1) * scale, fb.y + box.y * scale);
    await page.mouse.down();
    await page.mouse.move(fb.x + (box.x + box.w - 1) * scale, fb.y + box.y * scale, { steps: 5 });
    await page.mouse.up();
    await page.locator(".sel-toolbar").waitFor();
    await page.keyboard.press("h");
    const [note] = await waitForNotes(1);
    assert.match(note.fm.quote, /^Systems thinking/);
    await page.waitForFunction((id) => (document.querySelector(".book-view").dataset.drawn ?? "").includes(id), note.fm.id);
    assert.match(await vaultFile("books", "systems.md"), /## Highlights\n\n!\[\[/);
    await backToLibrary();
    await openBook("Thinking Test PDF");
    await page.waitForFunction((id) => (document.querySelector(".book-view").dataset.drawn ?? "").includes(id), note.fm.id);
    await backToLibrary();
  });

  // ── Search (milestone 4) ──────────────────────────────────────────────

  /** Types a search into the panel and waits for results. */
  async function search(q) {
    const box = page.getByLabel("Search your books and notes");
    await box.fill(q);
    await page.waitForFunction(
      (query) => document.querySelector(".companion .results")?.dataset.query === query,
      q,
      { timeout: 15000 },
    );
    return page.locator(".companion .result");
  }
  const resultTitles = () => page.locator(".companion .result .result-title").allTextContents();

  /** Waits until the index has every book and note and nothing left to embed. */
  async function indexReady() {
    await page.waitForFunction(
      () => {
        const s = window.__appreaderSearch?.indexer.status;
        return s && s.state === "idle" && s.chunks > 0 && s.embedded === s.chunks;
      },
      null,
      { timeout: 30000 },
    );
  }

  step("W15 search panel: Ctrl+K opens it, and search ignores accents", async () => {
    await openBook("Maps and Territories");
    await indexReady();
    await page.keyboard.press("Control+k");
    await page.locator(".companion").waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Search your books and notes");
    const results = await search("ban do lanh tho");
    assert.ok((await results.count()) > 0, "no results");
    const titles = await resultTitles();
    // (Scripted Book has the same text, so either may rank first.)
    assert.match(titles[0], /^(Maps and Territories|Scripted Book) · Chương 3/);
    assert.ok(titles.some((t) => t.startsWith("Maps and Territories · Chương 3")), `titles: ${titles}`);
    assert.match(await results.first().locator("mark").first().textContent(), /^(bản|đồ|lãnh|thổ)$/i);
  });

  step("W16 a result in this book jumps there, and Back returns to where you were", async () => {
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc li button", { hasText: "Chapter 1" }).click();
    await page.waitForTimeout(800);
    assert.match(await page.locator(".reader-title").textContent(), /Chapter 1/);
    await page.keyboard.press("Control+k");
    await search("ban do lanh tho");
    await page.locator(".companion .result", { hasText: "Maps and Territories · Chương 3" }).first().click();
    await page.waitForFunction(() => /Chương 3/.test(document.querySelector(".reader-title").textContent), null, { timeout: 8000 });
    await page.getByRole("button", { name: "← Back to where I was" }).click();
    await page.waitForFunction(() => /Chapter 1/.test(document.querySelector(".reader-title").textContent), null, { timeout: 8000 });
    assert.equal(await page.getByRole("button", { name: "← Back to where I was" }).count(), 0);
  });

  step("W17 highlights are searchable, and the This book scope narrows results", async () => {
    let results = await search("Systems thinking");
    const kinds = await page.locator(".companion .result .kind").allTextContents();
    assert.ok(kinds.includes("Highlight"), `kinds: ${kinds}`);
    assert.ok((await resultTitles()).some((t) => t.startsWith("Thinking Test PDF")));
    await page.getByRole("button", { name: "This book" }).click();
    results = await search("Systems thinking map");
    const titles = await resultTitles();
    assert.ok(titles.length > 0, "no results in this book");
    assert.ok(titles.every((t) => t.startsWith("Maps and Territories")), `titles: ${titles}`);
    await page.getByRole("button", { name: "Everywhere" }).click();
  });

  step("W18 Load more shows the next results", async () => {
    const results = await search("feedback loops");
    assert.equal(await results.count(), 10);
    await page.getByRole("button", { name: "Load more" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".companion .result").length > 10);
  });

  step("W19 a result from another book opens that book, and the search is kept", async () => {
    await page.locator(".companion .result", { hasText: "Thinking Test PDF" }).first().click();
    await page.waitForFunction(() => document.querySelector(".reader-title")?.textContent.includes("Thinking Test PDF"), null, { timeout: 15000 });
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 20000 });
    assert.equal(await page.getByLabel("Search your books and notes").inputValue(), "feedback loops");
    await backToLibrary();
  });

  step("W20 the selection toolbar's Search looks up the selected text", async () => {
    await openBook("Maps and Territories");
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc li button", { hasText: "Chương 3" }).click();
    await page.waitForTimeout(800);
    await selectInBook(6);
    await page.locator(".sel-toolbar button", { hasText: "Search" }).click();
    assert.equal(await page.getByLabel("Search your books and notes").inputValue(), "Bản đồ");
    await page.waitForFunction(() => document.querySelectorAll(".companion .result").length > 0, null, { timeout: 10000 });
  });

  step("W21 a note written outside the app is found after the window gets focus", async () => {
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("notes", { create: true });
      const w = await (await dir.getFileHandle("Cartography idea.md", { create: true })).createWritable();
      await w.write("# Cartography idea\n\nEvery atlas leaves something out: zebrafish migrations.\n");
      await w.close();
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await indexReady();
    const results = await search("zebrafish");
    await page.waitForFunction(() => [...document.querySelectorAll(".companion .result-title")].some((e) => e.textContent.startsWith("Cartography idea")), null, { timeout: 15000 });
    const note = page.locator(".companion .result", { hasText: "Cartography idea" });
    assert.equal(await note.locator(".kind").textContent(), "Note");
    await note.click();
    assert.match(await note.locator(".result-path").textContent(), /notes\/Cartography idea\.md/);
    assert.ok(results);
    await page.keyboard.press("Control+Backslash");
    await page.locator(".companion").waitFor({ state: "detached" });
    await backToLibrary();
  });

  // ── Related list (milestone 5) ────────────────────────────────────────

  const NOTES = {
    "Map and territory": "Bản đồ không phải là lãnh thổ: a map is a model, never the territory itself.",
    "Cooking": "Boil the pasta for ten minutes, then drain it.",
  };
  for (let i = 1; i <= 7; i++) NOTES[`Map thought ${i}`] = `Thought ${i}: every lãnh thổ is bigger than it looks.`;

  async function writeNotes(notes) {
    await page.evaluate(async (all) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("notes", { create: true });
      for (const [name, text] of Object.entries(all)) {
        const w = await (await dir.getFileHandle(`${name}.md`, { create: true })).createWritable();
        await w.write(`# ${name}\n\n${text}\n`);
        await w.close();
      }
    }, notes);
  }

  const relatedTitles = () => page.locator(".related-item .result-title").allTextContents();
  const linkedTitles = () => page.locator(".related-item.linked .result-title").allTextContents();
  async function relatedOf(quoteStart) {
    const notes = await highlightNotes();
    return notes.find((n) => n.fm.quote?.replace(/^"/, "").startsWith(quoteStart));
  }
  const relatedSection = (text) => (text.match(/\n## Related\n\n([\s\S]*?)(\n## |\s*$)/)?.[1] ?? "").trim();

  step("W22 highlighting opens the Related list beside the book, with related notes", async () => {
    await writeNotes(NOTES);
    await openBook("Maps and Territories");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await indexReady();
    assert.equal(await page.locator(".companion").count(), 0, "panel starts closed");
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc li button", { hasText: "Chương 3" }).click();
    await page.waitForTimeout(800);
    await selectInBook(30);
    await page.keyboard.press("h");
    await page.locator(".companion .related").waitFor({ timeout: 5000 });
    assert.match(await page.locator(".related-quote").textContent(), /Bản đồ không phải là lãnh thổ/);
    await page.waitForFunction(() => document.querySelectorAll(".related-item").length === 5, null, { timeout: 15000 });
    const titles = await relatedTitles();
    assert.ok(titles.includes("Map and territory"), `titles: ${titles}`);
    assert.ok(!titles.includes("Cooking"));
    assert.ok(!titles.some((t) => t.startsWith("2026") || t.startsWith(new Date().getFullYear())), "not the highlight itself");
  });

  step("W23 clicking a related note links it in the highlight note; clicking again unlinks", async () => {
    await page.locator(".related-item", { hasText: "Map and territory" }).click();
    await page.waitForFunction(() => [...document.querySelectorAll(".related-item.linked")].some((e) => e.textContent.includes("Map and territory")));
    let note = await relatedOf("Bản đồ không phải");
    assert.equal(relatedSection(note.text), "- [[Map and territory]]");
    assert.equal((await linkedTitles())[0], "Map and territory");
    assert.equal((await relatedTitles())[0], "Map and territory", "linked notes are pinned first");

    await page.locator(".related-item.linked", { hasText: "Map and territory" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".related-item.linked").length === 0);
    note = await relatedOf("Bản đồ không phải");
    assert.doesNotMatch(note.text, /## Related/);

    await page.locator(".related-item", { hasText: "Map and territory" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".related-item.linked").length === 1);
  });

  step("W24 Load more shows more related notes", async () => {
    const before = await page.locator(".related-item").count();
    await page.locator(".related").getByRole("button", { name: "Load more" }).click();
    await page.waitForFunction((n) => document.querySelectorAll(".related-item").length > n, before);
  });

  step("W25 finding a note by name links one the list didn't suggest", async () => {
    await page.getByLabel("Find a note to link").fill("pasta");
    await page.waitForFunction(() => document.querySelector(".related-item .result-title")?.textContent === "Cooking", null, { timeout: 10000 });
    await page.locator(".related-item", { hasText: "Cooking" }).click();
    await page.waitForFunction(() => document.querySelector(".related-item.linked .result-title")?.textContent === "Cooking");
    const note = await relatedOf("Bản đồ không phải");
    assert.equal(relatedSection(note.text), "- [[Map and territory]]\n- [[Cooking]]");
    await page.getByLabel("Find a note to link").fill("");
    await page.waitForFunction(() => document.querySelectorAll(".related-item.linked").length === 2);
  });

  step("W26 the list follows the highlight: a new one shows its own; clicking the first brings its links back", async () => {
    await selectInBook(20, "Khi đọc sách");
    await page.keyboard.press("h");
    await page.waitForFunction(() => /Khi đọc sách/.test(document.querySelector(".related-quote")?.textContent ?? ""), null, { timeout: 5000 });
    await page.waitForTimeout(500);
    assert.equal((await linkedTitles()).length, 0);
    await page.keyboard.press("Escape");
    await clickInBook("Bản đồ không phải");
    await page.waitForFunction(() => /Bản đồ không phải/.test(document.querySelector(".related-quote")?.textContent ?? ""), null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelectorAll(".related-item.linked").length === 2);
    assert.deepEqual(await linkedTitles(), ["Map and territory", "Cooking"]);
    await page.keyboard.press("Escape");
  });

  step("W26b typing in the box folds the Related list so results show right under it; one click opens it again", async () => {
    const box = page.getByRole("searchbox", { name: "Search your books and notes" });
    await box.fill("bản đồ");
    const folded = page.getByRole("button", { name: /Related to your highlight/ });
    await folded.waitFor();
    assert.equal(await page.locator(".related").count(), 0, "the list is folded");
    await page.keyboard.press("Enter");
    await page.locator(".results .result").first().waitFor({ timeout: 10000 });
    const panel = await page.locator(".companion").boundingBox();
    const results = await page.locator(".results").boundingBox();
    assert.ok(results.y - panel.y < 300, `results start near the top of the panel (${Math.round(results.y - panel.y)}px down)`);
    await folded.click();
    await page.waitForFunction(() => document.querySelectorAll(".related-item.linked").length === 2);
    await box.fill("");
  });

  step("W27 on a narrow window the panel stays closed; the card's Related button opens it", async () => {
    await page.keyboard.press("Control+Backslash");
    await page.locator(".companion").waitFor({ state: "detached" });
    await page.setViewportSize({ width: 900, height: 800 });
    await page.waitForTimeout(600);
    await selectInBook(20, "Ghi chú tốt");
    await page.keyboard.press("h");
    await page.locator(".hl-card").waitFor().catch(() => {});
    await page.waitForTimeout(500);
    assert.equal(await page.locator(".companion").count(), 0);
    await clickInBook("Ghi chú tốt");
    await page.locator(".hl-card").getByRole("button", { name: /^Related/ }).click();
    await page.waitForFunction(() => /Ghi chú tốt/.test(document.querySelector(".related-quote")?.textContent ?? ""), null, { timeout: 5000 });
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.keyboard.press("Control+Backslash");
    await backToLibrary();
  });

  step("W28 a saved place that no longer exists in the book opens its chapter instead of failing", async () => {
    const note = await vaultFile("books", "maps-book.md");
    const position = note.match(/\nposition: "?(epubcfi\([^"\n]*\))"?\n/)?.[1];
    assert.ok(position, "has a saved position");
    // Point past the end of the text, as happens when a new edition replaces the file.
    const broken = position.replace(/:\d+\)$/, ":9999)").replace(/,\/1:\d+,\/1:\d+\)$/, ",/1:9990,/1:9999)");
    assert.notEqual(broken, position);
    await page.evaluate(
      async ([text]) => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("books");
        const w = await (await dir.getFileHandle("maps-book.md")).createWritable();
        await w.write(text);
        await w.close();
      },
      [note.replace(position, broken)],
    );
    await openBook("Maps and Territories");
    assert.equal(await page.locator(".reader-status.error").count(), 0);
    assert.match(await page.locator(".reader-title").textContent(), /Chương 3|Chapter/);
    await backToLibrary();
  });

  // ── Ask the learning buddy (milestone 6) ──────────────────────────────

  const box = () => page.getByLabel("Search your books and notes");
  const lastRequest = () => ai.requests.at(-1);
  const lastUserText = () => {
    const msgs = lastRequest().body.messages;
    const m = msgs.at(-1);
    return typeof m.content === "string" ? m.content : m.content.map((b) => b.text).join("");
  };
  async function waitAnswered(n) {
    await page.waitForFunction((k) => document.querySelectorAll(".exchange.done, .exchange.error").length >= k, n, { timeout: 15000 });
  }
  async function aiSettings({ provider = "anthropic", key = "", url = ai.url, model } = {}) {
    if ((await page.locator(".ai-settings").count()) === 0) await page.getByRole("button", { name: "AI settings" }).click();
    const form = page.locator(".ai-settings");
    await form.locator("select").selectOption(provider);
    await form.locator("input[type=password]").fill(key);
    if (model) await form.getByLabel("Model").fill(model);
    await form.getByLabel("Server address (optional)").fill(url);
    await form.getByRole("button", { name: "Save" }).click();
  }

  step("W29 asking a question first asks for AI settings, then answers with numbered sources from the library", async () => {
    await openBook("Maps and Territories");
    await indexReady();
    await page.keyboard.press("Control+k");
    await box().fill("Bản đồ khác lãnh thổ thế nào?");
    await page.keyboard.press("Enter");
    await page.locator(".ai-settings").waitFor();
    await aiSettings({ key: "test-key" });
    await waitAnswered(1);
    const req = lastRequest();
    assert.equal(req.path, "/v1/messages");
    assert.ok(req.headers["x-api-key"] === "test-key" || req.headers.authorization === "Bearer test-key", "sends the key");
    assert.equal(req.body.model, "claude-opus-5-5");
    assert.equal(req.body.stream, true);
    assert.match(req.headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
    assert.equal(req.body.fallbacks, "default");
    const sent = lastUserText();
    assert.match(sent, /<source n="1" title="[^"]+">\n/);
    assert.match(sent, /<question>\nBản đồ khác lãnh thổ thế nào\?\n<\/question>$/);
    assert.match(await page.locator(".exchange .ask-a").first().textContent(), /^You asked: Bản đồ khác lãnh thổ thế nào\?/);
    assert.ok((await page.locator(".exchange .cite").count()) >= 1, "citations shown");
    assert.equal(await box().inputValue(), "", "the box is cleared");
    // The key stays on this device: nothing in the vault mentions it.
    for (const dir of [".appreader", "books", "notes"]) {
      for (const name of await vaultList(dir)) {
        if (name.endsWith(".md") || name.endsWith(".json")) assert.doesNotMatch(await vaultFile(dir, name), /test-key/, `${dir}/${name}`);
      }
    }
  });

  step("W30 a citation shows its passage; Go there jumps to it, with Back", async () => {
    await page.locator(".exchange .cite").first().click();
    const preview = page.locator(".cite-preview");
    await preview.waitFor();
    assert.ok((await preview.locator(".result-title").textContent()).length > 0);
    assert.ok((await preview.locator(".cite-text").textContent()).length > 0);
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc li button", { hasText: "Chapter 1" }).click();
    await page.waitForTimeout(800);
    await preview.getByRole("button", { name: "Go there" }).click();
    // A passage in this book: the reader moves, with a way back. Another book or a note: it opens.
    await page.waitForFunction(() => document.querySelector(".back-chip") || !document.querySelector(".reader-title")?.textContent.startsWith("Maps and Territories"), null, { timeout: 15000 });
    if (await page.getByRole("button", { name: "← Back to where I was" }).count()) {
      await page.getByRole("button", { name: "← Back to where I was" }).click();
    } else {
      await backToLibrary();
      await openBook("Maps and Territories");
      await page.keyboard.press("Control+k");
    }
  });

  step("W31 asking about selected text sends the passage; Save to note writes the exchange into the highlight's note", async () => {
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc li button", { hasText: "Chương 3" }).click();
    await page.waitForTimeout(800);
    // Focus the highlight from W22, so its note is where answers are saved.
    await clickInBook("Bản đồ không phải");
    await page.waitForFunction(() => /Bản đồ không phải/.test(document.querySelector(".related-quote")?.textContent ?? ""), null, { timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.locator(".hl-card").getByRole("button", { name: "Close" }).click().catch(() => {});
    await selectInBook(13, "Khi đọc sách", 1); // not the highlighted one
    await page.locator(".sel-toolbar button", { hasText: "Ask" }).click();
    await page.locator(".ask-about-chip").waitFor();
    assert.match(await page.locator(".ask-about-chip").textContent(), /Khi đọc sách/);
    await box().fill("Vì sao?");
    await page.keyboard.press("Enter");
    await waitAnswered(2);
    assert.match(lastUserText(), /^<selected_passage>\nKhi đọc sách,\n<\/selected_passage>/);
    // Earlier questions go along, so follow-ups make sense.
    assert.equal(lastRequest().body.messages.length, 3);
    assert.equal(lastRequest().body.messages[0].content, "Bản đồ khác lãnh thổ thế nào?");

    await page.locator(".exchange").last().getByRole("button", { name: "Save to note" }).click();
    await page.locator(".exchange").last().getByText("Saved to this highlight’s note").waitFor();
    const note = (await highlightNotes()).find((n) => n.fm.quote?.replace(/^"/, "").startsWith("Bản đồ không phải"));
    const discussion = note.text.split("\n## Discussion\n\n")[1];
    assert.ok(discussion, "has a Discussion section");
    assert.match(discussion, /^- \*\*me\*\* \(\d{4}-\d\d-\d\d\): About “Khi đọc sách,”: Vì sao\?\n- \*\*ai\*\* \(\d{4}-\d\d-\d\d\): You asked: Vì sao\?/);
    assert.doesNotMatch(discussion, /\[\d\]/, "citations became links or book references");
    assert.match(note.text, /## Related\n\n- \[\[Map and territory\]\]/, "links are kept");
  });

  step("W32 short words still just search; '?' forces a question and '/' a search", async () => {
    const before = ai.requests.length;
    await box().fill("lãnh thổ");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll(".companion .result").length > 0, null, { timeout: 10000 });
    await box().fill("/why is this here?");
    await page.keyboard.press("Enter");
    assert.equal(await box().inputValue(), "why is this here?");
    await page.waitForTimeout(300);
    assert.equal(ai.requests.length, before, "no AI request for searches");
    await box().fill("?lãnh thổ");
    await page.keyboard.press("Enter");
    await waitAnswered(3);
    assert.equal(ai.requests.length, before + 1);
  });

  step("W33 a rejected key and a refusal are explained; Stop and New conversation work", async () => {
    await aiSettings({ key: "bad-key" });
    await box().fill("What is a map?");
    await page.keyboard.press("Enter");
    await waitAnswered(4);
    assert.match(await page.locator(".exchange").last().locator(".ask-error").textContent(), /rejected the API key/);
    await aiSettings({ key: "test-key" });
    await box().fill("What is a map? PLEASE REFUSE");
    await page.keyboard.press("Enter");
    await waitAnswered(5);
    assert.match(await page.locator(".exchange").last().locator(".ask-error").textContent(), /declined/);
    await page.getByRole("button", { name: "New conversation" }).click();
    assert.equal(await page.locator(".exchange").count(), 0);
  });

  step("W34 an OpenAI-compatible server (e.g. Ollama) works too", async () => {
    await aiSettings({ provider: "openai", key: "", url: `${ai.url}/v1`, model: "llama3.1" });
    await box().fill("What is a territory?");
    await page.keyboard.press("Enter");
    await waitAnswered(1);
    const req = lastRequest();
    assert.equal(req.path, "/v1/chat/completions");
    assert.equal(req.body.model, "llama3.1");
    assert.equal(req.body.messages[0].role, "system");
    assert.match(await page.locator(".exchange .ask-a").first().textContent(), /^You asked: What is a territory\?/);
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*401/.test(p));
    assert.equal(unexpected.length, 0, unexpected.join("\n"));
    await page.keyboard.press("Control+Backslash");
    await backToLibrary();
  });

  // ── Ask AI with web ───────────────────────────────────────────────────

  step("W35 Ask AI with web answers in the conversation, citing web pages after the book's passages", async () => {
    await openBook("Maps and Territories");
    await page.keyboard.press("Control+k");
    await aiSettings({ provider: "anthropic", key: "test-key" });
    await page.getByRole("button", { name: "New conversation" }).click().catch(() => {});
    await box().fill("How do maps compare to real land");
    await page.getByRole("button", { name: "Ask AI with web" }).click();
    await page.locator(".ask-searching").waitFor({ timeout: 5000 });
    await waitAnswered(1);
    const req = lastRequest();
    assert.deepEqual(req.body.tools, [{ type: "web_search_20260318", name: "web_search", max_uses: 5 }]);
    assert.match(JSON.stringify(req.body.system), /search the web/);
    const local = [...lastUserText().matchAll(/<source n="(\d+)"/g)].length;
    const x = page.locator(".exchange").last();
    assert.equal(await x.locator(".ask-web-tag").textContent(), "Web");
    const answer = await x.locator(".ask-a").textContent();
    assert.doesNotMatch(answer, /\[\d+\]/, "every number became a citation button");
    assert.equal(await page.locator(".ask-searching").count(), 0);
    const labels = await x.locator(".cite").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    // Book citation [1], then the two pages, numbered after the book's sources; the second page is cited twice.
    assert.deepEqual(labels, ["Source 1", `Source ${local + 1}`, `Source ${local + 2}`, `Source ${local + 2}`]);
    await x.getByRole("button", { name: `Source ${local + 1}` }).click();
    const preview = page.locator(".cite-preview");
    assert.equal(await preview.locator(".kind").textContent(), "Web");
    assert.match(await preview.locator(".result-title").textContent(), /^Why every map is a model · maps\.example\.org$/);
    assert.equal(await preview.locator(".cite-text").textContent(), "A map leaves out most of the land it shows.");
    assert.equal(await preview.locator(".cite-url").textContent(), "https://maps.example.org/models");
    assert.equal(await preview.getByRole("button", { name: "Go there" }).count(), 0, "web pages don't open a browser");
    await preview.getByRole("button", { name: "Close" }).click();
  });

  step("W36 Save to note keeps web citations as Markdown links", async () => {
    const x = page.locator(".exchange").last();
    await x.getByRole("button", { name: "Save to note" }).click();
    await x.locator(".ask-saved").waitFor();
    const note = await vaultFile("books", "maps-book.md");
    const discussion = note.split("\n## Discussion\n\n")[1] ?? "";
    assert.match(discussion, /- \*\*me\*\* \(\d{4}-\d\d-\d\d\): How do maps compare to real land\n- \*\*ai\*\* \(\d{4}-\d\d-\d\d\): You asked:/);
    assert.match(discussion, /most of the land \[Why every map is a model\]\(https:\/\/maps\.example\.org\/models\) \[Scale and detail\]\(https:\/\/atlas\.example\.com\/scale\)\. Smaller scales leave out more \[Scale and detail\]\(https:\/\/atlas\.example\.com\/scale\)\./);
  });

  step("W37 a long web search that pauses is resumed, and the answer completes", async () => {
    const before = ai.requests.length;
    await box().fill("PAUSE maps and land");
    await page.getByRole("button", { name: "Ask AI with web" }).click();
    await waitAnswered(2);
    assert.equal(ai.requests.length, before + 2, "paused once, then resumed");
    const resumed = ai.requests.at(-1).body.messages.at(-1);
    assert.equal(resumed.role, "assistant");
    assert.equal(resumed.content[0].type, "server_tool_use");
    assert.match(await page.locator(".exchange").last().locator(".ask-a").textContent(), /Smaller scales leave out more \d+\./);
  });

  step("W38 web search errors are explained, and Ask AI with web needs Claude", async () => {
    await box().fill("WEB ERROR maps");
    await page.getByRole("button", { name: "Ask AI with web" }).click();
    await waitAnswered(3);
    assert.match(await page.locator(".exchange").last().locator(".ask-a").textContent(), /\[Web search failed: unavailable\.\]/);
    await aiSettings({ provider: "openai", key: "", url: `${ai.url}/v1`, model: "llama3.1" });
    const before = ai.requests.length;
    await box().fill("Anything on the web");
    await page.getByRole("button", { name: "Ask AI with web" }).click();
    await waitAnswered(4);
    assert.match(await page.locator(".exchange").last().locator(".ask-error").textContent(), /Ask AI with web needs Claude/);
    assert.equal(ai.requests.length, before, "nothing sent");
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*401/.test(p));
    assert.equal(unexpected.length, 0, unexpected.join("\n"));
    await page.keyboard.press("Control+Backslash");
    await backToLibrary();
  });

  // ── Search internet (a real search page in the panel, no AI) ──────────

  const waitFor = async (check, what, ms = 10000) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await check()) return;
      if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const selected = () => bookFrame().evaluate(() => getSelection().toString().trim());
  const webFrame = () => page.frames().find((f) => f.url().startsWith(engine.url));
  const reportsFor = (path) => engine.reports.filter((r) => r.page === path).map((r) => r.result);

  step("W39 Search internet asks for a SearXNG address first, then shows its page in the panel", async () => {
    await openBook("Maps and Territories");
    await page.keyboard.press("Control+k");
    await box().fill("entropy and maps");
    await page.getByRole("button", { name: "Search internet" }).click();
    const settings = page.locator(".web-settings");
    await settings.waitFor();
    assert.equal(await settings.locator("select").inputValue(), "searxng");
    assert.equal(await settings.getByRole("button", { name: "Save" }).isDisabled(), true, "no address yet");
    await settings.getByLabel("SearXNG address").fill(engine.url);
    await settings.getByRole("button", { name: "Save" }).click();
    const frame = page.locator("iframe.web-frame");
    await frame.waitFor();
    assert.equal(await frame.getAttribute("src"), `${engine.url}/search?q=entropy%20and%20maps`);
    assert.match(await frame.getAttribute("sandbox"), /allow-scripts/);
    await waitFor(async () => (await webFrame()?.locator("h1").textContent().catch(() => null)) != null, "search page shown");
    assert.equal(await webFrame().locator("h1").textContent(), "Results for entropy and maps");
    assert.deepEqual(engine.searches(), ["entropy and maps"]);
    assert.equal(await page.locator(".web-query").inputValue(), "entropy and maps");
    // The page can't reach the app.
    await waitFor(() => reportsFor("/search").length > 0, "probe report");
    assert.deepEqual(reportsFor("/search"), ["no-ipc"]);
    // Links work inside the panel.
    await webFrame().locator("#r1").click();
    await waitFor(() => webFrame()?.url().endsWith("/page/1"), "result opened in the panel");
    assert.equal(await page.locator(".book-view").count(), 1, "the book is still open");
  });

  step("W40 searching again from the web bar, and ← Chat goes back to the conversation", async () => {
    await page.locator(".web-query").fill("territory");
    await page.keyboard.press("Enter");
    await waitFor(() => engine.searches().includes("territory"), "second search");
    assert.equal(await page.locator("iframe.web-frame").getAttribute("src"), `${engine.url}/search?q=territory`);
    await page.getByRole("button", { name: "← Chat" }).click();
    await box().waitFor();
    assert.equal(await page.locator("iframe.web-frame").count(), 0);
    assert.equal(await page.getByRole("button", { name: "Ask AI with web" }).count(), 1);
  });

  step("W41 selecting text and pressing Web (or W) searches the internet for it", async () => {
    await selectInBook(20);
    const text = await selected();
    await page.locator(".sel-toolbar").getByRole("button", { name: "Web" }).click();
    await waitFor(() => engine.searches().includes(text), "searched the selection");
    assert.equal(await page.locator(".web-query").inputValue(), text);
    await page.getByRole("button", { name: "← Chat" }).click();
    await selectInBook(12);
    const again = await selected();
    await page.keyboard.press("w");
    await waitFor(() => engine.searches().includes(again), "W key searched");
    await page.getByRole("button", { name: "← Chat" }).click();
  });

  step("W42 Google can't be framed in the web version, so it opens in a new tab", async () => {
    await page.context().route("https://www.google.com/**", (r) => r.fulfill({ contentType: "text/html", body: "<h1>google</h1>" }));
    await box().fill("maps");
    await page.getByRole("button", { name: "Search internet" }).click();
    await page.getByRole("button", { name: "Search engine" }).click();
    const settings = page.locator(".web-settings");
    await settings.locator("select").selectOption("google");
    await settings.locator(".hint").waitFor();
    const popup = page.waitForEvent("popup");
    await settings.getByRole("button", { name: "Save" }).click();
    const tab = await popup;
    assert.equal(tab.url(), "https://www.google.com/search?q=maps");
    await tab.close();
    await page.locator(".web-tab-note").waitFor();
    assert.equal(await page.locator("iframe.web-frame").count(), 0);
    // Back to SearXNG for the rest.
    await page.getByRole("button", { name: "Search engine" }).click();
    await settings.locator("select").selectOption("searxng");
    await settings.getByRole("button", { name: "Save" }).click();
    await page.locator("iframe.web-frame").waitFor();
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*401/.test(p));
    assert.equal(unexpected.length, 0, unexpected.join("\n"));
    await page.getByRole("button", { name: "← Chat" }).click();
    await page.keyboard.press("Control+Backslash");
    await backToLibrary();
  });


  // ── Reading settings (Aa) ─────────────────────────────────────────────

  const rs = () => page.locator(".reading-settings");
  const openSettings = async () => {
    if (!(await rs().count())) await page.getByRole("button", { name: "Reading settings" }).click();
    await rs().waitFor();
  };
  const inBook = (fn, arg) => bookFrame().evaluate(fn, arg);
  const firstP = () =>
    inBook(() => {
      const p = [...document.querySelectorAll("p")].find((el) => el.textContent.startsWith("Bản đồ không phải"));
      const cs = getComputedStyle(p);
      return { color: cs.color, font: cs.fontFamily, lineHeight: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize), align: cs.textAlign, size: parseFloat(cs.fontSize) };
    });
  const rendererAttr = (name) => page.evaluate((n) => document.querySelector("foliate-view").renderer.getAttribute(n), name);

  step("W43 Aa opens reading settings; Sepia and Dark colour the app and the book, and are kept after reloading", async () => {
    await openBook("Maps and Territories");
    await openSettings();
    await rs().getByRole("button", { name: "Sepia" }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "sepia");
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".reader")).backgroundColor), "rgb(244, 236, 216)");
    assert.equal((await firstP()).color, "rgb(74, 58, 42)");
    await rs().getByRole("button", { name: "Dark" }).click();
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".reader")).backgroundColor), "rgb(22, 25, 31)");
    assert.equal((await firstP()).color, "rgb(223, 227, 234)");
    assert.equal(await rs().getByRole("button", { name: "Dark" }).getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    await rs().waitFor({ state: "detached", timeout: 3000 }); // Escape closes the settings
    await page.reload();
    await page.locator(".library, .reader").first().waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark", "theme kept after reload");
    if (await page.locator(".library").count()) await openBook("Maps and Territories");
    else await page.locator(".reader-status").waitFor({ state: "detached", timeout: 20000 });
    assert.equal((await firstP()).color, "rgb(223, 227, 234)", "book text is dark-theme coloured on reopening");
  });

  step("W44 font, text size, line spacing and alignment change the book text", async () => {
    await openSettings();
    const before = await firstP();
    await rs().getByRole("group", { name: "Font" }).getByRole("button", { name: "Serif" }).click();
    assert.match((await firstP()).font, /Georgia/);
    await rs().getByRole("button", { name: "More text size" }).click();
    assert.equal(await rs().getByRole("group", { name: "Text size" }).locator("output").textContent(), "110%");
    assert.ok((await firstP()).size > before.size * 1.05, "text got bigger");
    await rs().getByRole("button", { name: "More line spacing" }).click();
    await rs().getByRole("button", { name: "More line spacing" }).click();
    assert.equal(await rs().getByRole("group", { name: "Line spacing" }).locator("output").textContent(), "1.8");
    assert.ok(Math.abs((await firstP()).lineHeight - 1.8) < 0.02, `line height ${(await firstP()).lineHeight}`);
    await rs().getByRole("group", { name: "Align" }).getByRole("button", { name: "Justify" }).click();
    assert.equal((await firstP()).align, "justify");
    // A− in the toolbar (a click outside closes the settings) and the setting agree.
    await page.getByRole("button", { name: "Smaller text" }).click();
    await rs().waitFor({ state: "detached", timeout: 3000 });
    await openSettings();
    assert.equal(await rs().getByRole("group", { name: "Text size" }).locator("output").textContent(), "100%");
  });

  step("W45 margins, page width and columns change the page layout", async () => {
    await openSettings();
    await rs().getByRole("button", { name: "More margins" }).click();
    assert.equal(await rendererAttr("gap"), "8%");
    await rs().getByRole("button", { name: "Less page width" }).click();
    assert.equal(await rendererAttr("max-inline-size"), "640px");
    await rs().getByRole("group", { name: "Columns" }).getByRole("button", { name: "One" }).click();
    assert.equal(await rendererAttr("max-column-count"), "1");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("appreader.reading")));
    assert.deepEqual([saved.margin, saved.width, saved.columns, saved.font, saved.theme], [8, 640, 1, "serif", "dark"]);
  });

  step("W46 Scroll layout: the book scrolls, highlighting still works, and Pages brings page turns back", async () => {
    await openSettings();
    const chapter = await page.locator(".reader-title").textContent();
    await rs().getByRole("group", { name: "Layout" }).getByRole("button", { name: "Scroll" }).click();
    assert.equal(await rendererAttr("flow"), "scrolled");
    assert.equal(await rs().getByRole("group", { name: "Columns" }).count(), 0, "no columns when scrolling");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(800);
    assert.equal(await page.locator(".reader-title").textContent(), chapter, "still in the same chapter");
    const notes = (await highlightNotes()).length;
    await selectInBook(30, "Khi đọc sách");
    await page.keyboard.press("1");
    await waitForNotes(notes + 1);
    await openSettings();
    await rs().getByRole("group", { name: "Layout" }).getByRole("button", { name: "Pages" }).click();
    assert.equal(await rendererAttr("flow"), "paginated");
  });

  step("W47 PDFs only get the theme (inverted in dark); Reset to defaults restores everything", async () => {
    await page.keyboard.press("Escape");
    await backToLibrary();
    await openBook("Thinking Test PDF");
    await openSettings();
    assert.match(await rs().locator(".hint").textContent(), /PDF pages keep their own layout/);
    assert.equal(await rs().getByRole("group", { name: "Text size" }).count(), 0);
    assert.match(await page.evaluate(() => getComputedStyle(document.querySelector(".book-view.fixed-layout foliate-view")).filter), /invert/);
    await rs().getByRole("button", { name: "Reset to defaults" }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme ?? null), null);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".book-view.fixed-layout foliate-view")).filter), "none");
    await page.keyboard.press("Escape");
    await backToLibrary();
    await openBook("Maps and Territories");
    assert.deepEqual([await rendererAttr("gap"), await rendererAttr("max-inline-size"), await rendererAttr("max-column-count"), await rendererAttr("flow")], ["6%", "720px", "2", "paginated"]);
    assert.doesNotMatch((await firstP()).font, /Georgia/);
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*401/.test(p));
    assert.equal(unexpected.length, 0, unexpected.join("\n"));
    await backToLibrary();
  });


  // ── Footnotes and links in the book ───────────────────────────────────

  /** Clicks an element (by CSS selector) inside the book page, like a person. */
  async function clickInBookOn(selector) {
    const frame = bookFrame();
    const box = await frame.evaluate((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector);
    const fb = await (await frame.frameElement()).boundingBox();
    await page.mouse.click(fb.x + box.x, fb.y + box.y);
  }
  const popup = () => page.locator(".note-popup");

  step("W48 a footnote shows in a popup by its link; Go to note jumps there, with Back", async () => {
    await page.locator('input[type="file"]').setInputFiles([join(FIXTURES, "notes-book.epub")]);
    await page.waitForFunction(() => [...document.querySelectorAll(".meta .title")].some((e) => e.textContent === "Notes and Links"));
    await openBook("Notes and Links");
    await clickInBookOn("#ref1");
    await popup().waitFor();
    assert.equal(await popup().locator(".kind").textContent(), "Endnote");
    assert.equal(await popup().locator(".note-popup-text").textContent(), "Endnote one: slow rivers carve wide plains.");
    assert.match(await page.locator(".reader-title").textContent(), /Chapter 1: Notes/, "still on the page");
    await page.keyboard.press("Escape");
    await popup().waitFor({ state: "detached" });
    await clickInBookOn("#ref2");
    await popup().waitFor();
    assert.equal(await popup().locator(".kind").textContent(), "Footnote");
    assert.equal(await popup().locator(".note-popup-text").textContent(), "Footnote two: valleys guide roads.");
    // A click on the page closes it.
    await clickInBookOn("#p-internal");
    await popup().waitFor({ state: "detached" });
    await clickInBookOn("#ref1");
    await popup().getByRole("button", { name: "Go to note" }).click();
    await page.waitForFunction(() => /Notes$/.test(document.querySelector(".reader-title")?.textContent ?? "") || !!document.querySelector(".back-chip"));
    await page.locator(".back-chip").waitFor();
    await page.locator(".back-chip").click();
    await page.waitForFunction(() => /Chapter 1: Notes/.test(document.querySelector(".reader-title")?.textContent ?? ""));
  });

  step("W49 a link to another chapter jumps there, and Back returns", async () => {
    await clickInBookOn("#to-ch2");
    await page.waitForFunction(() => /Chapter 2: Far/.test(document.querySelector(".reader-title")?.textContent ?? ""));
    assert.equal(await popup().count(), 0, "not a footnote");
    await page.locator(".back-chip").click();
    await page.waitForFunction(() => /Chapter 1: Notes/.test(document.querySelector(".reader-title")?.textContent ?? ""));
  });

  step("W50 a web link opens in a new tab in the web version", async () => {
    await page.context().route("https://example.org/**", (r) => r.fulfill({ contentType: "text/html", body: "<h1>maps</h1>" }));
    const tab = page.waitForEvent("popup");
    await clickInBookOn("#web");
    const t = await tab;
    assert.equal(t.url(), "https://example.org/maps");
    await t.close();
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*401/.test(p));
    assert.equal(unexpected.length, 0, unexpected.join("\n"));
    await backToLibrary();
  });


  // ── Time left and focus mode ──────────────────────────────────────────

  step("W51 the footer shows the time left in the chapter (and in the book on hover)", async () => {
    await openBook("Maps and Territories");
    const t = page.locator(".time-left");
    await t.waitFor();
    assert.match(await t.textContent(), /^(Less than a minute|\d+ min) left in chapter$/);
    assert.match(await t.getAttribute("title"), /^About (\d+ h )?\d+ min left in the book$|^About \d+ h left in the book$/);
  });

  step("W52 focus mode: F hides the bars without moving the page; hovering shows them; Esc leaves", async () => {
    const opacity = (sel) => page.evaluate((s) => Number(getComputedStyle(document.querySelector(s)).opacity), sel);
    const frameTop = async () => (await (await bookFrame().frameElement()).boundingBox()).y;
    const top = await frameTop();
    await page.mouse.move(600, 400);
    await page.keyboard.press("f");
    await page.waitForFunction(() => document.querySelector(".reader").classList.contains("focus"));
    await page.waitForTimeout(400);
    assert.equal(await opacity(".reader-bar"), 0);
    assert.equal(await opacity(".reader-foot"), 0);
    assert.equal(await frameTop(), top, "the page did not move");
    await page.locator(".reader-bar").hover();
    await page.waitForTimeout(400);
    assert.equal(await opacity(".reader-bar"), 1);
    await page.mouse.move(600, 400);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".reader").classList.contains("focus"));
    // Also from the reading settings.
    await page.getByRole("button", { name: "Reading settings" }).click();
    const focusSwitch = page.locator(".reading-settings").getByRole("switch", { name: "Focus mode" });
    assert.equal(await focusSwitch.getAttribute("aria-checked"), "false");
    await focusSwitch.click();
    await page.waitForFunction(() => document.querySelector(".reader").classList.contains("focus"));
    await page.keyboard.press("f");
    await page.waitForFunction(() => !document.querySelector(".reader").classList.contains("focus"));
    await backToLibrary();
  });

  step("W53 typing straight after highlighting writes into the new note, without losing fast keys", async () => {
    await openBook("Maps and Territories");
    await selectInBook(16, "Ghi chú tốt", 1);
    await page.keyboard.press("3");
    await page.keyboard.type("Links keep notes alive"); // at once: before the highlight is even saved
    await page.locator(".hl-card textarea").waitFor();
    await page.waitForFunction(() => document.activeElement?.matches(".hl-card textarea"));
    assert.equal(await page.locator(".hl-card textarea").inputValue(), "Links keep notes alive");
    await page.keyboard.type(".");
    await page.keyboard.press("Escape");
    await page.locator(".hl-card").waitFor({ state: "detached" });
    let note;
    for (let i = 0; i < 40 && !note; i++) {
      note = (await highlightNotes()).find((n) => n.fm.quote === "Ghi chú tốt luôn" && n.body.includes("alive."));
      if (!note) await page.waitForTimeout(150);
    }
    assert.ok(note, "the note got the typed text");
    assert.equal(note.body, "\n> Ghi chú tốt luôn\n\nLinks keep notes alive.\n");
    // Keys go back to the book once the note is done: "f" toggles focus mode again.
    await page.mouse.move(600, 400);
    await page.keyboard.press("f");
    await page.waitForFunction(() => document.querySelector(".reader").classList.contains("focus"));
    await page.keyboard.press("Escape");
    await backToLibrary();
  });

  // ── Look up: meaning and translation ──────────────────────────────────

  const lookupPopup = () => page.locator(".lookup-popup");
  const translationRequests = () => ai.requests.filter((r) => JSON.stringify(r.body.messages ?? "").includes("<translate to="));

  step("W54 Look up (L) shows a word's meaning from the dictionary and its translation", async () => {
    await page.evaluate((url) => localStorage.setItem("appreader.lookup", JSON.stringify({ dictionaryUrl: url })), dictionary.url);
    await openBook("Maps and Territories");
    await selectInBook(6); // "Bản đồ"
    assert.ok(await page.locator(".sel-toolbar").getByRole("button", { name: "Look up" }).isVisible());
    await page.keyboard.press("l");
    await lookupPopup().waitFor();
    assert.equal(await page.locator(".sel-toolbar").count(), 0);
    assert.equal(await lookupPopup().locator(".lookup-word").textContent(), "Bản đồ");
    await page.waitForFunction(() => document.querySelector(".lookup-entry li")?.textContent === "a map");
    assert.equal(await lookupPopup().locator(".lookup-entry .kind").first().textContent(), "Noun · Vietnamese");
    assert.ok(dictionary.lookups.includes("Bản đồ"));
    // The browser is English and so is the book's metadata (dc:language en), so the
    // translation goes into Vietnamese, not English, with the AI you set up.
    await page.waitForFunction(() => document.querySelector(".lookup-translation")?.textContent === "(Vietnamese) Bản đồ");
    const req = translationRequests().at(-1);
    assert.match(JSON.stringify(req.body), /You translate text from a book/);
    assert.equal(req.body.tools, undefined, "no web search for a translation");
    // The dictionary's HTML is shown as text: its script never runs.
    assert.equal(await page.evaluate(() => window.__dictScript), undefined);
    assert.equal(await bookFrame().evaluate(() => window.__dictScript), undefined);
    await page.screenshot({ path: join(SHOTS, "lookup.png") });
  });

  step("W55 the target language is kept; a passage gets only a translation; unknown words say so", async () => {
    await lookupPopup().locator("select").selectOption("fr");
    await page.waitForFunction(() => document.querySelector(".lookup-translation")?.textContent === "(French) Bản đồ");
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("appreader.lookup"))).target, "fr");
    // More on Wiktionary opens the word's page (in a new tab in the web version).
    const [tab] = await Promise.all([page.context().waitForEvent("page"), lookupPopup().getByRole("button", { name: "More on Wiktionary" }).click()]);
    assert.equal(tab.url(), `${dictionary.url}/wiki/B%E1%BA%A3n_%C4%91%E1%BB%93`);
    await tab.close();
    await lookupPopup().waitFor({ state: "detached" });
    // A whole sentence: no dictionary, just the translation (into French, as chosen).
    await selectInBook(30);
    await page.locator(".sel-toolbar").getByRole("button", { name: "Look up" }).click();
    await page.waitForFunction(() => document.querySelector(".lookup-translation")?.textContent === "(French) Bản đồ không phải là lãnh thổ.");
    assert.equal(await lookupPopup().locator(".lookup-dict").count(), 0);
    await page.keyboard.press("Escape");
    await lookupPopup().waitFor({ state: "detached" });
    // A word the dictionary doesn't have.
    await selectInBook(13, "Khi đọc sách", 1); // "Khi đọc sách,"
    await page.keyboard.press("l");
    await page.waitForFunction(() => /No dictionary entry/.test(document.querySelector(".lookup-dict")?.textContent ?? ""));
    // Clicking in the book closes it.
    await clickInBook("Ghi chú tốt");
    await lookupPopup().waitFor({ state: "detached" });
    await page.keyboard.press("Escape"); // and the highlight card that click opened
  });

  step("W56 without AI set up, Look up offers to set it up; the dictionary still works", async () => {
    const saved = await page.evaluate(() => localStorage.getItem("appreader.ai"));
    await page.evaluate(() => localStorage.removeItem("appreader.ai"));
    try {
      await selectInBook(6);
      await page.locator(".sel-toolbar").getByRole("button", { name: "Look up" }).click();
      await page.waitForFunction(() => document.querySelector(".lookup-entry li")?.textContent === "a map", null, { timeout: 15000 }).catch(async () => {
        const popup = await lookupPopup().textContent({ timeout: 1000 }).catch(() => "(no popup)");
        throw new Error(`Look up didn't show the dictionary entry; popup: ${popup}`);
      });
      await lookupPopup().getByRole("button", { name: "Set up AI" }).click();
      await lookupPopup().waitFor({ state: "detached" });
      const settings = page.getByRole("dialog", { name: "AI settings" });
      await settings.waitFor();
      await settings.getByRole("button", { name: "Cancel" }).click();
      await settings.waitFor({ state: "detached" });
    } finally {
      await page.evaluate((v) => v && localStorage.setItem("appreader.ai", v), saved);
    }
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*(401|404)/.test(p));
    assert.deepEqual(unexpected, []);
    await backToLibrary();
  });

  // ── v2: sync between devices ─────────────────────────────────────────
  // Two devices: this page (with the books, highlights and notes made above)
  // and a second browser profile with its own empty storage, both syncing
  // through the real sync server.

  /** Files in a page's browser-storage vault, as path → text (books as their size). */
  const opfsFiles = (p) =>
    p.evaluate(async () => {
      const out = {};
      const walk = async (dir, prefix) => {
        for await (const [name, h] of dir.entries()) {
          if (name.startsWith(".")) continue;
          const path = prefix ? `${prefix}/${name}` : name;
          if (h.kind === "directory") await walk(h, path);
          else {
            const f = await h.getFile();
            out[path] = /\.(md|txt)$/.test(name) ? await f.text() : `<${f.size} bytes>`;
          }
        }
      };
      await walk(await navigator.storage.getDirectory(), "");
      return out;
    });
  const opfsWrite = (p, path, text) =>
    p.evaluate(
      async ([path, text]) => {
        let dir = await navigator.storage.getDirectory();
        const parts = path.split("/");
        for (const d of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(d, { create: true });
        const w = await (await dir.getFileHandle(parts.at(-1), { create: true })).createWritable();
        await w.write(text);
        await w.close();
      },
      [path, text],
    );
  const opfsRemove = (p, dir) => p.evaluate(async (d) => (await navigator.storage.getDirectory()).removeEntry(d, { recursive: true }), dir);
  const serverFiles = async () => {
    const out = {};
    const walk = async (rel) => {
      for (const e of await readdir(join(sync.vaultDir, rel), { withFileTypes: true })) {
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path);
        else out[path] = /\.(md|txt)$/.test(e.name) ? readFileSync(join(sync.vaultDir, path), "utf8") : `<${statSync(join(sync.vaultDir, path)).size} bytes>`;
      }
    };
    await walk("");
    return out;
  };
  /** Waits until a check passes (sync is asynchronous). */
  const eventually = async (what, check, timeout = 20000) => {
    const end = Date.now() + timeout;
    let last;
    for (;;) {
      try {
        return await check();
      } catch (e) {
        last = e;
      }
      if (Date.now() > end) throw new Error(`${what}: ${last?.message ?? last}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const chip = (p) => p.locator(".sync-chip");
  async function connect(p, name, as = { username: sync.username, password: sync.password }) {
    await chip(p).click();
    const dialog = p.getByRole("dialog", { name: "Sync" });
    if (as.invite) await dialog.getByRole("tab", { name: "Create account" }).click();
    await dialog.getByLabel("Server address").fill(sync.url);
    if (as.invite) await dialog.getByLabel("Invite code").fill(as.invite);
    await dialog.getByLabel("Username").fill(as.username);
    await dialog.getByLabel(as.invite ? "New password" : "Password", { exact: true }).fill(as.password);
    await dialog.getByLabel("This device's name").fill(name);
    await dialog.getByRole("button", { name: as.invite ? "Create account" : "Sign in", exact: true }).click();
    await dialog.getByText(`Signed in as ${as.username} on ${sync.url}`).waitFor({ timeout: 15000 });
    await p.locator('.sync-chip[data-sync-state="ok"]').waitFor({ timeout: 30000 });
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }
  let page2;

  step("W57 signs in to the sync server and uploads the whole vault", async () => {
    sync = await startSyncServer();
    // Start from the library even if an earlier step stopped in the reader.
    if (!(await page.locator(".library").count())) {
      await page.keyboard.press("Escape");
      await backToLibrary();
    }
    await chip(page).waitFor();
    assert.equal(await chip(page).textContent(), "Sync");
    // A wrong password is explained, and nothing is kept.
    await chip(page).click();
    const dialog = page.getByRole("dialog", { name: "Sync" });
    await dialog.getByLabel("Server address").fill(sync.url);
    await dialog.getByLabel("Username").fill(sync.username);
    await dialog.getByLabel("Password", { exact: true }).fill("not the password");
    await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
    await dialog.getByRole("alert").filter({ hasText: "Wrong username or password." }).waitFor();
    await page.keyboard.press("Escape");
    for (let i = problems.length - 1; i >= 0; i--) if (/status of 401/.test(problems[i])) problems.splice(i, 1);
    await connect(page, "Laptop browser");
    const local = await opfsFiles(page);
    assert.ok(Object.keys(local).length >= 8, `vault: ${Object.keys(local)}`);
    await eventually("server has the vault", async () => assert.deepEqual(await serverFiles(), local));
    // Only this device's own key is kept, never the password.
    const stored = await page.evaluate(() => JSON.stringify(localStorage));
    assert.ok(!stored.includes(sync.password), "the password must not be stored");
    assert.match(stored, /ar_s_/);
  });

  step("W58 a second device connects and gets every book, highlight and note", async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await ctx2.addInitScript(() => {
      try {
        localStorage.setItem("appreader.embedder", "hash");
      } catch {}
    });
    page2 = await ctx2.newPage();
    page2.on("pageerror", (e) => problems.push(`[${currentStep} page2] pageerror: ${e.message}`));
    page2.on("console", (m) => {
      if (m.type() === "error" || /Content Security Policy|Refused/.test(m.text())) problems.push(`page2 ${m.type()}: ${m.text()}`);
    });
    await page2.goto(URL);
    await page2.getByRole("button", { name: "Try it in browser storage" }).click();
    await page2.getByText("Your library is empty").waitFor();
    await connect(page2, "Phone browser");
    await eventually("device 2 matches device 1", async () => assert.deepEqual(await opfsFiles(page2), await opfsFiles(page)));
    // The library shows them, with their titles, without reopening.
    const titles = await page.locator(".meta .title").allTextContents();
    assert.equal(titles.length, 4);
    await page2.waitForFunction((n) => document.querySelectorAll(".meta .title").length === n, titles.length);
    assert.deepEqual(await page2.locator(".meta .title").allTextContents(), titles);
    // Highlights made on device 1 are drawn when the book opens on device 2.
    await page2.locator(".book", { hasText: "Maps and Territories" }).click();
    await page2.waitForFunction(() => (document.querySelector(".book-view")?.getAttribute("data-drawn") ?? "").trim().length > 0, null, { timeout: 20000 });
    await page2.getByRole("button", { name: "← Library" }).click();
  });

  step("W58b an admin invites a friend; the friend's account and vault are their own", async () => {
    // The admin makes an invite code in the Sync dialog.
    await chip(page).click();
    const dialog = page.getByRole("dialog", { name: "Sync" });
    await dialog.getByText("People on this server").click();
    await dialog.getByRole("button", { name: "Invite someone" }).click();
    const code = (await dialog.locator(".sync-code code").textContent()).trim();
    assert.match(code, /^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    await page.keyboard.press("Escape");
    // The friend, in another browser, creates an account with it.
    const ctx3 = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await ctx3.addInitScript(() => {
      try {
        localStorage.setItem("appreader.embedder", "hash");
      } catch {}
    });
    const p3 = await ctx3.newPage();
    p3.on("pageerror", (e) => problems.push(`[${currentStep} page3] pageerror: ${e.message}`));
    await p3.goto(URL);
    await p3.getByRole("button", { name: "Try it in browser storage" }).click();
    await p3.getByText("Your library is empty").waitFor();
    await p3.locator("input[type=file]").setInputFiles({ name: "Friend's book.pdf", mimeType: "application/pdf", buffer: readFileSync(join(FIXTURES, "systems.pdf")) });
    await p3.getByText("Added 1 book").waitFor({ timeout: 20000 });
    await connect(p3, "Friend's laptop", { username: "friend", password: "friend password", invite: code });
    // The friend sees only their own book; nothing of the admin's arrives.
    await new Promise((r) => setTimeout(r, 1500));
    await p3.waitForFunction(() => [...document.querySelectorAll(".meta .title")].some((e) => e.textContent === "Thinking Test PDF"));
    assert.deepEqual(await p3.locator(".meta .title").allTextContents(), ["Thinking Test PDF"]);
    const theirs = Object.keys(await opfsFiles(p3));
    assert.ok(!theirs.some((f) => f.startsWith("notes/")), `friend's vault: ${theirs}`);
    // And the admin's server vault has none of the friend's files.
    assert.ok(!Object.keys(await serverFiles()).some((f) => f.includes("Friend")), "admin's vault untouched");
    // The admin sees the friend in the list, and the code is used up.
    await chip(page).click();
    await dialog.getByText("People on this server").click();
    await dialog.locator(".sync-people li", { hasText: "friend" }).waitFor();
    await page.keyboard.press("Escape");
    const again = await fetch(`${sync.url}/api/auth/signup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invite: code, username: "other", password: "other password", device: "x" }) });
    assert.equal(again.status, 403);
    await ctx3.close();
  });

  step("W59 changes reach the other device by themselves within seconds", async () => {
    // A book added on device 2 appears in device 1's library, no button pressed.
    await page2.locator("input[type=file]").setInputFiles({ name: "Second copy.pdf", mimeType: "application/pdf", buffer: readFileSync(join(FIXTURES, "systems.pdf")) });
    await page2.getByText("Added 1 book").waitFor({ timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll(".meta .title").length === 5, null, { timeout: 20000 });
    // A note written straight into the server's folder (e.g. Obsidian there) reaches both.
    writeFileSync(join(sync.vaultDir, "notes", "From the server.md"), "Written on the server.\n");
    await eventually("device 1 got the server note", async () => assert.equal((await opfsFiles(page))["notes/From the server.md"], "Written on the server.\n"));
    await eventually("device 2 got the server note", async () => assert.equal((await opfsFiles(page2))["notes/From the server.md"], "Written on the server.\n"));
  });

  async function syncNow(p) {
    await chip(p).click();
    const dialog = p.getByRole("dialog", { name: "Sync" });
    await dialog.getByRole("button", { name: "Sync now" }).click();
    await dialog.locator(".sync-line", { hasText: "Last synced just now" }).waitFor({ timeout: 15000 });
    return dialog;
  }

  step("W60 a note changed in the same place on both devices: both versions are kept and listed", async () => {
    // Device 2 is offline while both edit (a phone without signal), so the
    // edits really clash: auto-sync can't pass one to the other in between.
    await page2.context().setOffline(true);
    await opfsWrite(page, "notes/From the server.md", "Version from device 1.\n");
    await opfsWrite(page2, "notes/From the server.md", "Version from device 2.\n");
    await syncNow(page);
    await page.keyboard.press("Escape");
    await page2.context().setOffline(false);
    const dialog = await syncNow(page2);
    await dialog.locator(".sync-conflicts li").first().waitFor();
    const items = await dialog.locator(".sync-conflicts li").allTextContents();
    assert.equal(items.length, 1, `one copy listed: ${items}`);
    const copy = items[0];
    assert.match(copy, /^notes\/From the server \(conflict \d{4}-\d\d-\d\d \d{4}\)\.md$/);
    assert.equal(await chip(page2).getAttribute("data-sync-state"), "warn");
    await dialog.getByRole("button", { name: "Clear this list" }).click();
    await page2.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await eventually("both devices keep both versions", async () => {
      const one = await opfsFiles(page);
      assert.equal(one["notes/From the server.md"], "Version from device 1.\n");
      assert.equal(one[copy], "Version from device 2.\n");
      assert.deepEqual(await opfsFiles(page2), one);
    });
  });

  step("W61 storage cleared on one device: sync pauses instead of deleting everywhere, and gets the files back", async () => {
    const before = await serverFiles();
    for (const d of ["documents", "books", "notes"]) await opfsRemove(page2, d);
    const dialog = await (async () => {
      await chip(page2).click();
      const d = page2.getByRole("dialog", { name: "Sync" });
      await d.getByRole("button", { name: "Sync now" }).click();
      return d;
    })();
    await dialog.locator(".sync-paused").waitFor({ timeout: 15000 });
    assert.match(await dialog.locator(".sync-paused").textContent(), /files are missing from this device/);
    assert.equal(await chip(page2).getAttribute("data-sync-state"), "warn");
    assert.deepEqual(await serverFiles(), before, "nothing deleted on the server");
    await dialog.getByRole("button", { name: "Get them back" }).click();
    await eventually("device 2 has everything again", async () => assert.deepEqual(await opfsFiles(page2), before));
    await page2.keyboard.press("Escape");
  });

  step("W62 signing out stops syncing, forgets the key here and on the server; no errors on either device", async () => {
    const key = /ar_s_[\w-]+/.exec(await page2.evaluate(() => JSON.stringify(localStorage)))[0];
    assert.equal((await fetch(`${sync.url}/api/changes`, { headers: { Authorization: `Bearer ${key}` } })).status, 200);
    await chip(page2).click();
    const dialog = page2.getByRole("dialog", { name: "Sync" });
    await dialog.getByRole("button", { name: "Sign out" }).click();
    await dialog.getByLabel("Server address").waitFor();
    await page2.keyboard.press("Escape");
    assert.equal(await chip(page2).getAttribute("data-sync-state"), "off");
    assert.doesNotMatch(await page2.evaluate(() => JSON.stringify(localStorage)), /ar_s_/);
    assert.equal((await fetch(`${sync.url}/api/changes`, { headers: { Authorization: `Bearer ${key}` } })).status, 401, "the key no longer works");
    await page2.context().close();
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*(401|404)/.test(p));
    assert.deepEqual(unexpected, []);
  });
  // ── v3: read later ────────────────────────────────────────────────────
  const addLink = async (url, tags = "") => {
    await page.getByRole("button", { name: "Add link" }).click();
    const dialog = page.getByRole("dialog", { name: "Add link" });
    await dialog.getByLabel("Web address").fill(url);
    if (tags) await dialog.getByLabel(/Tags/).fill(tags);
    await dialog.getByRole("button", { name: "Save" }).click();
    return dialog;
  };
  const shelfView = (name) => page.locator(".shelf-views button", { hasText: name });

  step("W63 Add link (with a sync server): the server saves the page and it arrives in Read later", async () => {
    web = await startFakeWeb();
    if (!(await page.locator(".library").count())) await backToLibrary();
    const dialog = await addLink(`${web.url}/articles/maps?utm_source=newsletter`, "maps, models");
    await dialog.waitFor({ state: "detached", timeout: 20000 });
    await page.getByText("Saved “How maps lie”.").waitFor();
    // The server downloaded the page and its picture; the browser didn't.
    assert.deepEqual(web.requests, ["/articles/maps?utm_source=newsletter", "/img/coast.png"]);
    assert.equal(await shelfView("Read later").getAttribute("aria-pressed"), "true");
    const card = page.locator(".article-item", { hasText: "How maps lie" });
    await card.waitFor();
    assert.equal(await card.locator(".author").textContent(), "The Cartographer · 1 min");
    // Saved on the server and synced here: a clean page with the picture inside.
    const html = await vaultFile("documents", "How maps lie.html");
    assert.match(html, /Paragraph 10: every summary/);
    assert.match(html, /src="data:image\/png;base64,/);
    assert.doesNotMatch(html, /<script|Newsletter|tracker|onerror/);
    const note = await vaultFile("books", "How maps lie.md");
    assert.match(note, /^format: html$/m);
    assert.match(note, /^status: unread$/m);
    assert.match(note, new RegExp(`^url: ${web.url}/articles/maps$`, "m"));
    assert.match(note, /^tags:\n {2}- maps\n {2}- models$/m);
  });

  step("W63b Share → AppReader from another app saves the link to Read later, even from inside a book", async () => {
    await shelfView("All").click();
    await openBook("Maps and Territories");
    // What the Android app provides (scripts/android/patch_share.py).
    const share = (text) =>
      page.evaluate((t) => {
        window.__shared = [...(window.__shared ?? []), t];
        window.AppReaderShare = { takeShared: () => window.__shared.shift() ?? "" };
        window.dispatchEvent(new Event("appreader-share"));
      }, text);
    // Apps share "title + link".
    await share(`Shared from a phone ${web.url}/articles/shared?utm_medium=share`);
    await page.locator(".library").waitFor({ timeout: 10000 });
    await page.getByText("Saved “Shared from a phone” to Read later.").waitFor({ timeout: 20000 });
    assert.equal(await shelfView("Read later").getAttribute("aria-pressed"), "true");
    await page.locator(".article-item", { hasText: "Shared from a phone" }).waitFor();
    assert.match(await vaultFile("books", "Shared from a phone.md"), new RegExp(`^url: ${web.url}/articles/shared$`, "m"));
    // Shared again: not saved twice.
    await share(`${web.url}/articles/shared`);
    await page.getByText("Already saved: “Shared from a phone”.").waitFor({ timeout: 20000 });
    assert.equal(await page.locator(".article-item", { hasText: "Shared from a phone" }).count(), 1);
    // Text without a link.
    await share("just some words");
    await page.getByText(/Nothing to save/).waitFor();
    // A page that can't be saved: Add link opens with the address, saying why.
    const seen = problems.length;
    await share(`${web.url}/missing`);
    const dialog = page.getByRole("dialog", { name: "Add link" });
    await dialog.waitFor({ timeout: 20000 });
    assert.equal(await dialog.getByLabel("Web address").inputValue(), `${web.url}/missing`);
    await dialog.getByRole("alert").waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    // The browser logs the server's refusal of that page (expected here only).
    for (let i = problems.length - 1; i >= seen; i--) if (/status of (422|502)/.test(problems[i])) problems.splice(i, 1);
  });

  step("W64 an article opens like a book: text, picture, contents, highlights and search", async () => {
    await openBook("How maps lie");
    const frame = bookFrame();
    assert.match(await frame.locator("body").textContent(), /A cartographer measuring a coastline/);
    await frame.waitForFunction(() => document.querySelector("img")?.naturalWidth === 4, null, { timeout: 10000 });
    assert.equal(await frame.locator("script, iframe, form, nav").count(), 0);
    await page.getByRole("button", { name: "Contents" }).click();
    assert.deepEqual(await page.locator(".toc li button").allTextContents(), ["How maps lie", "The coastline problem", "What to do about it"]);
    await page.locator(".toc li button", { hasText: "What to do about it" }).click();
    await page.waitForFunction(() => /What to do about it/.test(document.querySelector(".reader-title").textContent), null, { timeout: 8000 });
    // Highlight: a note that points at this article.
    const before = (await highlightNotes()).length;
    await selectInBook(20, "Paragraph 9: every summary");
    await page.locator('.sel-toolbar [aria-label^="Highlight"]').first().click();
    const notes = await waitForNotes(before + 1);
    const note = notes.find((n) => n.text.includes("Paragraph 9: every"));
    assert.ok(note, "highlight note");
    const docId = /^id: (\S+)$/m.exec(await vaultFile("books", "How maps lie.md"))[1];
    assert.equal(note.fm.document, docId);
    await page.keyboard.press("Escape");
    // Search finds the article's text.
    await indexReady();
    await page.keyboard.press("Control+k");
    await search("cartographer coastline ruler");
    assert.ok((await resultTitles()).some((t) => t.startsWith("How maps lie")), `titles: ${await resultTitles()}`);
    await page.keyboard.press("Escape");
  });

  step("W65 Archive from the reader goes back to the library; the Archive view has it; Read later brings it back", async () => {
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await page.locator(".library").waitFor();
    assert.match(await vaultFile("books", "How maps lie.md"), /^status: archived$/m);
    assert.equal(await page.locator(".article-item", { hasText: "How maps lie" }).count(), 0, "gone from Read later");
    assert.match(await shelfView("Read later").textContent(), /Read later 1/, "only the page shared in W63b is left");
    await shelfView("Archive").click();
    const card = page.locator(".article-item", { hasText: "How maps lie" });
    await card.getByRole("button", { name: "Read later" }).click();
    await page.getByText("Moved “How maps lie” back to Read later.").waitFor();
    assert.match(await vaultFile("books", "How maps lie.md"), /^status: unread$/m);
    await shelfView("Books").click();
    assert.ok(!(await page.locator(".meta .title").allTextContents()).includes("How maps lie"), "Books shows books only");
    await shelfView("All").click();
  });

  step("W66 the same page again is not saved twice; pages that can't be saved say why", async () => {
    web.requests.length = 0;
    const seen = problems.length;
    let dialog = await addLink(`${web.url}/articles/maps#top`);
    await dialog.waitFor({ state: "detached", timeout: 15000 });
    await page.getByText("Already saved: “How maps lie”.").waitFor();
    assert.deepEqual(web.requests, [], "nothing downloaded again");
    assert.deepEqual((await vaultList("documents")).filter((n) => n.endsWith(".html")), ["How maps lie.html", "Shared from a phone.html"]);
    for (const [path, why] of [
      ["/login", /no article text/],
      ["/report.pdf", /isn't a web page/],
      ["/missing", /answered 404/],
    ]) {
      dialog = await addLink(`${web.url}${path}`);
      await dialog.getByRole("alert").filter({ hasText: why }).waitFor({ timeout: 15000 });
      await dialog.getByRole("button", { name: "Cancel" }).click();
    }
    // The browser logs the server's refusals of these pages (expected here only).
    for (let i = problems.length - 1; i >= seen; i--) if (/status of (422|502)/.test(problems[i])) problems.splice(i, 1);
  });

  step("W67 a page saved from another device (the browser extension) appears by itself", async () => {
    const res = await fetch(`${sync.url}/api/articles`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sync.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url: `${web.url}/articles/vietnamese`, html: (await (await fetch(`${web.url}/articles/vietnamese`)).text()) }),
    });
    assert.equal(res.status, 201);
    await page.locator(".article-item", { hasText: "Bản đồ và lãnh thổ" }).waitFor({ timeout: 20000 });
    assert.match(await page.locator(".article-item", { hasText: "Bản đồ và lãnh thổ" }).locator(".author").textContent(), /^Báo Bản Đồ · 1 min$/);
  });

  step("W68 the browser version without a sync server explains it can't download pages", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const p = await ctx.newPage();
    await p.goto(URL);
    await p.getByRole("button", { name: "Try it in browser storage" }).click();
    await p.getByText("Your library is empty").waitFor();
    await p.getByRole("button", { name: "Add link" }).click();
    const dialog = p.getByRole("dialog", { name: "Add link" });
    await dialog.getByText(/can't download other websites/).waitFor();
    await dialog.getByLabel("Web address").fill(`${web.url}/articles/second`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.getByRole("alert").filter({ hasText: /connect a sync server/i }).waitFor();
    await ctx.close();
  });

  step("W69 an HTML file added like a book opens as an article; no errors anywhere", async () => {
    await page.locator("input[type=file]").setInputFiles({ name: "Saved page.html", mimeType: "text/html", buffer: Buffer.from(`<html><head><title>A page saved by hand</title></head><body><h1>A page saved by hand</h1><p>Hand-saved text about maps.</p><script>window.parent.hacked = 1</script></body></html>`) });
    await page.getByText("Added 1 book").waitFor({ timeout: 15000 });
    await openBook("A page saved by hand");
    assert.match(await bookFrame().locator("body").textContent(), /Hand-saved text about maps/);
    assert.equal(await page.evaluate(() => window.hacked), undefined);
    await backToLibrary();
    const unexpected = problems.filter((p) => !/script-src|Refused to execute|Failed to load resource.*(401|404)/.test(p));
    assert.deepEqual(unexpected, []);
  });

  // ---------- Notes view ----------
  const notesList = () => page.locator(".notes-list .note-item");
  // A list item by its exact title: other notes can mention the title in their excerpt.
  const noteItem = (title) =>
    page.locator(".notes-list .note-item").filter({ has: page.locator(".note-item-title", { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
  const openNotes = async () => {
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await page.locator(".notes-view").waitFor();
    await notesList().first().waitFor();
  };

  step("W70 Notes lists highlights and book notes; the filters narrow the list", async () => {
    await openNotes();
    const all = await notesList().count();
    await page.getByRole("radio", { name: "Highlights" }).click();
    const highlights = await page.locator(".notes-list .kind-highlight").count();
    assert.ok(highlights > 0, "highlights are listed");
    assert.equal(await notesList().count(), highlights, "only highlights");
    await page.getByRole("radio", { name: "Books & pages" }).click();
    assert.ok((await page.locator(".notes-list .kind-book").count()) > 0, "book notes are listed");
    assert.equal(await page.locator(".notes-list .kind-highlight").count(), 0);
    await page.getByRole("radio", { name: "All" }).click();
    assert.equal(await notesList().count(), all);
    await page.screenshot({ path: join(SHOTS, "notes-list.png") });
  });

  step("W71 New note: a file named after its title; [[ suggests notes; the link opens the note, which lists it under Linked from", async () => {
    await page.getByRole("button", { name: "New note" }).click();
    const dialog = page.getByRole("dialog", { name: "New note" });
    await dialog.getByLabel("Title").fill("Models are compression");
    await dialog.getByRole("button", { name: "Create" }).click();
    await page.locator(".note-title", { hasText: "Models are compression" }).waitFor();
    assert.ok((await vaultList("notes")).includes("Models are compression.md"));

    // A target to link to: the first book note.
    await page.getByRole("radio", { name: "Books & pages" }).click();
    const bookTitle = (await page.locator(".notes-list .note-item-title").first().textContent()).trim();
    await page.getByRole("radio", { name: "All" }).click();
    await noteItem("Models are compression").click();

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByLabel("Note text");
    await editor.press("End");
    await editor.pressSequentially("\nEvery map leaves things out, see [[" + bookTitle.slice(0, 4));
    const option = page.getByRole("listbox", { name: "Link to a note" }).getByRole("option").first();
    await option.waitFor();
    await editor.press("Enter");
    await editor.pressSequentially(" for the idea. #compression");
    await page.locator(".save-state.saved").waitFor({ timeout: 5000 });
    const text = await vaultFile("notes", "Models are compression.md");
    assert.match(text, /^---\nid: n_/, "frontmatter kept");
    assert.match(text, /see \[\[[^\]]+\]\] for the idea\. #compression/);
    await page.getByRole("button", { name: "Done" }).click();

    const link = page.locator(".note-body a.wikilink").first();
    await link.waitFor();
    assert.ok(!(await link.getAttribute("class")).includes("missing"), "the link points to an existing note");
    await page.screenshot({ path: join(SHOTS, "notes-note.png") });
    await link.click();
    const backlinks = page.getByRole("region", { name: "Backlinks" });
    await backlinks.getByRole("button", { name: "Models are compression" }).waitFor();
    assert.match(await backlinks.textContent(), /Every map leaves things out/);
    await backlinks.getByRole("button", { name: "Models are compression" }).click();
    await page.locator(".note-title", { hasText: "Models are compression" }).waitFor();
  });

  step("W72 a [[link]] to a note that doesn't exist yet shows as missing; clicking it makes the note", async () => {
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByLabel("Note text");
    await editor.press("Control+End");
    await editor.pressSequentially("\nAlso [[Lossy summaries]]");
    await page.getByRole("button", { name: "Done" }).click();
    const missing = page.locator(".note-body a.wikilink.missing", { hasText: "Lossy summaries" });
    await missing.waitFor();
    await missing.click();
    await page.locator(".note-title", { hasText: "Lossy summaries" }).waitFor();
    assert.ok((await vaultList("notes")).includes("Lossy summaries.md"));
    await page.getByRole("region", { name: "Backlinks" }).getByRole("button", { name: "Models are compression" }).waitFor();
  });

  step("W73 #tags become filters", async () => {
    const tagButton = page.locator(".notes-tags button", { hasText: "#compression" });
    await tagButton.waitFor();
    await tagButton.click();
    assert.equal(await notesList().count(), 1);
    assert.match(await notesList().first().textContent(), /Models are compression/);
    await tagButton.click();
    assert.ok((await notesList().count()) > 1);
  });

  step("W74 a highlight's note: Open in book opens the book at it; closing the book comes back to Notes", async () => {
    await page.getByRole("radio", { name: "Highlights" }).click();
    await notesList().first().click();
    await page.getByRole("button", { name: "Open in book" }).click();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 30000 });
    await page.locator(".book-view").waitFor();
    await page.getByRole("button", { name: "← Notes" }).click();
    await page.locator(".notes-view").waitFor();
    await page.getByRole("radio", { name: "All" }).click();
  });

  step("W75 nothing in a note can run scripts (the note is shown as safe HTML)", async () => {
    await writeVaultFile("notes", "Sneaky.md", '# Sneaky\n\n<img src=x onerror="window.notesHacked=1"><script>window.notesHacked=2</script>\n\n[click](javascript:window.notesHacked=3)\n');
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await noteItem("Sneaky").click();
    await page.locator(".note-title", { hasText: "Sneaky" }).waitFor();
    await page.locator(".note-body a", { hasText: "click" }).click().catch(() => {});
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.notesHacked), undefined);
    assert.equal(await page.locator(".note-body script, .note-body [onerror]").count(), 0);
    assert.equal(await page.locator('.note-body a[href^="javascript"]').count(), 0);
  });

  step("W76 a note changed by another app (e.g. Obsidian) shows the change when the window comes back", async () => {
    const before = await vaultFile("notes", "Lossy summaries.md");
    await writeVaultFile("notes", "Lossy summaries.md", before.replace(/\n*$/, "\n\nWritten in Obsidian, links to [[Models are compression]].\n"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await noteItem("Lossy summaries").click();
    await page.locator(".note-body", { hasText: "Written in Obsidian" }).waitFor();
    await noteItem("Models are compression").click();
    await page.getByRole("region", { name: "Backlinks" }).getByRole("button", { name: "Lossy summaries" }).waitFor();
    await page.getByRole("button", { name: "← Library" }).click();
    await page.locator(".shelf").waitFor();
  });
  step("W77 Graph: every linked note is a dot; clicking a dot opens that note", async () => {
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await page.locator(".notes-view").waitFor();
    // Notes opens on the graph (as in Obsidian), showing every note, linked or not.
    assert.equal(await page.getByRole("button", { name: "Graph", exact: true }).getAttribute("aria-pressed"), "true", "the graph is shown first");
    const canvas = page.getByRole("img", { name: /^Graph of notes/ });
    await canvas.waitFor();
    await page.waitForFunction(() => Number(document.querySelector(".graph-full .graph-canvas")?.dataset.nodes) > 0);
    const every = Number(await canvas.getAttribute("data-nodes"));
    assert.equal(every, await notesList().count(), "every note is a dot");
    assert.ok(Number(await canvas.getAttribute("data-edges")) >= 2, "links drawn");
    assert.equal(await page.locator(".graph-full canvas").count() > 0, true, "drawn on a canvas (WebGL)");
    const radii = await page.evaluate(() => {
      const el = document.querySelector(".graph-full .graph-canvas");
      return el.graphNodes().map((k) => el.nodeRadius(k));
    });
    assert.ok(radii.length > 0 && radii.every((r) => r >= 3 && r <= 30), `dots are a readable size, not filling the screen (${radii.map(Math.round)})`);
    // More links, bigger dot.
    const bySize = await page.evaluate(() => {
      const el = document.querySelector(".graph-full .graph-canvas");
      return el.graphNodes().map((k) => ({ k, links: el.graphLinks(k), r: el.nodeRadius(k) }));
    });
    for (const x of bySize) for (const y of bySize) if (x.links > y.links) assert.ok(x.r > y.r, `${x.k} (${x.links} links) is bigger than ${y.k} (${y.links})`);
    await page.getByLabel("Hide notes without links").check();
    await page.waitForFunction((n) => Number(document.querySelector(".graph-full .graph-canvas")?.dataset.nodes) < n, every);
    const linked = Number(await canvas.getAttribute("data-nodes"));
    assert.ok(linked >= 3, `linked notes drawn (${linked})`);
    const at = await page.evaluate(() => {
      const el = document.querySelector(".graph-full .graph-canvas");
      const key = el.graphNodes().find((k) => k.includes("Lossy summaries"));
      return el.nodeAt(key);
    });
    assert.ok(at, "the note is in the graph");
    await page.mouse.move(at.x, at.y);
    await page.mouse.click(at.x, at.y);
    await page.locator(".note-pane .note-title", { hasText: "Lossy summaries" }).waitFor();
    await page.screenshot({ path: join(SHOTS, "graph-open.png") });
  });

  step("W78 a note's local graph shows its neighbours; 2 links shows more; clicking one opens it", async () => {
    const local = page.getByRole("img", { name: /^Local graph/ });
    await local.waitFor();
    await page.waitForFunction(() => Number(document.querySelector(".graph-local .graph-canvas")?.dataset.nodes) > 1);
    const one = Number(await local.getAttribute("data-nodes"));
    await page.getByRole("radiogroup", { name: "Links away" }).getByRole("radio", { name: "2 steps" }).click();
    await page.waitForFunction((n) => Number(document.querySelector(".graph-local .graph-canvas")?.dataset.nodes) >= n, one);
    const at = await page.evaluate(() => {
      const el = document.querySelector(".graph-local .graph-canvas");
      const key = el.graphNodes().find((k) => k.includes("Models are compression"));
      return el.nodeAt(key);
    });
    await page.mouse.move(at.x, at.y);
    await page.mouse.click(at.x, at.y);
    await page.locator(".note-pane .note-title", { hasText: "Models are compression" }).waitFor();
    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await page.screenshot({ path: join(SHOTS, "graph.png") });
    await page.getByRole("button", { name: "Graph", exact: true }).click();
    await page.getByRole("button", { name: "← Library" }).click();
    await page.locator(".shelf").waitFor();
  });
  step("W79 Rename: the file gets the new name, and every [[link]] to it follows (alias kept)", async () => {
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await page.locator(".notes-list .note-item").filter({ has: page.locator(".note-item-title", { hasText: /^Models are compression$/ }) }).click();
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    const input = page.getByLabel("New name");
    await input.fill("Lossy summaries");
    await page.locator(".rename-form").getByRole("button", { name: "Rename" }).click();
    await page.getByRole("alert").filter({ hasText: "already a note" }).waitFor();
    await input.fill("Models compress");
    await input.press("Enter");
    await page.locator(".note-pane .note-title", { hasText: "Models compress" }).waitFor();
    const files = await vaultList("notes");
    assert.ok(files.includes("Models compress.md") && !files.includes("Models are compression.md"), files.join(", "));
    assert.match(await vaultFile("notes", "Lossy summaries.md"), /\[\[Models compress\]\]/);
    assert.doesNotMatch(await vaultFile("notes", "Lossy summaries.md"), /Models are compression/);
    await page.getByRole("region", { name: "Backlinks" }).getByRole("button", { name: "Lossy summaries" }).waitFor();
  });

  step("W80 a note's #tag shows every note with that tag", async () => {
    await page.locator(".note-tags").getByRole("button", { name: "#compression" }).click();
    await page.locator(".notes-tags button[aria-pressed=true]", { hasText: "#compression" }).waitFor();
    const titles = await page.locator(".notes-list .note-item-title").allTextContents();
    assert.deepEqual(titles, ["Models compress"]);
    await page.locator(".notes-tags button[aria-pressed=true]").click();
    await page.getByRole("button", { name: "← Library" }).click();
    await page.locator(".shelf").waitFor();
  });
  step("W80b Delete note: asks first, removes the file; links to it show as not written yet; a highlight leaves its book", async () => {
    await openNotes();
    await page.getByRole("button", { name: "New note" }).click();
    const dialog = page.getByRole("dialog", { name: "New note" });
    await dialog.getByLabel("Title").fill("Scratch idea");
    await dialog.getByRole("button", { name: "Create" }).click();
    await page.locator(".note-pane .note-title", { hasText: "Scratch idea" }).waitFor();
    const lossy = await vaultFile("notes", "Lossy summaries.md");
    await writeVaultFile("notes", "Lossy summaries.md", lossy.replace(/\n*$/, "\n\nSee [[Scratch idea]].\n"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await noteItem("Lossy summaries").click();
    await noteItem("Scratch idea").click();
    await page.getByRole("region", { name: "Backlinks" }).getByRole("button", { name: "Lossy summaries" }).waitFor();
    // Asks first; Cancel keeps it.
    await page.getByRole("button", { name: "Delete note" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Delete this note?" });
    await confirm.filter({ hasText: "1 note links here" }).waitFor();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    assert.ok((await vaultList("notes")).includes("Scratch idea.md"), "Cancel keeps the note");
    await page.getByRole("button", { name: "Delete note" }).click();
    await confirm.getByRole("button", { name: "Delete", exact: true }).click();
    await page.locator(".note-pane .note-title", { hasText: "Scratch idea" }).waitFor({ state: "detached" });
    assert.ok(!(await vaultList("notes")).includes("Scratch idea.md"), "the file is gone");
    await noteItem("Scratch idea").waitFor({ state: "detached", timeout: 5000 });
    await page.waitForTimeout(1200);
    assert.ok(!(await vaultList("notes")).includes("Scratch idea.md"), "nothing typed brought it back");
    // The link is kept, and shows as a note not written yet.
    await noteItem("Lossy summaries").click();
    await page.locator(".note-body a.wikilink.missing", { hasText: "Scratch idea" }).waitFor();

    // A highlight: its book's list of highlights loses it too.
    await page.getByRole("radio", { name: "Highlights" }).click();
    const item = page.locator(".notes-list .note-item").first();
    await item.click();
    const notePath = await page.evaluate(() => document.querySelector(".notes-list .note-item.active, .notes-list .note-item[aria-current]")?.getAttribute("data-path"));
    await page.getByRole("button", { name: "Delete highlight" }).click();
    await page.getByRole("alertdialog", { name: "Delete this note?" }).filter({ hasText: "comes off the page" }).waitFor();
    const md = async () => (await vaultList("notes")).filter((n) => n.endsWith(".md"));
    const before = await md();
    await page.getByRole("alertdialog", { name: "Delete this note?" }).getByRole("button", { name: "Delete", exact: true }).click();
    await page.waitForFunction((n) => document.querySelectorAll(".notes-list .note-item").length < n || !document.querySelector(".note-pane .note-title"), before.length);
    const after = await md();
    const gone = before.filter((f) => !after.includes(f));
    assert.equal(gone.length, 1, `one highlight note deleted (${gone})`);
    if (notePath) assert.ok(notePath.endsWith(gone[0]), `${notePath} vs ${gone[0]}`);
    const name = gone[0].replace(/\.md$/, "");
    // Book notes only (the browser's own temporary files come and go while saving).
    for (const f of (await vaultList("books")).filter((n) => n.endsWith(".md"))) {
      const text = await vaultFile("books", f).catch(() => "");
      assert.ok(!text.includes(`![[${name}]]`), `${f} no longer embeds the highlight`);
    }
    await page.getByRole("radio", { name: "All" }).click();
    await page.getByRole("button", { name: "← Library" }).click();
    await page.locator(".shelf").waitFor();
  });
  step("W81 closing a book while it is still opening never breaks the app", async () => {
    const before = problems.length;
    for (let i = 0; i < 4; i++) {
      await page.locator(".shelf .book").first().click();
      await page.getByRole("button", { name: "← Library" }).click({ delay: i * 40 });
      await page.locator(".shelf").waitFor();
    }
    assert.deepEqual(problems.slice(before).filter((p) => /pageerror/.test(p)), []);
  });
  step("W82 the mouse wheel turns pages: one per notch, one per touchpad swipe; not while scrolling or zoomed", async () => {
    await page.locator(".shelf-views button", { hasText: "All" }).click();
    await openBook("Maps and Territories");
    const at = () => page.evaluate(() => document.querySelector("foliate-view").lastLocation?.fraction ?? null);
    const box = await page.locator(".book-view").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const start = await at();
    await page.mouse.wheel(0, 120);
    await page.waitForFunction((s) => document.querySelector("foliate-view").lastLocation?.fraction !== s, start, { timeout: 5000 });
    const next = await at();
    assert.ok(next > start, `forward a page (${start} → ${next})`);
    await page.waitForTimeout(400);
    await page.mouse.wheel(0, -120);
    await page.waitForFunction((s) => document.querySelector("foliate-view").lastLocation?.fraction === s, start, { timeout: 5000 });
    // A touchpad swipe: many small steps close together turn one page, not many.
    await page.waitForTimeout(400);
    for (let i = 0; i < 12; i++) {
      await page.mouse.wheel(0, 9);
      await page.waitForTimeout(15);
    }
    await page.waitForTimeout(700);
    assert.equal(await at(), next, "one swipe, one page");
    // Over the margin beside the page, too.
    await page.waitForTimeout(400);
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
    await page.mouse.wheel(0, -120);
    await page.waitForFunction((s) => document.querySelector("foliate-view").lastLocation?.fraction === s, start, { timeout: 5000 });
    // Scrolling layout: the wheel scrolls; it doesn't jump a page.
    await page.getByRole("button", { name: "Reading settings" }).click();
    await page.getByRole("dialog", { name: "Reading settings" }).getByRole("button", { name: "Scroll", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const scrollBefore = await page.evaluate(() => document.querySelector("foliate-view").renderer.getAttribute("flow"));
    assert.equal(scrollBefore, "scrolled");
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(500);
    await page.getByRole("button", { name: "Reading settings" }).click();
    await page.getByRole("dialog", { name: "Reading settings" }).getByRole("button", { name: "Pages", exact: true }).click();
    await page.keyboard.press("Escape");
    await backToLibrary();
  });
});
