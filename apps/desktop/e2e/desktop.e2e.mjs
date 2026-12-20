// End-to-end tests of the real desktop app. See harness.mjs for how it runs.
// The tests run in order and share one app data folder (like one person using
// the app), including an app restart.
//
//   pnpm tauri build --debug --no-bundle && pnpm --filter @appreader/desktop e2e

import assert from "node:assert/strict";
import { cpSync, existsSync, rmSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FIXTURES, startHarness, waitFor } from "./harness.mjs";
import { startMockAI } from "../../../tests/mock-ai/server.mjs";
import { startFakeSearch } from "../../../tests/fake-search/server.mjs";
import { startFakeDictionary } from "../../../tests/fake-dictionary/server.mjs";
import { startSyncServer } from "../../../tests/sync-server/start.mjs";
import { startFakeWeb } from "../../../tests/fake-web/server.mjs";
import { networkInterfaces } from "node:os";

const SHOTS = process.env.E2E_SCREENSHOTS ?? join(tmpdir(), "appreader-e2e-shots");
mkdirSync(SHOTS, { recursive: true });

let h;
let b;
const vault = mkdtempSync(join(tmpdir(), "appreader vault ")); // a space in the path on purpose

// Read text through the page: WebKit's driver reports '' for some visible text.
const text = (sel) => b.execute((s) => document.querySelector(s)?.textContent?.trim() ?? null, sel);
const clickNoteItem = async (title) => b.execute((t) => [...document.querySelectorAll(".note-item")].find((e) => e.querySelector(".note-item-title")?.textContent === t)?.click(), title);
const texts = (sel) => b.execute((s) => [...document.querySelectorAll(s)].map((e) => e.textContent.trim()), sel);
const readNote = (name) => readFileSync(join(vault, "books", name), "utf8");
const bookNotes = () => readdirSync(join(vault, "books")).filter((f) => f.endsWith(".md"));
const noteWithTitle = (title) => bookNotes().find((f) => readNote(f).includes(`title: ${title}`));

/** The book pages foliate has loaded (its shadow roots are closed, so ask its renderer). */
const bookFrameInfo = () =>
  b.execute(() => {
    const contents = document.querySelector("foliate-view")?.renderer?.getContents?.() ?? [];
    const docs = contents.map((c) => c.doc).filter(Boolean);
    const frames = docs;
    const body = docs.map((d) => d.body?.innerText ?? "").join("\n");
    return { frames: frames.length, text: body.slice(0, 200), hasCanvas: docs.some((d) => d.querySelector("canvas")) };
  });

/** Screen position of the first `chars` characters of a paragraph in the book. */
const textBox = (startsWith, chars) =>
  b.execute(
    (t, n) => {
      const docs = document.querySelector("foliate-view").renderer.getContents().map((c) => c.doc);
      const doc = docs.find((d) => d?.body?.textContent.includes(t));
      const p = [...doc.querySelectorAll("p")].find((el) => el.textContent.startsWith(t));
      const r = doc.createRange();
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, n);
      const rect = r.getClientRects()[0];
      const frame = doc.defaultView.frameElement.getBoundingClientRect();
      const scale = frame.width / doc.defaultView.innerWidth || 1;
      return { x: frame.left + rect.left * scale, y: frame.top + (rect.top + rect.height / 2) * scale, w: rect.width * scale };
    },
    startsWith,
    chars,
  );

/** Drags the real mouse over the start of a paragraph, like a person selecting text. */
async function dragOver(startsWith, chars) {
  const box = await textBox(startsWith, chars);
  await b.performActions([
    {
      type: "pointer",
      id: "mouse",
      parameters: { pointerType: "mouse" },
      actions: [
        { type: "pointerMove", x: Math.round(box.x + 1), y: Math.round(box.y), origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pointerMove", x: Math.round(box.x + box.w / 2), y: Math.round(box.y), origin: "viewport", duration: 100 },
        { type: "pointerMove", x: Math.round(box.x + box.w - 1), y: Math.round(box.y), origin: "viewport", duration: 100 },
        { type: "pointerUp", button: 0 },
      ],
    },
  ]);
  await b.releaseActions();
}

/** Clicks the real mouse on the start of a paragraph. */
async function clickOn(startsWith) {
  const box = await textBox(startsWith, 10);
  await b.performActions([
    {
      type: "pointer",
      id: "mouse",
      parameters: { pointerType: "mouse" },
      actions: [
        { type: "pointerMove", x: Math.round(box.x + box.w / 2), y: Math.round(box.y), origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
    },
  ]);
  await b.releaseActions();
}

const drawnIds = async () => ((await b.execute(() => document.querySelector(".book-view")?.dataset.drawn)) ?? "").split(" ").filter(Boolean);

/** Highlight notes on disk, with a few frontmatter fields. */
const highlightNotes = () =>
  readdirSync(join(vault, "notes"))
    .filter((f) => f.endsWith(".md"))
    .map((name) => {
      const text = readFileSync(join(vault, "notes", name), "utf8");
      const field = (k) => text.match(new RegExp(`\\n${k}: (.*)\\n`))?.[1];
      return { name, text, id: field("id"), color: field("color"), location: field("location"), quote: field("quote") };
    });

async function addBooks(files) {
  const input = await b.$('input[type="file"]');
  // WebDriver uploads one path per call on a multiple file input.
  for (const f of files) await input.addValue(join(FIXTURES, f));
}

async function openBook(title) {
  await (await b.$(`//button[contains(@class,"book")][.//span[contains(@class,"title")][text()="${title}"]]`)).click();
  await waitFor(async () => (await text(".reader-title")) && !(await (await b.$(".reader-status")).isExisting()), {
    message: `reader for ${title}`,
    timeout: 30000,
  });
  await b.pause(600);
}

async function backToLibrary() {
  await (await b.$("button=← Library")).click();
  await (await b.$(".library")).waitForExist({ timeout: 15000 });
}

let ai; // stand-in AI server (milestone 6)
let engine; // stand-in search engine (Search internet)
let dictionary; // stand-in Wiktionary (Look up)
before(async () => {
  ai = await startMockAI();
  engine = await startFakeSearch();
  dictionary = await startFakeDictionary();
  h = await startHarness();
  b = await h.launch();
});

// Stopped in after() too: if a sync step fails, a running server would keep
// the test process alive.
let sync;

let web; // a stand-in website (v3 read later)

after(async () => {
  await sync?.stop().catch(() => {});
  await web?.close();
  await ai?.close();
  await engine?.close();
  await dictionary?.close();
  await b?.deleteSession().catch(() => {});
  await h?.stop();
});

// Take a screenshot of whatever is on screen when a test fails.
let current = "";
const step = (name, fn) =>
  test(name, async () => {
    current = name;
    try {
      await fn();
    } catch (e) {
      await h.screenshot(join(SHOTS, `${name.replace(/[^\w]+/g, "-")}.png`));
      throw e;
    }
  });

describe("desktop app", { timeout: 780000 }, () => {
  step("D1 launches and shows the welcome screen", async () => {
    await (await b.$("button=Open vault folder…")).waitForExist({ timeout: 20000 });
    assert.equal(await text("h1"), "AppReader");
    // Browser-storage option is for the web version only.
    assert.equal(await (await b.$("button=Try it in browser storage")).isExisting(), false);
    // Search uses a small built-in embedder instead of downloading the real model.
    await b.execute(() => {
      localStorage.setItem("appreader.embedder", "hash");
      location.reload();
    });
    await (await b.$("button=Open vault folder…")).waitForExist({ timeout: 20000 });
  });

  step("D2 opens an empty folder through the real folder dialog and creates the vault", async () => {
    await (await b.$("button=Open vault folder…")).click();
    await h.pickFolderInDialog(vault);
    await waitFor(async () => (await text(".error")) ?? (await text(".empty h2")), { message: "library or error" }).then((t) =>
      assert.equal(t, "Your library is empty"),
    );
    for (const p of ["documents", "books", "notes", ".appreader/vault.json"]) assert.ok(existsSync(join(vault, p)), `${p} exists`);
    assert.match(await text(".vault-name"), /appreader vault/);
  });

  step("D3 adds an EPUB, a PDF and a scripted EPUB, reading their metadata and covers", async () => {
    await addBooks(["maps-book.epub", "systems.pdf", "scripted.epub"]);
    const want = ["Maps and Territories", "Scripted Book", "Thinking Test PDF"];
    await waitFor(async () => JSON.stringify(await texts(".meta .title")) === JSON.stringify(want), {
      message: `titles ${want}`,
      timeout: 30000,
    }).catch(async (e) => assert.fail(`${e.message}; got ${JSON.stringify(await texts(".meta .title"))}`));
    assert.deepEqual((await texts(".meta .author")).slice(0, 2), ["A. Test Author", "A. Test Author"]);
    assert.deepEqual(readdirSync(join(vault, "documents")).sort(), ["maps-book.epub", "scripted.epub", "systems.pdf"]);

    const note = readNote(noteWithTitle("Maps and Territories"));
    assert.match(note, /^---\nid: d_[0-9a-z]{10}\ntype: document\nformat: epub\n/);
    assert.match(note, /author: A\. Test Author/);
    assert.match(note, /source: documents\/maps-book\.epub/);
    assert.match(note, /\n# Maps and Territories\n/);
    assert.equal(readdirSync(join(vault, ".appreader/covers")).length, 3);
  });

  step("D4 opens an EPUB in the reader and turns pages", async () => {
    await openBook("Maps and Territories");
    assert.match(await text(".reader-title"), /Maps and Territories · Chapter 1: The Map/);
    const frame = await bookFrameInfo();
    assert.ok(frame.frames > 0, "book frame rendered");
    assert.match(frame.text, /The map is not the territory/);
    const before = await text(".percent");
    await b.keys("ArrowRight");
    await b.pause(600);
    await b.keys("ArrowRight");
    await waitFor(async () => (await text(".percent")) !== before, { message: "position to change" });
    await h.screenshot(join(SHOTS, "D4-reader.png"));
  });

  step("D4b the real mouse wheel turns pages forward and back, one page per notch", async () => {
    const at = () => b.execute(() => document.querySelector("foliate-view").lastLocation?.fraction ?? null);
    const view = await b.execute(() => { const r = document.querySelector(".book-view").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
    const wheel = async (deltaY) => {
      await b.performActions([
        {
          type: "wheel",
          id: "wheel",
          actions: [{ type: "scroll", x: Math.round(view.x + view.w / 2), y: Math.round(view.y + view.h / 2), deltaX: 0, deltaY, origin: "viewport" }],
        },
      ]);
      await b.releaseActions();
    };
    const start = await at();
    await wheel(120);
    await waitFor(async () => (await at()) > start, { message: "wheel down to turn forward" });
    const forward = await at();
    await b.pause(500);
    await wheel(-120);
    await waitFor(async () => (await at()) < forward, { message: "wheel up to turn back" });
  });

  step("D5 contents panel jumps to a chapter", async () => {
    await (await b.$("button=Contents")).click();
    assert.deepEqual(await texts(".toc li button"), ["Chapter 1: The Map", "Chapter 2: Abstraction", "Chương 3: Bản đồ và lãnh thổ"]);
    // The book may still be settling after opening; click again rather than wait out the timeout.
    for (let attempt = 0; ; attempt++) {
      if ((await texts(".toc li button")).length === 0) await (await b.$("button=Contents")).click();
      await (await b.$("button=Chương 3: Bản đồ và lãnh thổ")).click();
      try {
        await waitFor(async () => /Chương 3/.test(await text(".reader-title")), { message: "chapter 3", timeout: 5000 });
        break;
      } catch (e) {
        if (attempt === 2) throw e;
      }
    }
    assert.match((await bookFrameInfo()).text, /Bản đồ không phải là lãnh thổ/);
  });

  step("D6 selecting text shows the toolbar, and Copy puts the text and source on the clipboard", async () => {
    await dragOver("Bản đồ không phải", 30);
    await waitFor(async () => (await texts(".sel-toolbar")).length === 1, { message: "selection toolbar", timeout: 5000 });
    assert.deepEqual(await texts(".sel-toolbar > button"), ["✦ Ask", "Look up", "Search", "Web", "Copy"]);
    await h.screenshot(join(SHOTS, "D6-selection.png"));
    await (await b.$(".sel-toolbar").$("button=Copy")).click();
    await waitFor(async () => (await text(".toast")) === "Copied with source", { message: "copied toast" });
    assert.equal(await (await b.$(".sel-toolbar")).isExisting(), false);
  });

  step("D7 going back saves the reading position in the book note", async () => {
    await b.pause(1800); // position is saved 1.5 s after the last page change
    await backToLibrary();
    const note = readNote(noteWithTitle("Maps and Territories"));
    assert.match(note, /\nposition: epubcfi\(/);
    assert.match(note, /\nprogress: (0\.\d+|1)\n/);
    assert.match(note, /\nread_at: "?\d{4}-\d\d-\d\dT/, "the time you last read is saved, for sync");
  });

  step("D8 opens a PDF, one page centred, and turns pages", async () => {
    await openBook("Thinking Test PDF");
    const frame = await bookFrameInfo();
    assert.ok(frame.hasCanvas, "PDF page drawn");
    assert.match(frame.text, /Systems thinking/);
    assert.equal((await texts(".reader-tools button:not(.more-toggle)")).at(-2), "Fit width");
    const before = await text(".percent");
    await b.keys("ArrowRight");
    await waitFor(async () => (await text(".percent")) !== before, { message: "PDF page turn" });
    await h.screenshot(join(SHOTS, "D8-pdf.png"));
    await backToLibrary();
  });

  step("D9 a script inside a book does not run", async () => {
    await openBook("Scripted Book");
    assert.match((await bookFrameInfo()).text, /The map is not the territory/);
    const result = await b.execute(() => ({ pwned: Boolean(window.__pwned), title: document.title }));
    assert.deepEqual(result, { pwned: false, title: "AppReader" });
    await backToLibrary();
  });

  step("D10 a book copied into documents/ by hand shows up with its metadata", async () => {
    // Keep the app's warnings, to explain a failure.
    await b.execute(() => {
      window.__warns = [];
      for (const level of ["warn", "error"]) {
        const orig = console[level].bind(console);
        console[level] = (...a) => {
          window.__warns.push(a.map((x) => (x instanceof Error ? `${x.name}: ${x.message}\n${x.stack}` : String(x))).join(" "));
          orig(...a);
        };
      }
    });
    cpSync(join(FIXTURES, "maps-book.epub"), join(vault, "documents", "copied in.epub"));
    await openBook("Scripted Book");
    await backToLibrary(); // the library rescans when shown
    await waitFor(async () => (await texts(".meta .title")).filter((t) => t === "Maps and Territories").length === 2, {
      message: "copied book in library",
    }).catch(async (e) => {
      const notes = bookNotes().map((f) => readNote(f).match(/\ntitle: (.*)\n/)?.[1] + " <- " + readNote(f).match(/\nsource: (.*)\n/)?.[1]);
      throw new Error(`${e.message}\nlibrary: ${JSON.stringify(await texts(".meta .title"))}\nbook notes: ${notes.join("; ")}\napp warnings:\n${(await b.execute(() => window.__warns)).join("\n")}`);
    });
    assert.ok(bookNotes().some((f) => readNote(f).includes("source: documents/copied in.epub")));
  });

  step("D11 after restarting the app, the vault and reading position come back without asking again", async () => {
    // Leave one copy of the book, so we know which one we read.
    const copied = bookNotes().find((f) => readNote(f).includes("source: documents/copied in.epub"));
    rmSync(join(vault, "books", copied));
    rmSync(join(vault, "documents", "copied in.epub"));
    assert.match(readNote(noteWithTitle("Maps and Territories")), /\nposition: epubcfi\(/);

    await b.deleteSession();
    b = await h.launch();
    await waitFor(async () => (await texts(".meta .title")).length === 3, { message: "library after restart", timeout: 20000 });
    assert.equal(await (await b.$("button=Open vault folder…")).isExisting(), false);
    await openBook("Maps and Territories");
    assert.match(await text(".reader-title"), /Chương 3/); // where we left off in D5–D7
    assert.match((await bookFrameInfo()).text, /Bản đồ không phải là lãnh thổ/);
    await backToLibrary();
  });

  step("D12 highlighting with a key writes a note file and draws the highlight", async () => {
    await openBook("Maps and Territories");
    assert.match(await text(".reader-title"), /Chương 3/);
    await dragOver("Bản đồ không phải", 30);
    await waitFor(async () => (await texts(".sel-toolbar")).length === 1, { message: "selection toolbar", timeout: 5000 });
    await b.keys("2"); // green
    const [note] = await waitFor(() => (highlightNotes().length === 1 ? highlightNotes() : null), { message: "highlight note" });
    assert.match(note.name, /^\d{4}-\d{2}-\d{2} Bản đồ không phải là lãnh thổ\.md$/);
    assert.equal(note.color, "green");
    assert.equal(note.quote, "Bản đồ không phải là lãnh thổ.");
    assert.match(note.text, /\ntype: highlight\n/);
    assert.match(note.text, /\n---\n\n> Bản đồ không phải là lãnh thổ\.\n$/);
    await waitFor(async () => (await drawnIds()).includes(note.id), { message: "highlight drawn" });
    await waitFor(() => readNote(noteWithTitle("Maps and Territories")).includes(`![[${note.name.slice(0, -3)}]]`), {
      message: "embed in book note",
    });
    await h.screenshot(join(SHOTS, "D12-highlight.png"));
  });

  step("D13 clicking the highlight opens its card; thoughts and colour go into the note file", async () => {
    await clickOn("Bản đồ không phải");
    // A click that lands while the reader is still re-drawing is lost now and then: click once more.
    const card = () => waitFor(async () => (await texts(".hl-card")).length === 1, { message: "highlight card", timeout: 6000 });
    await card().catch(async () => {
      await clickOn("Bản đồ không phải");
      await card();
    });
    const area = await b.$(".hl-card textarea");
    await area.addValue("Models are lossy.");
    assert.equal(await b.execute(() => document.querySelector(".hl-card textarea").value), "Models are lossy.");
    await (await b.$('.hl-card button[aria-label="Colour blue"]')).click();
    await b.keys("Escape");
    await waitFor(
      () => {
        const [n] = highlightNotes();
        return n.color === "blue" && n.text.endsWith("> Bản đồ không phải là lãnh thổ.\n\nModels are lossy.\n");
      },
      { message: "note updated", timeout: 8000 },
    ).catch(() => assert.fail(highlightNotes()[0].text));
    await backToLibrary();
  });

  step("D14 after restarting the app, the highlight is drawn again", async () => {
    const [note] = highlightNotes();
    await b.deleteSession();
    b = await h.launch();
    await waitFor(async () => (await texts(".meta .title")).length === 3, { message: "library after restart", timeout: 20000 });
    await openBook("Maps and Territories");
    await waitFor(async () => (await drawnIds()).includes(note.id), { message: "highlight drawn after restart" });
    assert.deepEqual(await texts(".reader-tools button:not(.more-toggle)"), ["✦ Ask", "Highlights (1)", "Contents", "A−", "A+", "Aa"]);
    await backToLibrary();
  });

  step("D15 a new edition of the book: the highlight is found again; deleting asks first and removes the note", async () => {
    const [before] = highlightNotes();
    cpSync(join(FIXTURES, "maps-book-revised.epub"), join(vault, "documents", "maps-book.epub"));
    await openBook("Maps and Territories");
    await waitFor(async () => (await drawnIds()).includes(before.id), { message: "highlight found again" });
    const [after] = highlightNotes();
    assert.notEqual(after.location, before.location);
    assert.match(after.text, /Models are lossy\./);

    await clickOn("Bản đồ không phải");
    await waitFor(async () => (await texts(".hl-card")).length === 1, { message: "highlight card" });
    await (await b.$(".hl-card").$("button=Delete")).click();
    await waitFor(async () => (await text(".hl-confirm")) === "Delete this highlight and your note?", { message: "confirm" });
    assert.equal(highlightNotes().length, 1);
    await (await b.$(".hl-card").$("button.danger=Delete")).click();
    await waitFor(() => highlightNotes().length === 0, { message: "note deleted" });
    await waitFor(() => !readNote(noteWithTitle("Maps and Territories")).includes("![["), { message: "embed removed" });
    await waitFor(async () => (await drawnIds()).length === 0, { message: "highlight erased" });
    await backToLibrary();
  });

  // ── Search (milestone 4) ──────────────────────────────────────────────

  const indexReady = () =>
    waitFor(
      () =>
        b.execute(() => {
          const s = window.__appreaderSearch?.indexer.status;
          return !!s && s.state === "idle" && s.chunks > 0 && s.embedded === s.chunks;
        }),
      { message: "index ready", timeout: 30000 },
    );

  async function search(q) {
    const box = await b.$('input[aria-label="Search your books and notes"]');
    await box.waitForExist({ timeout: 10000 });
    await box.setValue(q);
    await waitFor(() => b.execute((query) => document.querySelector(".companion .results")?.dataset.query === query, q), {
      message: `results for ${q}`,
      timeout: 15000,
    });
    return texts(".companion .result .result-title");
  }

  step("D16 search finds a passage across accents, jumps there, and Back returns", async () => {
    await openBook("Maps and Territories");
    await indexReady();
    assert.match(await text(".reader-title"), /Chapter|Chương/);
    const startTitle = await text(".reader-title");
    await b.keys(["Control", "k"]);
    await (await b.$(".companion")).waitForExist({ timeout: 5000 });
    const titles = await search("ban do lanh tho");
    // (Scripted Book has the same text, so either may rank first.)
    assert.match(titles[0], /^(Maps and Territories|Scripted Book) · Chương 3/);
    const i = titles.findIndex((t) => t.startsWith("Maps and Territories · Chương 3"));
    assert.ok(i >= 0, `titles: ${titles}`);
    await (await b.$$(".companion .result"))[i].click();
    await waitFor(async () => /Chương 3/.test(await text(".reader-title")), { message: "jumped to Chương 3" });
    await (await b.$("button=← Back to where I was")).click();
    await waitFor(async () => (await text(".reader-title")) === startTitle, { message: "back where I was" });
  });

  step("D17 a note saved by another app (e.g. Obsidian) is found after the window gets focus", async () => {
    writeFileSync(join(vault, "notes", "Cartography idea.md"), "# Cartography idea\n\nEvery atlas leaves something out: zebrafish migrations.\n");
    await b.execute(() => window.dispatchEvent(new Event("focus")));
    await indexReady();
    // Re-reading the changed note can finish just after the index looks ready,
    // so search again (alternating words) until it shows up.
    let titles = [];
    for (let i = 0; i < 8 && titles[0] !== "Cartography idea"; i++) {
      titles = await search(i % 2 ? "zebrafish migrations" : "zebrafish").catch(() => []);
      if (titles[0] !== "Cartography idea") await b.pause(500);
    }
    assert.equal(titles[0], "Cartography idea");
    const note = (await b.$$(".companion .result"))[0];
    await note.click();
    await waitFor(async () => /notes\/Cartography idea\.md/.test((await text(".companion .result-path")) ?? ""), { message: "note expanded" });
  });

  step("D18 a result from another book opens that book", async () => {
    const titles = await search("feedback loops");
    const index = await b.execute(() => {
      const ix = window.__appreaderSearch?.indexer;
      return JSON.stringify({ status: ix?.status, sources: ix?.index.sourceIds() });
    });
    assert.ok(titles.some((t) => t.startsWith("Thinking Test PDF")), `titles: ${titles}; index: ${index}`);
    await (await b.$$('//button[contains(@class,"result")][.//span[starts-with(text(),"Thinking Test PDF")]]'))[0].click();
    await waitFor(async () => (await text(".reader-title"))?.includes("Thinking Test PDF"), { message: "PDF opened", timeout: 20000 });
    await b.keys(["Control", "\\"]);
    await (await b.$(".companion")).waitForExist({ reverse: true, timeout: 5000 });
    await backToLibrary();
  });

  // ── Related list (milestone 5) ────────────────────────────────────────

  const relatedTitles = () => texts(".related-item .result-title");
  const linkedTitles = () => texts(".related-item.linked .result-title");
  const mapNote = () => highlightNotes().find((n) => n.quote === "Bản đồ không phải là lãnh thổ.");
  const relatedSection = (t) => (t.match(/\n## Related\n\n([\s\S]*?)(\n## |\s*$)/)?.[1] ?? "").trim();

  step("D19 highlighting shows related notes beside the book", async () => {
    writeFileSync(join(vault, "notes", "Map and territory.md"), "# Map and territory\n\nBản đồ không phải là lãnh thổ: a map is a model, never the territory.\n");
    writeFileSync(join(vault, "notes", "Cooking.md"), "# Cooking\n\nBoil the pasta for ten minutes.\n");
    await openBook("Maps and Territories");
    await b.execute(() => window.dispatchEvent(new Event("focus")));
    await indexReady();
    await (await b.$("button=Contents")).click();
    await (await b.$("//aside[contains(@class,'toc')]//button[starts-with(normalize-space(),'Chương 3')]")).click();
    await b.pause(800);
    await dragOver("Bản đồ không phải", 30);
    await waitFor(async () => (await texts(".sel-toolbar")).length === 1, { message: "selection toolbar", timeout: 5000 });
    await b.keys("h");
    await waitFor(async () => (await texts(".related-quote"))[0]?.includes("Bản đồ không phải"), { message: "Related list", timeout: 10000 });
    await waitFor(async () => (await relatedTitles()).includes("Map and territory"), { message: "related note", timeout: 15000 });
    assert.ok(!(await relatedTitles()).includes("Cooking"));
  });

  step("D20 clicking a related note writes the link into the highlight's note file; clicking again removes it", async () => {
    await (await b.$('//button[contains(@class,"related-item")][.//span[text()="Map and territory"]]')).click();
    await waitFor(() => relatedSection(mapNote()?.text ?? "") === "- [[Map and territory]]", { message: "link written" });
    await waitFor(async () => (await linkedTitles()).join() === "Map and territory", { message: "shown as linked" });
    await (await b.$('//button[contains(@class,"related-item")][.//span[text()="Map and territory"]]')).click();
    await waitFor(() => !/## Related/.test(mapNote()?.text ?? "## Related"), { message: "link removed" });
    await (await b.$('//button[contains(@class,"related-item")][.//span[text()="Map and territory"]]')).click();
    await waitFor(() => relatedSection(mapNote()?.text ?? "") === "- [[Map and territory]]", { message: "linked again" });
  });

  step("D21 finding a note by name links it too, and the links come back after a restart", async () => {
    const find = await b.$('input[aria-label="Find a note to link"]');
    await find.setValue("pasta");
    await waitFor(async () => (await relatedTitles())[0] === "Cooking", { message: "found Cooking", timeout: 10000 });
    await (await b.$('//button[contains(@class,"related-item")][.//span[text()="Cooking"]]')).click();
    await waitFor(() => relatedSection(mapNote()?.text ?? "") === "- [[Map and territory]]\n- [[Cooking]]", { message: "second link" });

    await b.deleteSession();
    b = await h.launch();
    await waitFor(async () => (await texts(".reader-title")).length === 1 || (await texts(".library")).length === 1, { message: "app back", timeout: 30000 });
    if ((await texts(".reader-title")).length === 0) await openBook("Maps and Territories");
    await waitFor(async () => (await drawnIds()).includes(mapNote().id), { message: "highlight drawn", timeout: 20000 });
    await clickOn("Bản đồ không phải");
    await waitFor(async () => (await texts(".hl-card")).length === 1, { message: "card" });
    if ((await texts(".related-quote")).length === 0) await (await b.$(".hl-card").$("button*=Related")).click();
    await waitFor(async () => (await linkedTitles()).join() === "Map and territory,Cooking", { message: "links back", timeout: 15000 });
    await b.keys(["Escape"]);
    await backToLibrary();
  });

  const askBox = () => b.$('input[aria-label="Search your books and notes"]');
  const answered = (n) =>
    waitFor(async () => (await texts(".exchange.done, .exchange.error")).length >= n, { message: `${n} answer(s)`, timeout: 20000 });
  const sentText = () => {
    const m = ai.requests.at(-1).body.messages.at(-1);
    return typeof m.content === "string" ? m.content : m.content.map((x) => x.text).join("");
  };

  step("D22 asking a question opens AI settings; after saving, the answer streams in with citations", async () => {
    await openBook("Maps and Territories");
    await clickOn("Bản đồ không phải");
    await waitFor(async () => (await texts(".related-quote")).length === 1, { message: "Related for the highlight", timeout: 10000 });
    await b.keys(["Escape"]);
    await (await askBox()).setValue("Bản đồ khác lãnh thổ thế nào?");
    await b.keys("Enter");
    await (await b.$(".ai-settings")).waitForExist({ timeout: 5000 });
    await (await b.$(".ai-settings select")).selectByAttribute("value", "anthropic");
    await (await b.$('.ai-settings input[type="password"]')).setValue("desktop-key");
    await (await b.$("//form[contains(@class,'ai-settings')]//label[contains(.,'Server address')]//input")).setValue(ai.url);
    await (await b.$(".ai-settings").$("button=Save")).click();
    await answered(1);
    const req = ai.requests.at(-1);
    assert.equal(req.path, "/v1/messages");
    assert.ok(req.headers["x-api-key"] === "desktop-key" || req.headers.authorization === "Bearer desktop-key");
    assert.match(sentText(), /<source n="1" title="[^"]+">/);
    assert.match((await texts(".exchange .ask-a"))[0], /^You asked: Bản đồ khác lãnh thổ thế nào\?/);
    assert.ok((await texts(".exchange .cite")).length >= 1, "citations");
    await (await b.$$(".exchange .cite"))[0].click();
    await (await b.$(".cite-preview")).waitForExist({ timeout: 5000 });
    assert.ok((await text(".cite-preview .result-title")).length > 0);
    await (await b.$(".cite-preview").$("button=Close")).click();
  });

  step("D23 Save to note writes the exchange into the highlight's note file; the key is not in the vault", async () => {
    await (await b.$(".exchange").$("button=Save to note")).click();
    await waitFor(async () => (await texts(".ask-saved")).some((t) => t.includes("this highlight’s note")), { message: "saved" });
    const text = mapNote().text;
    assert.match(text, /\n## Discussion\n\n- \*\*me\*\* \(\d{4}-\d\d-\d\d\): Bản đồ khác lãnh thổ thế nào\?\n- \*\*ai\*\* \(\d{4}-\d\d-\d\d\): You asked:/);
    assert.match(text, /## Related\n\n- \[\[Map and territory\]\]\n- \[\[Cooking\]\]/, "links kept");
    const files = (dir) => readdirSync(join(vault, dir)).filter((f) => /\.(md|json)$/.test(f));
    for (const dir of ["books", "notes", ".appreader"]) for (const f of files(dir)) assert.doesNotMatch(readFileSync(join(vault, dir, f), "utf8"), /desktop-key/, `${dir}/${f}`);
  });

  step("D24 after restarting, the AI settings are kept: asking works straight away", async () => {
    await b.deleteSession();
    b = await h.launch();
    await waitFor(async () => (await texts(".reader-title")).length === 1 || (await texts(".library")).length === 1, { message: "app back", timeout: 30000 });
    if ((await texts(".reader-title")).length === 0) await openBook("Maps and Territories");
    await b.keys(["Control", "k"]);
    await (await askBox()).waitForExist({ timeout: 5000 });
    const before = ai.requests.length;
    await (await askBox()).setValue("Why does every map leave things out?");
    await b.keys("Enter");
    await answered(1);
    assert.equal(ai.requests.length, before + 1);
    assert.equal((await texts(".ai-settings")).length, 0, "no settings form");
    await b.keys(["Control", "\\"]);
    await backToLibrary();
  });

  step("D25 Ask AI with web answers with web citations, and saving keeps them as links", async () => {
    await openBook("Maps and Territories");
    await b.keys(["Control", "k"]);
    await (await askBox()).setValue("How do maps compare to real land");
    await (await b.$("button[aria-label='Ask AI with web']")).click();
    const lastDone = () => b.execute(() => [...document.querySelectorAll(".exchange")].at(-1)?.matches(".exchange.done:has(.ask-web-tag)") ?? false);
    await waitFor(lastDone, { message: "web answer", timeout: 20000 });
    // The new answer is scrolled into view.
    assert.ok(await b.execute(() => { const t = document.querySelector(".ask-thread"); const x = [...document.querySelectorAll(".exchange")].at(-1); return x.getBoundingClientRect().top < t.getBoundingClientRect().bottom && x.getBoundingClientRect().top >= t.getBoundingClientRect().top - 1; }), "answer in view");
    const req = ai.requests.at(-1);
    assert.deepEqual(req.body.tools, [{ type: "web_search_20260318", name: "web_search", max_uses: 5 }]);
    const webCite = (await b.$$(".exchange .cite")).at(-1);
    await webCite.click();
    await waitFor(async () => (await texts(".cite-preview .cite-url"))[0] === "https://atlas.example.com/scale", { message: "web preview" });
    await (await b.$(".cite-preview").$("button=Close")).click();
    await (await b.$$(".exchange")).at(-1).$("button=Save to note").then((e) => e.click());
    await waitFor(() => /\[Why every map is a model\]\(https:\/\/maps\.example\.org\/models\)/.test(readNote(noteWithTitle("Maps and Territories"))), { message: "saved with links" });
    await b.keys(["Control", "\\"]);
    await backToLibrary();
  });

  // ── Search internet: a real browser view in the panel (no AI) ───────────

  /** The built-in browser view, as the app's Rust side sees it. */
  const webState = () => b.execute(() => window.__TAURI_INTERNALS__.invoke("web_state"));
  const webArea = () => b.execute(() => { const r = document.querySelector(".web-view")?.getBoundingClientRect(); return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null; });
  const reportsFor = (path) => engine.reports.filter((r) => r.page === path).map((r) => r.result);
  async function viewOverArea() {
    await waitFor(async () => {
      const [st, area] = [await webState(), await webArea()];
      return st?.visible && area && ["x", "y", "width", "height"].every((k) => Math.abs(st[k] - area[k]) <= 2);
    }, { message: "browser view placed over the panel" });
  }

  step("D26 Search internet shows the search page in a browser view in the panel; the page can't reach the app", async () => {
    await openBook("Maps and Territories");
    // A custom engine, so the test doesn't depend on Google.
    await b.execute((u) => localStorage.setItem("appreader.webSearch", JSON.stringify({ engine: "custom", custom: `${u}/search?q=%s`, searxng: "" })), engine.url);
    await b.keys(["Control", "k"]);
    await (await askBox()).setValue("entropy and maps");
    await (await b.$("button[aria-label='Search internet']")).click();
    await waitFor(() => engine.searches().includes("entropy and maps"), { message: "search page requested" });
    await viewOverArea();
    assert.equal((await webState()).url, `${engine.url}/search?q=entropy%20and%20maps`);
    await waitFor(async () => /\/search\?q=entropy/.test(await text(".web-address")), { message: "address shown" });
    assert.match(await text(".reader-title"), /^Maps and Territories/, "the book stays open");
    await h.screenshot(join(SHOTS, "search-internet.png"));
    // The page probes the app's commands and files, and must be refused.
    await waitFor(() => reportsFor("/search").length > 0, { message: "probe report" });
    for (const r of reportsFor("/search")) assert.doesNotMatch(r, /^allowed/, `web page reached the app: ${r}`);
  });

  step("D27 typing an address, Back, and links that open a new tab all stay in the panel", async () => {
    const bar = await b.$(".web-query");
    await bar.setValue(`${engine.url}/page/1`);
    await b.keys("Enter");
    await waitFor(async () => (await webState()).url.endsWith("/page/1"), { message: "page 1" });
    await waitFor(async () => (await text(".web-address"))?.endsWith("/page/1"), { message: "address follows" });
    await (await b.$('button[aria-label="Back"]')).click();
    await waitFor(async () => (await webState()).url.includes("/search?q="), { message: "back to results" });
    await (await b.$('button[aria-label="Forward"]')).click();
    await waitFor(async () => (await webState()).url.endsWith("/page/1"), { message: "forward again" });
    await waitFor(() => reportsFor("/page/1").length > 0, { message: "probe report on page 1" });
    for (const r of engine.reports) assert.doesNotMatch(r.result, /^allowed/, `web page reached the app: ${r.result}`);
  });

  step("D28 the view follows the panel: hidden for chat, back for Web on a selection, hidden when the panel closes", async () => {
    await (await b.$("button=← Chat")).click();
    await waitFor(async () => (await webState()).visible === false, { message: "hidden on chat" });
    await (await askBox()).waitForExist({ timeout: 5000 });
    await dragOver("Bản đồ không phải", 30);
    await waitFor(async () => (await texts(".sel-toolbar")).length === 1, { message: "selection toolbar", timeout: 5000 });
    await (await b.$(".sel-toolbar").$("button=Web")).click();
    await viewOverArea();
    const q = await b.execute(() => document.querySelector(".web-query").value);
    assert.match(q, /^Bản đồ không phải/);
    await waitFor(() => engine.searches().includes(q), { message: "searched the selection" });
    await b.setWindowSize(1100, 760);
    await viewOverArea();
    await b.keys(["Control", "\\"]);
    await waitFor(async () => (await webState()).visible === false, { message: "hidden with the panel" });
  });

  step("D29 the engine can be changed (SearXNG); the view hides while the settings are open", async () => {
    await b.keys(["Control", "k"]);
    await (await askBox()).setValue("territory");
    await (await b.$("button[aria-label='Search internet']")).click();
    await viewOverArea();
    await (await b.$('button[aria-label="Search engine"]')).click();
    await waitFor(async () => (await webState()).visible === false, { message: "hidden for settings" });
    await (await b.$(".web-settings select")).selectByAttribute("value", "searxng");
    await (await b.$('.web-settings input[type="url"]')).setValue(engine.url);
    await (await b.$(".web-settings").$("button=Save")).click();
    await viewOverArea();
    await waitFor(async () => (await webState()).url === `${engine.url}/search?q=territory`, { message: "SearXNG search" });
    await b.keys(["Control", "\\"]);
    await backToLibrary();
    assert.equal((await webState()).visible, false);
  });

  // ── Reading settings (Aa) ──────────────────────────────────────────────

  const bookText = () =>
    b.execute(() => {
      const docs = document.querySelector("foliate-view").renderer.getContents().map((c) => c.doc);
      const doc = docs.find((d) => d?.body?.textContent.includes("Khi đọc sách"));
      const p = doc && [...doc.querySelectorAll("p")].find((el) => el.textContent.startsWith("Khi đọc sách"));
      if (!p) return null;
      const cs = doc.defaultView.getComputedStyle(p);
      return { color: cs.color, font: cs.fontFamily };
    });
  const flow = () => b.execute(() => document.querySelector("foliate-view").renderer.getAttribute("flow"));
  const theme = () => b.execute(() => document.documentElement.dataset.theme ?? null);
  const settingsButton = async (group, name) => (await b.$(`.reading-settings [aria-label="${group}"]`)).$(`button=${name}`);

  step("D30 Aa: Sepia, Serif and Scroll change the real app and the book", async () => {
    await openBook("Maps and Territories");
    await (await b.$('button[aria-label="Reading settings"]')).click();
    await (await b.$(".reading-settings")).waitForExist({ timeout: 5000 });
    await (await b.$('.reading-settings button[aria-label="Sepia"]')).click();
    assert.equal(await theme(), "sepia");
    await waitFor(async () => (await bookText())?.color === "rgb(74, 58, 42)", { message: "sepia book text" });
    await (await settingsButton("Font", "Serif")).click();
    await waitFor(async () => /Georgia/.test((await bookText())?.font ?? ""), { message: "serif font" });
    await (await settingsButton("Layout", "Scroll")).click();
    await waitFor(async () => (await flow()) === "scrolled", { message: "scrolled" });
    await b.keys("Escape");
    await (await b.$(".reading-settings")).waitForExist({ reverse: true, timeout: 5000 });
    await b.pause(500);
    await h.screenshot(join(SHOTS, "reading-sepia-scroll.png"));
    await (await b.$('button[aria-label="Reading settings"]')).click();
    await (await b.$('.reading-settings button[aria-label="Dark"]')).click();
    await waitFor(async () => (await bookText())?.color === "rgb(223, 227, 234)", { message: "dark book text" });
    await b.keys("Escape");
    await b.pause(500);
    await h.screenshot(join(SHOTS, "reading-dark.png"));
  });

  step("D31 reading settings are kept after restarting; Reset to defaults restores them", async () => {
    await b.deleteSession();
    b = await h.launch();
    await waitFor(async () => (await texts(".reader-title")).length === 1 || (await texts(".library")).length === 1, { message: "app back", timeout: 30000 });
    assert.equal(await theme(), "dark");
    if ((await texts(".reader-title")).length === 0) await openBook("Maps and Territories");
    await waitFor(async () => (await flow()) === "scrolled", { message: "still scrolling" });
    await waitFor(async () => (await bookText())?.color === "rgb(223, 227, 234)", { message: "dark after restart" });
    await (await b.$('button[aria-label="Reading settings"]')).click();
    await (await b.$(".reading-settings").$("button=Reset to defaults")).click();
    assert.equal(await theme(), null);
    await waitFor(async () => (await flow()) === "paginated", { message: "pages again" });
    await waitFor(async () => !/Georgia/.test((await bookText())?.font ?? "Georgia"), { message: "book font again" });
    await b.keys("Escape");
    await backToLibrary();
  });

  // ── Footnotes and links in the book ───────────────────────────────────

  /** Clicks an element (CSS selector) inside the book page with the real mouse. */
  async function clickElement(selector) {
    const box = await b.execute((sel) => {
      const docs = document.querySelector("foliate-view").renderer.getContents().map((c) => c.doc);
      const el = docs.map((d) => d?.querySelector(sel)).find(Boolean);
      const r = el.getBoundingClientRect();
      const f = el.ownerDocument.defaultView.frameElement.getBoundingClientRect();
      const scale = f.width / el.ownerDocument.defaultView.innerWidth || 1;
      return { x: f.left + (r.left + r.width / 2) * scale, y: f.top + (r.top + r.height / 2) * scale };
    }, selector);
    await b.performActions([
      {
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", x: Math.round(box.x), y: Math.round(box.y), origin: "viewport" },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      },
    ]);
    await b.releaseActions();
  }

  step("D32 a footnote shows in a popup by its link; Go to note jumps there, and Back returns", async () => {
    await addBooks(["notes-book.epub"]);
    await waitFor(async () => (await texts(".meta .title")).includes("Notes and Links"), { message: "notes book added", timeout: 20000 });
    await openBook("Notes and Links");
    await clickElement("#ref2");
    await waitFor(async () => (await texts(".note-popup .note-popup-text"))[0] === "Footnote two: valleys guide roads.", { message: "footnote popup" });
    assert.equal(await text(".note-popup .kind"), "Footnote");
    await h.screenshot(join(SHOTS, "footnote-popup.png"));
    await b.keys("Escape");
    await waitFor(async () => (await texts(".note-popup")).length === 0, { message: "popup closed" });
    await clickElement("#ref1");
    await waitFor(async () => (await texts(".note-popup .kind"))[0] === "Endnote", { message: "endnote popup" });
    await (await b.$(".note-popup").$("button=Go to note")).click();
    await (await b.$(".back-chip")).waitForExist({ timeout: 10000 });
    await (await b.$(".back-chip")).click();
    await waitFor(async () => /Chapter 1: Notes/.test(await text(".reader-title")), { message: "back in chapter 1" });
  });

  step("D33 a link to another chapter jumps there, and Back returns", async () => {
    await clickElement("#to-ch2");
    await waitFor(async () => /Chapter 2: Far/.test(await text(".reader-title")), { message: "jumped to chapter 2" });
    await (await b.$(".back-chip")).click();
    await waitFor(async () => /Chapter 1: Notes/.test(await text(".reader-title")), { message: "back" });
  });

  step("D34 a web link in the book opens in the panel's browser view, not the system browser", async () => {
    // The click sometimes lands while the page is still settling after the
    // previous step; click again rather than wait out the whole timeout.
    const opened = async () => (await webState())?.visible && (await webState()).url.startsWith("https://example.org/maps");
    for (let attempt = 0; attempt < 3; attempt++) {
      await clickElement("#web");
      try {
        await waitFor(opened, { timeout: 5000, message: "web link in the panel" });
        break;
      } catch (e) {
        if (attempt === 2) throw e;
        await b.pause(500);
      }
    }
    await viewOverArea();
    assert.match(await text(".reader-title"), /Chapter 1: Notes/, "the book stays open");
    await b.keys(["Control", "\\"]);
    await backToLibrary();
  });

  // ── Time left, focus mode, typing into a new highlight ─────────────────

  step("D35 the footer shows the time left in the chapter", async () => {
    await openBook("Maps and Territories");
    await waitFor(async () => /(\d+ (h|min).* left in chapter|Less than a minute left in chapter)$/.test(await text(".time-left")), { message: "time left" });
    assert.match(await b.execute(() => document.querySelector(".time-left").title), /left in the book$/);
  });

  step("D36 focus mode: F hides the bars, Esc brings them back", async () => {
    const opacity = (sel) => b.execute((s) => Number(getComputedStyle(document.querySelector(s)).opacity), sel);
    await b.keys("f");
    await waitFor(() => b.execute(() => document.querySelector(".reader").classList.contains("focus")), { message: "focus on" });
    await b.pause(400);
    // The mouse may rest over a bar, which shows it; the footer is far from it.
    assert.equal(await opacity(".reader-foot"), 0);
    await h.screenshot(join(SHOTS, "focus-mode.png"));
    await b.keys("Escape");
    await waitFor(() => b.execute(() => !document.querySelector(".reader").classList.contains("focus")), { message: "focus off" });
  });

  step("D37 typing straight after highlighting writes into the new note file", async () => {
    await dragOver("Ghi chú tốt", 16);
    await waitFor(async () => (await texts(".sel-toolbar")).length === 1, { message: "selection toolbar", timeout: 5000 });
    // Straight after the key, before the highlight is saved. (No doubled letters: the
    // WebKit driver drops the second of two identical keys in a row, in any text box.)
    await b.keys("3");
    await b.keys("Links help notes grow.");
    await waitFor(() => b.execute(() => document.activeElement?.matches(".hl-card textarea")), { message: "note box focused" }).catch(async (e) => {
      const state = await b.execute(() => ({
        card: !!document.querySelector(".hl-card"),
        value: document.querySelector(".hl-card textarea")?.value,
        active: document.activeElement?.tagName + "." + document.activeElement?.className,
      }));
      await h.screenshot(join(SHOTS, "D37-fail.png"));
      throw new Error(`${e.message} ${JSON.stringify(state)} notes=${highlightNotes().map((n) => n.quote).join("|")}`);
    });
    assert.equal(await b.execute(() => document.querySelector(".hl-card textarea").value), "Links help notes grow.");
    await b.keys("Escape");
    const note = await waitFor(() => highlightNotes().find((n) => n.quote === "Ghi chú tốt luôn" && n.text.endsWith("\n> Ghi chú tốt luôn\n\nLinks help notes grow.\n")), {
      message: "typed text in the note file",
    }).catch(() => assert.fail(highlightNotes().map((n) => n.text).join("\n====\n")));
    assert.ok(note);
    await backToLibrary();
  });

  // ── Look up ───────────────────────────────────────────────────────────

  step("D38 Look up (L): meaning and translation by the word; More on Wiktionary opens in the panel", async () => {
    await b.execute((url) => localStorage.setItem("appreader.lookup", JSON.stringify({ dictionaryUrl: url, target: "fr" })), dictionary.url);
    await openBook("Maps and Territories");
    await dragOver("Bản đồ không phải", 6);
    await waitFor(async () => (await texts(".sel-toolbar")).length === 1, { message: "selection toolbar", timeout: 5000 });
    await b.keys("l");
    await waitFor(async () => (await texts(".lookup-entry li"))[0] === "a map", { message: "dictionary meaning" });
    await waitFor(async () => (await texts(".lookup-translation"))[0] === "(French) Bản đồ", { message: "translation" });
    assert.equal(await b.execute(() => window.__dictScript), null);
    await h.screenshot(join(SHOTS, "lookup.png"));
    await (await b.$(".lookup-popup").$("button=More on Wiktionary")).click();
    await waitFor(async () => (await webState())?.visible && (await webState()).url === `${dictionary.url}/wiki/B%E1%BA%A3n_%C4%91%E1%BB%93`, { message: "Wiktionary page in the panel" });
    assert.equal((await texts(".lookup-popup")).length, 0);
    await b.keys(["Control", "\\"]);
    await waitFor(async () => (await webState()).visible === false, { message: "panel hidden" });
    await backToLibrary();
  });

  step("D39 switches to an existing Obsidian vault and leaves Obsidian's files alone", async () => {
    const obsidian = mkdtempSync(join(tmpdir(), "obsidian-vault-"));
    mkdirSync(join(obsidian, ".obsidian"));
    writeFileSync(join(obsidian, ".obsidian", "app.json"), '{"theme":"obsidian"}\n');
    mkdirSync(join(obsidian, "notes"));
    writeFileSync(join(obsidian, "notes", "My idea.md"), "# My idea\n\nLinks to [[Other]].\n");
    mkdirSync(join(obsidian, "documents"));
    cpSync(join(FIXTURES, "systems.pdf"), join(obsidian, "documents", "systems.pdf"));

    await (await b.$("button=Switch vault")).click();
    await (await b.$("button=Open vault folder…")).click();
    await h.pickFolderInDialog(obsidian);
    await waitFor(async () => (await texts(".meta .title")).includes("Thinking Test PDF"), { message: "adopted PDF", timeout: 20000 });
    assert.equal(readFileSync(join(obsidian, ".obsidian", "app.json"), "utf8"), '{"theme":"obsidian"}\n');
    assert.equal(readFileSync(join(obsidian, "notes", "My idea.md"), "utf8"), "# My idea\n\nLinks to [[Other]].\n");
    assert.ok(existsSync(join(obsidian, ".appreader", "vault.json")));
  });

  // ── v2: sync ─────────────────────────────────────────────────────────
  const serverFile = (...p) => readFileSync(join(sync.vaultDir, ...p), "utf8");

  /** Fills a form field by its label (the WebKit driver drops repeated letters when typing). */
  const fill = (label, value) =>
    b.execute(
      (l, v) => {
        const lab = [...document.querySelectorAll(".sync-dialog label")].find((x) => x.textContent.startsWith(l));
        const input = lab.querySelector("input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      },
      label,
      value,
    );

  step("D40 connects to a sync server on the home network (plain http, not localhost) and uploads the vault", async () => {
    // A non-loopback address of this machine, like a NAS at http://192.168.1.10:8080.
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    assert.ok(lan, "no network address to test with");
    sync = await startSyncServer({ host: lan });
    await (await b.$(".sync-chip")).click();
    await (await b.$(".sync-dialog")).waitForExist();
    await fill("Server address", sync.url);
    await fill("Username", sync.username);
    await fill("Password", sync.password);
    await fill("This device", "Desktop test");
    await (await (await b.$(".sync-dialog")).$("button[type=submit]")).click();
    await waitFor(async () => (await b.execute(() => document.querySelector(".sync-chip")?.dataset.syncState)) === "ok", { message: "synced", timeout: 30000 });
    assert.match((await text(".sync-dialog .sync-connected")) ?? "", /Signed in as tester on http:\/\/[\d.]+:\d+ \(Desktop test\)/);
    await waitFor(() => existsSync(join(sync.vaultDir, "documents", "systems.pdf")), { message: "book uploaded" });
    assert.equal(serverFile("notes", "My idea.md"), "# My idea\n\nLinks to [[Other]].\n");
    assert.ok(!existsSync(join(sync.vaultDir, ".obsidian")), "Obsidian's settings are not synced");
    await b.keys(["Escape"]);
  });

  step("D41 a note from another device arrives in the vault folder; an edit made outside the app is sent on Sync now", async () => {
    writeFileSync(join(sync.vaultDir, "notes", "From phone.md"), "Written on the phone.\n");
    const obsidian = await b.execute(() => localStorage.getItem("appreader.lastVaultPath"));
    await waitFor(() => existsSync(join(obsidian, "notes", "From phone.md")), { message: "note arrived", timeout: 30000 });
    assert.equal(readFileSync(join(obsidian, "notes", "From phone.md"), "utf8"), "Written on the phone.\n");
    // Obsidian (outside the app) edits a note; Sync now sends it.
    writeFileSync(join(obsidian, "notes", "My idea.md"), "# My idea\n\nLinks to [[Other]].\nEdited in Obsidian.\n");
    await (await b.$(".sync-chip")).click();
    await (await (await b.$(".sync-dialog")).$("button=Sync now")).click();
    await waitFor(() => serverFile("notes", "My idea.md").includes("Edited in Obsidian."), { message: "edit uploaded", timeout: 20000 });
    await b.keys(["Escape"]);
    await h.screenshot(join(SHOTS, "sync.png"));
  });

  // ── v3: read later ───────────────────────────────────────────────────
  const vaultNow = () => b.execute(() => localStorage.getItem("appreader.lastVaultPath"));
  async function addLink(url) {
    await (await b.$("button=Add link")).click();
    await (await b.$(".add-link")).waitForExist();
    await fill("Web address", url);
    await (await (await b.$(".add-link")).$("button=Save")).click();
  }
  const banner = () => text(".banner span");

  step("D42 Add link with a sync server: the page arrives in the vault folder, opens with its picture, and Archive marks it read", async () => {
    web = await startFakeWeb();
    await addLink(`${web.url}/articles/maps`);
    await waitFor(async () => (await banner()) === "Saved “How maps lie”.", { message: "saved", timeout: 30000 });
    const folder = await vaultNow();
    assert.ok(existsSync(join(folder, "documents", "How maps lie.html")), "page in the vault folder");
    assert.match(readFileSync(join(folder, "documents", "How maps lie.html"), "utf8"), /src="data:image\/png;base64,/);
    assert.match(readFileSync(join(folder, "books", "How maps lie.md"), "utf8"), /^status: unread$/m);
    assert.deepEqual(web.requests, ["/articles/maps", "/img/coast.png"], "the server downloaded it");
    await openBook("How maps lie");
    await waitFor(async () => (await bookFrameInfo()).text.includes("How maps lie"), { message: "article text" });
    const picture = await b.execute(() => document.querySelector("foliate-view").renderer.getContents()[0]?.doc?.querySelector("img")?.naturalWidth);
    assert.equal(picture, 4, "the picture inside the page draws");
    await (await b.$("button=Archive")).click();
    await (await b.$(".library")).waitForExist({ timeout: 15000 });
    await waitFor(() => /^status: archived$/m.test(readFileSync(join(folder, "books", "How maps lie.md"), "utf8")), { message: "archived in the note" });
  });

  step("D43 Add link without a sync server: the desktop app downloads the page itself; a page saved before isn't saved twice", async () => {
    // Disconnect.
    await (await b.$(".sync-chip")).click();
    await (await (await b.$(".sync-dialog")).$("button=Sign out")).click();
    await waitFor(async () => (await b.execute(() => document.querySelector(".sync-chip")?.dataset.syncState)) === "off", { message: "disconnected" });
    await b.keys(["Escape"]);
    web.requests.length = 0;
    await addLink(`${web.url}/old-address`);
    await waitFor(async () => (await banner()) === "Saved “A second article”.", { message: "saved by the app", timeout: 30000 });
    assert.deepEqual(web.requests, ["/old-address", "/articles/second"], "downloaded by the app (following the redirect)");
    const folder = await vaultNow();
    const note = readFileSync(join(folder, "books", "A second article.md"), "utf8");
    assert.match(note, new RegExp(`^url: ${web.url}/articles/second$`, "m"));
    assert.match(readFileSync(join(folder, "documents", "A second article.html"), "utf8"), /Paragraph 6: every atlas/);
    await waitFor(async () => (await texts(".article-item .title")).includes("A second article"), { message: "in Read later" });

    await addLink(`${web.url}/articles/second#comments`);
    await waitFor(async () => (await banner()) === "Already saved: “A second article”.", { message: "already saved" });
    assert.equal(readdirSync(join(folder, "documents")).filter((f) => f.startsWith("A second article")).length, 1);

    await addLink(`${web.url}/login`);
    await waitFor(async () => /no article text/.test((await text(".add-link [role=alert]")) ?? ""), { message: "explains the sign-in page" });
    await (await (await b.$(".add-link")).$("button=Cancel")).click();
    await h.screenshot(join(SHOTS, "read-later.png"));
  });
  step("D44 the notes view: a new note is a Markdown file in the vault folder; a [[link]] typed in the app shows as a backlink", async () => {
    await (await b.$("button=Notes")).click();
    await (await b.$(".notes-view")).waitForExist({ timeout: 10000 });
    await (await b.$("button=New note")).click();
    await (await b.$("input[aria-label=Title], .sync-form input")).setValue("Desktop thought");
    await (await b.$("button=Create")).click();
    await waitFor(async () => (await text(".note-pane .note-title")) === "Desktop thought", { message: "the new note is open" });
    const folder = await vaultNow();
    const file = join(folder, "notes", "Desktop thought.md");
    await waitFor(async () => existsSync(file), { message: "written to the vault folder" });
    assert.match(readFileSync(file, "utf8"), /^type: note$/m);
    await (await b.$("button=Edit")).click();
    const area = await b.$("textarea[aria-label='Note text']");
    await area.click();
    await b.keys(["End"]);
    await area.addValue("Links to [[Second note]] from the desktop.");
    await (await b.$("button=Done")).click();
    await waitFor(async () => /\[\[Second note\]\]/.test(readFileSync(file, "utf8")), { message: "the edit is saved to the file" });
    await (await b.$("a.wikilink.missing")).click();
    await waitFor(async () => (await text(".note-pane .note-title")) === "Second note", { message: "the missing link creates the note" });
    await waitFor(async () => (await texts(".backlinks button")).includes("Desktop thought"), { message: "listed under Linked from" });
    assert.ok(existsSync(join(folder, "notes", "Second note.md")));
    await h.screenshot(join(SHOTS, "notes.png"));
    await (await b.$("button=← Library")).click();
    await (await b.$(".shelf")).waitForExist({ timeout: 10000 });
  });
  step("D45 the graph draws in the desktop app (WebGL in the system web view) and a note's local graph shows its link", async () => {
    await (await b.$("button=Notes")).click();
    await (await b.$(".notes-view")).waitForExist({ timeout: 10000 });
    // Notes opens on the graph.
    await waitFor(async () => (await (await b.$("button=Graph")).getAttribute("aria-pressed")) === "true", { message: "the graph is shown first" });
    await waitFor(async () => Number(await b.execute(() => document.querySelector(".graph-full .graph-canvas")?.dataset.nodes ?? 0)) >= 2, { message: "the graph has the linked notes" });
    assert.equal(await (await b.$(".graph-empty")).isExisting(), false, "drawn (WebGL works)");
    assert.ok(await b.execute(() => document.querySelectorAll(".graph-full canvas").length > 0));
    const radii = await b.execute(() => {
      const el = document.querySelector(".graph-full .graph-canvas");
      return el.graphNodes().map((k) => el.nodeRadius(k));
    });
    assert.ok(radii.length > 0 && radii.every((r) => r >= 3 && r <= 30), `dots are a readable size, not filling the screen (${radii.map(Math.round)})`);
    await h.screenshot(join(SHOTS, "graph.png"));
    await clickNoteItem("Desktop thought");
    await waitFor(async () => Number(await b.execute(() => document.querySelector(".graph-local .graph-canvas")?.dataset.nodes ?? 0)) === 2, { message: "the local graph: this note and Second note" });
    await (await b.$("button=← Library")).click();
    await (await b.$(".shelf")).waitForExist({ timeout: 10000 });
  });
});
