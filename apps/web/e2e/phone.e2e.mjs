// The app on a phone-sized touch screen (Chromium emulating a Pixel 7): the
// layout the Android app uses. Needs a web build (pnpm --filter @appreader/web build).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ARTICLES } from "../../../tests/fake-web/server.mjs";
import { chromium, devices } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../../tests/fixtures");
const PORT = 4174;
const URL = `http://localhost:${PORT}/`;
const SHOTS = process.env.E2E_SCREENSHOTS ?? join(tmpdir(), "appreader-web-e2e-shots");
mkdirSync(SHOTS, { recursive: true });

let server;
let browser;
let page;
let cdp;
const problems = [];

before(async () => {
  // A preview server killed while starting leaves Vite's lock folder behind,
  // and the next one then waits for it forever.
  rmSync(resolve(here, "../node_modules/.vite/lock"), { recursive: true, force: true });
  server = spawn("pnpm", ["exec", "vite", "preview", "--port", String(PORT), "--strictPort"], { cwd: resolve(here, ".."), stdio: "ignore", detached: true });
  browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("appreader.embedder", "hash");
    } catch {}
    // An older phone web view (Android System WebView before ~Chrome 117)
    // doesn't have these: the app's polyfills must bring them back.
    if (window === window.top) {
      delete Object.groupBy;
      delete Map.groupBy;
      delete Promise.withResolvers;
      delete URL.parse;
      delete URL.canParse;
    }
  });
  page = await ctx.newPage();
  cdp = await ctx.newCDPSession(page);
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}\n${e.stack ?? ""}`));
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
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

const viewport = () => page.viewportSize();
const box = (sel) => page.locator(sel).first().boundingBox();
const bookFrame = () => page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith("blob:"));

/** A finger swipe across the screen (real touch events). */
async function swipe(fromX, toX, y) {
  const point = (x) => [{ x, y, id: 1 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(fromX) });
  for (let i = 1; i <= 8; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(fromX + ((toX - fromX) * i) / 8) });
    await page.waitForTimeout(16);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

describe("phone layout", { timeout: 180000 }, () => {
  step("P1 the library fits a phone screen", async () => {
    await page.getByRole("button", { name: "Try it in browser storage" }).tap();
    await page.getByText("Your library is empty").waitFor();
    await page.locator("input[type=file]").setInputFiles([join(FIXTURES, "maps-book.epub"), join(FIXTURES, "systems.pdf")]);
    await page.getByText("Added 2 books").waitFor({ timeout: 20000 });
    // The real titles: reading them needs Object.groupBy (polyfilled).
    await page.locator(".book", { hasText: "Maps and Territories" }).waitFor();
    await page.locator(".book", { hasText: "Thinking Test PDF" }).waitFor();
    const { width } = viewport();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, "no sideways scrolling");
    const onScreen = async (names) => {
      for (const name of names) {
        const b = await page.getByRole("button", { name, exact: true }).first().boundingBox();
        assert.ok(b && b.x >= 0 && b.x + b.width <= width, `${name} is on screen`);
        assert.ok(b.height >= 43.5, `${name} is big enough to tap (${b.height}px)`);
      }
    };
    await onScreen(["Notes", "More"]);
    assert.ok((await page.locator(".sync-chip").boundingBox()).x + 1 <= width, "Sync is on screen");
    // The rest are under ⋯.
    await page.getByRole("button", { name: "More" }).tap();
    await onScreen(["Add link", "Add books", "Switch vault"]);
    await page.screenshot({ path: join(SHOTS, "phone-library-more.png") });
    await page.getByRole("button", { name: "More" }).tap();
  });

  step("P2 a book opens full width; a swipe turns the page", async () => {
    await page.locator(".book", { hasText: "Maps and Territories" }).tap();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 20000 });
    await page.waitForTimeout(800);
    const view = await box(".book-view");
    assert.ok(view.width >= viewport().width - 2, `book is full width (${view.width})`);
    // Every tool in the bar is fully on screen and big enough to tap; the rest are under ⋯.
    const cut = await page.evaluate(() =>
      [...document.querySelectorAll(".reader-bar button")]
        .filter((b) => b.offsetParent !== null)
        .map((b) => ({ t: b.getAttribute("aria-label") ?? b.textContent.trim(), r: b.getBoundingClientRect() }))
        .filter(({ r }) => r.right > innerWidth + 0.5 || r.left < -0.5 || r.height < 43.5 || r.width < 43.5)
        .map(({ t, r }) => `${t} (${Math.round(r.left)}–${Math.round(r.right)}, ${Math.round(r.width)}×${Math.round(r.height)})`),
    );
    assert.deepEqual(cut, [], "reader bar buttons cut off or too small");
    await page.getByRole("button", { name: "More" }).tap();
    await page.getByRole("button", { name: "Contents" }).waitFor();
    const menu = await box(".reader-more.open");
    assert.ok(menu.x >= 0 && menu.x + menu.width <= viewport().width, "the ⋯ menu fits");
    await page.screenshot({ path: join(SHOTS, "phone-reader-more.png") });
    await page.getByRole("button", { name: "More" }).tap();
    await page.locator(".reader-more.open").waitFor({ state: "detached" }).catch(() => {});
    const before = await page.locator(".percent").textContent();
    const y = view.y + view.height / 2;
    await swipe(view.x + view.width * 0.85, view.x + view.width * 0.15, y);
    await page.waitForFunction((b) => document.querySelector(".percent")?.textContent !== b, before, { timeout: 5000 }).catch(() => {
      throw new Error(`swipe didn't turn the page (still ${before})`);
    });
  });

  step("P2b a tap on the right side turns forward, on the left side back; the middle does nothing", async () => {
    const at = () => page.evaluate(() => document.querySelector("foliate-view").lastLocation?.fraction ?? null);
    const view = await box(".book-view");
    const y = view.y + view.height / 2;
    const start = await at();
    await page.touchscreen.tap(view.x + view.width * 0.85, y);
    await page.waitForFunction((s) => document.querySelector("foliate-view").lastLocation?.fraction !== s, start, { timeout: 5000 });
    assert.ok((await at()) > start, "forward a page");
    await page.waitForTimeout(300);
    await page.touchscreen.tap(view.x + view.width * 0.15, y);
    await page.waitForFunction((s) => document.querySelector("foliate-view").lastLocation?.fraction === s, start, { timeout: 5000 });
    await page.waitForTimeout(300);
    await page.touchscreen.tap(view.x + view.width * 0.5, y);
    await page.waitForTimeout(600);
    assert.equal(await at(), start, "the middle leaves the page where it is");
  });

  step("P3 the side panel is a sheet at the bottom, and the page stays visible above it", async () => {
    await page.getByRole("button", { name: "Search and ask", exact: true }).tap();
    await page.locator(".companion").waitFor();
    await page.waitForTimeout(300);
    const sheet = await box(".companion");
    const { width, height } = viewport();
    assert.ok(Math.abs(sheet.width - width) <= 1, `sheet is full width (${sheet.width})`);
    assert.ok(sheet.y > height * 0.3, `sheet starts below the top third (${sheet.y})`);
    assert.ok(Math.abs(sheet.y + sheet.height - height) <= 1, "sheet sits at the bottom");
    const view = await box(".book-view");
    assert.ok(view.width >= width - 2, "the book isn't squeezed sideways");
    await page.locator(".companion input").first().fill("map");
    await page.keyboard.press("Enter");
    await page.locator(".companion .result, .companion [data-result]").first().waitFor({ timeout: 15000 }).catch(async () => {
      // Results markup differs by kind; any list item in the panel will do.
      await page.locator(".companion li").first().waitFor({ timeout: 5000 });
    });
    await page.screenshot({ path: join(SHOTS, "phone-panel.png") });
    await page.getByRole("button", { name: "Close" }).first().tap().catch(() => page.keyboard.press("Control+\\"));
  });

  step("P4 selecting text (no mouse release, as with long-press) shows the toolbar on screen, within reach", async () => {
    const frame = bookFrame();
    await frame.evaluate(() => {
      const p = [...document.querySelectorAll("p")].find((el) => el.textContent.trim().length > 20);
      // A long-press: the touch starts, and Android never ends it once it
      // becomes a selection.
      p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", isPrimary: true }));
      const r = document.createRange();
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, 12);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      // No "released" event: on a touch screen, long-press and the selection
      // handles don't send one. The toolbar comes once the selection settles.
    });
    await page.locator(".sel-toolbar").waitFor({ timeout: 5000 });
    const t = await box(".sel-toolbar");
    const { width, height } = viewport();
    assert.ok(t.x >= 0 && t.x + t.width <= width + 1, `toolbar within the screen width (${t.x}, ${t.width})`);
    assert.ok(t.y >= 0 && t.y + t.height <= height, "toolbar within the screen height");
    assert.ok(t.height < 70, `one row on a phone (${t.height}px tall)`);
    await page.screenshot({ path: join(SHOTS, "phone-toolbar.png") });
    // The rest are under ⋯.
    await page.locator(".sel-toolbar").getByRole("button", { name: "More" }).tap();
    for (const name of ["Look up", "Search", "Web", "Copy"]) await page.locator(".sel-toolbar").getByRole("button", { name, exact: true }).waitFor();
    const opened = await box(".sel-toolbar");
    assert.ok(opened.x >= 0 && opened.x + opened.width <= width + 1 && opened.y >= 0 && opened.y + opened.height <= height, "the opened toolbar fits");
    await page.locator(".sel-toolbar [aria-label^=\"Highlight\"]").first().tap();
    await page.locator(".sel-toolbar").waitFor({ state: "detached" });
    // The panel doesn't open by itself on a phone; a bar offers the Related list instead.
    const peek = page.getByRole("button", { name: /Link it to related notes/ });
    await peek.waitFor({ timeout: 5000 });
    const p = await peek.boundingBox();
    assert.ok(p.y + p.height <= height && p.height >= 43.5, "the bar is on screen and easy to tap");
    await page.screenshot({ path: join(SHOTS, "phone-related-peek.png") });
    await peek.tap();
    await page.locator(".companion .related").waitFor({ timeout: 5000 });
    assert.equal(await peek.count(), 0, "the bar goes away once the list is open");
    await page.keyboard.press("Control+\\");
    await page.locator(".companion").waitFor({ state: "detached" });
  });

  step("P4b a highlight stands out from the page in every theme (light, sepia, dark)", async () => {
    // P4 highlighted the first 12 characters of a paragraph. Find that text on
    // screen, then compare the colour behind it with the page's own colour.
    // Changing the theme lays the book out again; turn to the highlight's page.
    const where = async () => {
      for (let i = 0; ; i++) {
        const h = await rectOnScreen();
        const { width } = viewport();
        if ((h.x >= 0 && h.x + h.width <= width) || i > 6) return h;
        const y = viewport().height / 2;
        if (h.x < 0) await swipe(80, 330, y);
        else await swipe(330, 80, y);
        await page.waitForTimeout(400);
      }
    };
    const rectOnScreen = async () => {
      const frame = bookFrame();
      const r = await frame.evaluate(() => {
        const p = [...document.querySelectorAll("p")].find((el) => el.textContent.trim().length > 20);
        const range = document.createRange();
        range.setStart(p.firstChild, 0);
        range.setEnd(p.firstChild, 12);
        const b = range.getClientRects()[0];
        return { x: b.left, y: b.top, width: b.width, height: b.height };
      });
      const f = await (await frame.frameElement()).boundingBox();
      return { x: f.x + r.x, y: f.y + r.y, width: r.width, height: r.height };
    };
    // The most common colour in a part of the screen: the background, not the letters.
    const backgroundOf = async (clip) => {
      const png = (await page.screenshot({ clip })).toString("base64");
      return page.evaluate(async (data) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const px = ctx.getImageData(0, 0, c.width, c.height).data;
        const counts = new Map();
        for (let i = 0; i < px.length; i += 4) {
          const k = `${px[i] >> 3},${px[i + 1] >> 3},${px[i + 2] >> 3}`;
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
        return best.split(",").map((n) => Number(n) * 8 + 4);
      }, png);
    };
    const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    const results = {};
    for (const theme of ["Light", "Sepia", "Dark"]) {
      await page.getByRole("button", { name: "Reading settings" }).tap();
      await page.getByRole("dialog", { name: "Reading settings" }).getByRole("button", { name: theme, exact: true }).tap();
      await page.getByRole("button", { name: "Reading settings" }).tap();
      await page.getByRole("dialog", { name: "Reading settings" }).waitFor({ state: "detached" });
      await page.waitForTimeout(400);
      const h = await where();
      const inside = await backgroundOf({ x: h.x + 1, y: h.y + 1, width: Math.max(4, h.width - 2), height: Math.max(4, h.height - 2) });
      // The page just above the paragraph's first line (the gap between lines).
      const page_ = await backgroundOf({ x: 4, y: Math.max(0, h.y - 6), width: 12, height: 4 });
      results[theme] = { inside, page: page_, distance: Math.round(distance(inside, page_)) };
      await page.screenshot({ path: join(SHOTS, `phone-highlight-${theme.toLowerCase()}.png`) });
    }
    for (const [theme, r] of Object.entries(results)) {
      assert.ok(r.distance >= 45, `the highlight is easy to see in ${theme} (highlight ${r.inside}, page ${r.page}, difference ${r.distance})`);
    }
    // A tap on the highlight (here on the left side) opens its card; it doesn't turn the page.
    const h = await where();
    const page0 = await page.evaluate(() => document.querySelector("foliate-view").lastLocation?.fraction);
    await page.touchscreen.tap(h.x + Math.min(10, h.width / 2), h.y + h.height / 2);
    await page.locator(".hl-card").waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => document.querySelector("foliate-view").lastLocation?.fraction), page0, "still on the same page");
    await page.keyboard.press("Escape");
    await page.locator(".hl-card").waitFor({ state: "detached" }).catch(() => {});
    // Back to following the system, as the other steps expect.
    await page.getByRole("button", { name: "Reading settings" }).tap();
    await page.getByRole("dialog", { name: "Reading settings" }).getByRole("button", { name: /System|Match system|Auto/ }).first().tap();
    await page.getByRole("button", { name: "Reading settings" }).tap();
  });

  step("P5 a PDF opens and draws its pages (pdf.js and its worker on an older web view)", async () => {
    await page.getByRole("button", { name: "← Library" }).click();
    await page.locator(".book", { hasText: "Thinking Test PDF" }).click();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 20000 });
    const end = Date.now() + 20000;
    for (;;) {
      let drawn = false;
      for (const f of page.frames()) {
        drawn ||= await f.evaluate(() => Boolean(document.querySelector("#canvas canvas") && document.querySelector(".textLayer span"))).catch(() => false);
      }
      if (drawn) break;
      if (Date.now() > end) throw new Error("the PDF page wasn't drawn (canvas and text layer)");
      await page.waitForTimeout(250);
    }
  });

  step("P6 the Sync dialog fits the screen", async () => {
    await page.getByRole("button", { name: "← Library" }).tap();
    await page.locator(".sync-chip").tap();
    const d = await box(".sync-dialog");
    const { width, height } = viewport();
    assert.ok(d.x >= 0 && d.x + d.width <= width, "dialog fits the width");
    assert.ok(d.y >= 0 && d.y + d.height <= height, `dialog fits the height (${d.y}, ${d.height})`);
    // Not clipped by anything: scrolled to, a tap on Sign in lands on Sign in.
    await page.locator(".sync-dialog button[type=submit]").scrollIntoViewIfNeeded();
    const c = await box(".sync-dialog button[type=submit]");
    assert.ok(c.y + c.height <= height, "Sign in can be reached");
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.textContent, [c.x + c.width / 2, c.y + c.height / 2]);
    assert.equal(hit?.trim(), "Sign in");
    await page.screenshot({ path: join(SHOTS, "phone-sync.png") });
    assert.deepEqual(problems, []);
  });
  step("P7 a saved web page reads full width; the library views and Add link fit the screen", async () => {
    await page.keyboard.press("Escape");
    await page.locator(".sync-dialog").waitFor({ state: "detached" });
    await page.locator("input[type=file]").setInputFiles({ name: "How maps lie.html", mimeType: "text/html", buffer: Buffer.from(ARTICLES["/articles/maps"].html) });
    await page.getByText("Added 1 book").waitFor({ timeout: 20000 });
    const { width, height } = viewport();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, "no sideways scrolling");
    const views = await box(".shelf-views");
    assert.ok(views.x >= 0 && views.x + views.width <= width, "the views fit");
    await page.getByRole("button", { name: "More" }).tap(); // on a phone, Add link is under ⋯
    await page.getByRole("button", { name: "Add link" }).tap();
    const d = await box(".add-link");
    assert.ok(d.x >= 0 && d.x + d.width <= width && d.y >= 0 && d.y + d.height <= height, "Add link fits the screen");
    await page.getByRole("dialog", { name: "Add link" }).getByRole("button", { name: "Cancel" }).tap();
    await page.locator(".book", { hasText: "How maps lie" }).tap();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 20000 });
    const frame = page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith("blob:"));
    assert.match(await frame.locator("body").textContent(), /A cartographer measuring a coastline/);
    const v = await box(".book-view");
    assert.ok(v.width >= width - 2, `full width (${v.width} of ${width})`);
    await page.screenshot({ path: join(SHOTS, "phone-article.png") });
    // The page's own onerror= handlers are reported as blocked when the page
    // is read (they never run, and are removed before it is shown).
    assert.deepEqual(problems.filter((p) => !/inline event handler.*has been blocked/.test(p)), []);
    assert.equal(await frame.locator("[onerror], script").count(), 0);
  });
  step("P8 the notes view fits a phone: the list, then one note full width with a way back", async () => {
    await page.getByRole("button", { name: "← Library" }).tap();
    await page.locator(".shelf").waitFor();
    await page.getByRole("button", { name: "Notes", exact: true }).tap();
    await page.locator(".notes-view").waitFor();
    const { width, height } = viewport();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, "no sideways scrolling");
    await page.getByRole("button", { name: "New note" }).tap();
    await page.getByLabel("Title").fill("Phone thought");
    await page.getByRole("button", { name: "Create" }).tap();
    await page.locator(".note-pane .note-title", { hasText: "Phone thought" }).waitFor();
    const pane = await box(".note-pane");
    assert.ok(pane.x >= 0 && pane.width >= width - 2, `the note is full width (${pane.width} of ${width})`);
    const back = await box(".note-back");
    assert.ok(back.y >= 0 && back.y + back.height <= height, "the back arrow is on screen");
    await page.locator(".note-back").tap();
    await page.locator(".notes-list .note-item", { hasText: "Phone thought" }).waitFor();
    const list = await box(".notes-list");
    assert.ok(list.x >= 0 && list.x + list.width <= width, "the list fits");
    await page.screenshot({ path: join(SHOTS, "phone-notes.png") });
    assert.deepEqual(problems.filter((p) => !/inline event handler.*has been blocked/.test(p)), []);
  });
  step("P9 the graph fills the phone screen, with a way back to the list", async () => {
    await page.getByRole("button", { name: "Graph", exact: true }).tap();
    await page.getByRole("img", { name: /^Graph of notes/ }).waitFor();
    const { width } = viewport();
    const g = await box(".graph-full");
    assert.ok(g.width >= width - 40 && g.height >= 300, `the graph is big enough (${g.width}×${g.height})`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, "no sideways scrolling");
    await page.screenshot({ path: join(SHOTS, "phone-graph.png") });
    await page.locator(".graph-pane .note-back").tap();
    await page.locator(".notes-list").waitFor();
  });
});
