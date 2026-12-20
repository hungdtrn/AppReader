// Screenshots of the main screens on a desktop window and a phone, for the
// UI review loop (docs/DESIGN.md, "UI review loop"). Not a test: it only
// drives the app and saves pictures.
//
//   pnpm --filter @appreader/web build
//   node apps/web/e2e/ui-capture.mjs <output folder>

import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, devices } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../../tests/fixtures");
const PORT = 4176;
const URL = `http://localhost:${PORT}/`;
const OUT = resolve(process.argv[2] ?? "ui-shots");
mkdirSync(OUT, { recursive: true });

// A few notes that link to each other, so Related, backlinks and the graph have something to show.
const NOTES = {
  "Models are compression.md": "# Models are compression\n\nEvery model leaves things out on purpose. See [[Lossy summaries]] and [[The map is not the territory]].\n\n#thinking\n",
  "Lossy summaries.md": "# Lossy summaries\n\nA summary keeps the shape and drops detail, like a map. Related: [[Models are compression]].\n",
  "The map is not the territory.md": "# The map is not the territory\n\nA map is useful because it is smaller than the land. [[Models are compression]] · [[Abstraction ladders]]\n\n#thinking #maps\n",
  "Abstraction ladders.md": "# Abstraction ladders\n\nMoving up drops detail; moving down adds examples. [[Lossy summaries]]\n",
  "Reading list.md": "# Reading list\n\n- Maps and Territories\n- Thinking in Systems\n",
};

async function seed(page) {
  await page.getByRole("button", { name: "Try it in browser storage" }).click();
  await page.getByText("Your library is empty").waitFor();
  await page.evaluate(async (notes) => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("notes", { create: true });
    for (const [name, text] of Object.entries(notes)) {
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(text);
      await w.close();
    }
  }, NOTES);
  await page.locator("input[type=file]").setInputFiles([join(FIXTURES, "maps-book.epub"), join(FIXTURES, "systems.pdf"), join(FIXTURES, "notes-book.epub")]);
  await page.locator(".book", { hasText: "Maps and Territories" }).waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
}

const bookFrame = (page) => page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith("blob:"));

/** Selects the start of the first paragraph containing `text` in the open book. */
async function selectInBook(page, text, length) {
  await bookFrame(page).evaluate(
    ([t, n]) => {
      const p = [...document.querySelectorAll("p")].find((el) => el.textContent.includes(t));
      const node = [...p.childNodes].find((c) => c.nodeType === 3 && c.textContent.includes(t));
      const start = node.textContent.indexOf(t);
      const r = document.createRange();
      r.setStart(node, start);
      r.setEnd(node, start + n);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    },
    [text, length],
  );
  await page.locator(".selection-toolbar, .sel-toolbar").first().waitFor({ timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(700);
}

async function openBook(page, title) {
  await page.locator(".book", { hasText: title }).click();
  await page.locator(".reader-status").waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1200);
}

async function capture(name, ctxOptions, phone) {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...ctxOptions, deviceScaleFactor: 1 });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("appreader.embedder", "hash");
    } catch {}
  });
  const page = await ctx.newPage();
  const shot = async (what) => {
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(OUT, `${name}-${what}.png`) });
    console.log(`${name}-${what}.png`);
  };
  const tap = (loc) => (phone ? loc.tap() : loc.click());
  const step = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      console.log(`${name}-${what}: skipped (${e.message.split("\n")[0]})`);
      await page.keyboard.press("Escape").catch(() => {});
    }
  };
  for (let i = 0; ; i++) {
    try {
      await page.goto(URL);
      break;
    } catch (e) {
      if (i > 240) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  await step("welcome", () => shot("welcome"));
  await seed(page);
  await step("library", () => shot("library"));
  if (phone) await step("library-more", async () => {
    await tap(page.getByRole("button", { name: "More" }));
    await shot("library-more");
    await tap(page.getByRole("button", { name: "More" }));
  });

  await openBook(page, "Maps and Territories");
  await step("reader", () => shot("reader"));
  if (phone) await step("reader-more", async () => {
    await tap(page.getByRole("button", { name: "More" }));
    await shot("reader-more");
    await tap(page.getByRole("button", { name: "More" }));
  });
  await step("selection", async () => {
    await selectInBook(page, "map", 60);
    await shot("selection");
  });
  let mark = null;
  await step("related", async () => {
    // Where the highlight will be, taken while the text is still selected.
    mark = await bookFrame(page).evaluate(() => {
      const r = getSelection().rangeCount ? getSelection().getRangeAt(0).getClientRects()[0] : null;
      return r && { x: r.left + Math.min(8, r.width / 2), y: r.top + r.height / 2 };
    });
    await page.keyboard.press("h");
    await page.waitForTimeout(2500);
    await shot("related");
  });
  await step("highlight-card", async () => {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    if (mark) {
      const f = await (await bookFrame(page).frameElement()).boundingBox();
      await page.mouse.click(f.x + mark.x, f.y + mark.y);
      await page.locator(".hl-card").waitFor({ timeout: 5_000 }).catch(() => console.log("highlight card did not open"));
    }
    await shot("highlight-card");
    await page.keyboard.press("Escape");
  });
  await step("ask", async () => {
    await page.keyboard.press("Control+k");
    const box = page.getByRole("searchbox", { name: "Search your books and notes" });
    await box.waitFor({ timeout: 4000 });
    await box.fill("Why is a map useful if it leaves things out?");
    await shot("ask-typed");
    await page.getByRole("button", { name: "Ask", exact: true }).first().click();
    await page.waitForTimeout(800);
    await shot("ask-settings");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+\\");
  });
  await step("reader-dark", async () => {
    const theme = async (name) => {
      await tap(page.getByRole("button", { name: "Reading settings" }));
      await tap(page.getByRole("dialog", { name: "Reading settings" }).getByRole("button", { name, exact: true }));
      await tap(page.getByRole("button", { name: "Reading settings" }));
      await page.waitForTimeout(500);
    };
    await theme("Dark");
    await shot("reader-dark");
    await theme("Match system");
  });
  await step("reading-settings", async () => {
    await tap(page.getByRole("button", { name: /^Aa|Reading settings/ }).first());
    await page.waitForTimeout(500);
    await shot("reading-settings");
    await page.keyboard.press("Escape");
  });
  await step("lookup", async () => {
    await selectInBook(page, "territory", 9);
    await page.keyboard.press("l");
    await page.waitForTimeout(1200);
    await shot("lookup");
    await page.keyboard.press("Escape");
  });
  await step("back", async () => {
    await tap(page.locator(".reader-bar > button").first());
    await page.locator(".book").first().waitFor();
  });

  await step("notes", async () => {
    await tap(page.getByRole("button", { name: "Notes", exact: true }));
    await page.waitForTimeout(800);
    // The graph shows first on a wide screen; on a phone the list does.
    if (phone) {
      await shot("notes-list");
      await tap(page.getByRole("button", { name: "Graph", exact: true }));
    }
    await page.waitForTimeout(2500);
    await shot("notes-graph");
    if (phone) await tap(page.getByRole("button", { name: "Back to notes" }).first());
    await tap(page.locator(".notes-list .note-item", { hasText: "Models are compression" }).first());
    await page.waitForTimeout(1200);
    await shot("notes-note");
  });
  await step("sync", async () => {
    // A phone shows one note full screen; go back to the list first.
    const back = page.getByRole("button", { name: "Back to notes" }).first();
    if (await back.isVisible()) await tap(back);
    await tap(page.getByRole("button", { name: "← Library" }));
    await page.locator(".book").first().waitFor();
    if (!(await page.locator(".sync-chip").isVisible())) await tap(page.getByRole("button", { name: "More" }));
    await tap(page.locator(".sync-chip"));
    await page.waitForTimeout(800);
    await shot("sync");
    await page.keyboard.press("Escape");
  });
  await browser.close();
}

rmSync(resolve(here, "../node_modules/.vite/lock"), { recursive: true, force: true });
const server = spawn("pnpm", ["exec", "vite", "preview", "--port", String(PORT), "--strictPort"], { cwd: resolve(here, ".."), stdio: "ignore", detached: true });
try {
  await capture("desktop", { viewport: { width: 1366, height: 860 } }, false);
  await capture("phone", { ...devices["Pixel 7"] }, true);
} finally {
  process.kill(-server.pid);
}
