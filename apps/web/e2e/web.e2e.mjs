// End-to-end tests of the web version in Chromium, using browser storage as
// the vault. Runs against the production build (vite preview).
//
//   pnpm --filter @appreader/web build && pnpm --filter @appreader/web e2e

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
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

/** A file in the browser-storage vault. */
const vaultFile = (dir, name) =>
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

before(async () => {
  server = spawn("pnpm", ["exec", "vite", "preview", "--port", String(PORT), "--strictPort"], {
    cwd: resolve(here, ".."),
    stdio: "ignore",
    detached: true,
  });
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: URL.slice(0, -1) });
  page = await ctx.newPage();
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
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
});
