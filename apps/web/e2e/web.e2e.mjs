// End-to-end tests of the web version in Chromium, using browser storage as
// the vault. Runs against the production build (vite preview).
//
//   pnpm --filter @appreader/web build && pnpm --filter @appreader/web e2e

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../../tests/fixtures");
const PORT = 4173;
const URL = `http://localhost:${PORT}/`;
const SHOTS = process.env.E2E_SCREENSHOTS ?? join(tmpdir(), "appreader-web-e2e-shots");
mkdirSync(SHOTS, { recursive: true });

let server;
let browser;
let page;
const problems = []; // page errors and CSP violations

/** A file in the browser-storage vault (retried: the app may be replacing it). */
const vaultFile = async (dir, name) => {
  for (let i = 0; ; i++) {
    try {
      return await readVaultFile(dir, name);
    } catch (e) {
      if (i >= 10 || !/NotFoundError/.test(String(e))) throw e;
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

/** Select the first `chars` characters of the chapter 3 paragraph in the book frame. */
async function selectInBook(chars) {
  const frame = bookFrame();
  const box = await frame.evaluate((n) => {
    const p = [...document.querySelectorAll("p")].find((el) => el.textContent.startsWith("Bản đồ không phải"));
    const r = document.createRange();
    r.setStart(p.firstChild, 0);
    r.setEnd(p.firstChild, n);
    const rect = r.getClientRects()[0];
    return { x: rect.left, y: rect.top + rect.height / 2, w: rect.width };
  }, chars);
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
  const names = await vaultList("notes");
  const out = [];
  for (const name of names) {
    const text = await vaultFile("notes", name);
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
  });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: URL.slice(0, -1) });
  page = await ctx.newPage();
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}\n${e.stack ?? ""}`));
  page.on("console", (m) => {
    if (m.type() === "error" || /Content Security Policy|Refused/.test(m.text())) problems.push(`${m.type()}: ${m.text()}`);
  });
  for (let i = 0; ; i++) {
    try {
      await page.goto(URL);
      break;
    } catch (e) {
      if (i > 60) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
});

after(async () => {
  await browser?.close();
  if (server) process.kill(-server.pid);
});

const step = (name, fn) =>
  test(name, async () => {
    try {
      await fn();
    } catch (e) {
      await page.screenshot({ path: join(SHOTS, `${name.replace(/[^\w]+/g, "-")}.png`) });
      throw e;
    }
  });

describe("web app", { timeout: 180000 }, () => {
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

  step("W4 selection toolbar: Copy with source, single word puts Search first, Escape closes", async () => {
    await selectInBook(30);
    assert.deepEqual(await page.locator(".sel-toolbar > button").allTextContents(), ["✦ Ask", "Search", "Copy"]);
    await page.locator(".sel-toolbar button", { hasText: "Copy" }).click();
    await page.getByText("Copied with source").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Bản đồ không phải là lãnh thổ.\n— Maps and Territories, Chương 3: Bản đồ và lãnh thổ");

    await selectInBook(3); // one word: "Bản"
    assert.equal((await page.locator(".sel-toolbar > button").allTextContents())[0], "Search");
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
    assert.equal(await page.locator(".reader-tools button").last().textContent(), "Fit width");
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
    assert.match(titles[0], /^Maps and Territories · Chương 3/);
    assert.match(await results.first().locator("mark").first().textContent(), /^(bản|đồ|lãnh|thổ)$/i);
  });

  step("W16 a result in this book jumps there, and Back returns to where you were", async () => {
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc li button", { hasText: "Chapter 1" }).click();
    await page.waitForTimeout(800);
    assert.match(await page.locator(".reader-title").textContent(), /Chapter 1/);
    await page.keyboard.press("Control+k");
    const results = await search("ban do lanh tho");
    await results.first().click();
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
});
