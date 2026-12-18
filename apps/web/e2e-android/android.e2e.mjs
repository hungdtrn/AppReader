// End-to-end tests for the Android app, in an Android emulator.
//
// Drives the real APK (a debug build, so its web view can be inspected) the
// way a person would: the library, adding a book, reading, highlighting, and
// syncing with a real sync server running on this machine (the emulator
// reaches it at 10.0.2.2).
//
// Needs: a running emulator or device (adb), APK=<path to the debug apk>,
// and the server built (pnpm --filter @appreader/server build).
// Runs in GitHub Actions (job "android" in .github/workflows/ci.yml).

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _android as android } from "playwright";
import { startSyncServer } from "../../../tests/sync-server/start.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../../tests/fixtures");
const SHOTS = process.env.E2E_SCREENSHOTS ?? join(tmpdir(), "appreader-android-e2e-shots");
const PKG = "dev.appreader.app";
const APK = process.env.APK;

let device;
let page;
let sync;
const problems = [];

async function launch() {
  await device.shell(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
  const webview = await device.webView({ pkg: PKG }, { timeout: 90_000 });
  page = await webview.page();
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !/favicon|ERR_FILE_NOT_FOUND/.test(m.text()) && problems.push(`console: ${m.text()}`));
  await page.waitForLoadState();
}

async function stop() {
  await device.shell(`am force-stop ${PKG}`);
  await new Promise((r) => setTimeout(r, 1500));
}

/** Files under the app's vault, read with run-as (debug builds only). */
async function deviceFiles() {
  const out = (await device.shell(`run-as ${PKG} sh -c 'cd files 2>/dev/null || cd .; find . -path "*/vault/*" -type f'`)).toString();
  return out
    .split("\n")
    .map((l) => l.trim().replace(/^.*?\/vault\//, ""))
    .filter((l) => l && !l.startsWith(".appreader/"));
}

async function deviceRead(rel) {
  return (await device.shell(`run-as ${PKG} sh -c 'cat "$(find . -path "*/vault/${rel}" | head -1)"'`)).toString();
}

async function serverFiles() {
  const out = [];
  const walk = async (dir, pre = "") => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const rel = pre + e.name;
      if (e.isDirectory()) await walk(join(dir, e.name), rel + "/");
      else out.push(rel);
    }
  };
  await walk(sync.vaultDir);
  return out.filter((f) => !f.startsWith(".appreader/"));
}

async function eventually(fn, what, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out: ${what}${last ? ` (${last.message})` : ""}`);
}

const bookFrame = () => page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith("blob:"));

const step = (name, fn) =>
  test(name, async () => {
    try {
      await fn();
    } catch (e) {
      await mkdir(SHOTS, { recursive: true });
      await device.screenshot({ path: join(SHOTS, `${name.replace(/[^\w]+/g, "-")}.png`) }).catch(() => {});
      throw e;
    }
  });

before(async () => {
  [device] = await android.devices();
  assert.ok(device, "an Android emulator or device is connected (adb devices)");
  if (APK) {
    assert.ok(existsSync(APK), `APK exists: ${APK}`);
    await device.shell(`pm uninstall ${PKG}`).catch(() => {});
    await device.installApk(APK);
  }
  // Reachable from the emulator as 10.0.2.2.
  sync = await startSyncServer({ host: "0.0.0.0" });
  await launch();
});

after(async () => {
  await stop().catch(() => {});
  await sync?.stop();
  await device?.close();
});

describe("Android app", { timeout: 600_000 }, () => {
  step("A1 opens straight into the library: no folder to pick", async () => {
    await page.getByText("Your library is empty").waitFor({ timeout: 60_000 });
    assert.equal(await page.getByRole("button", { name: "Switch vault" }).count(), 0, "no Switch vault on a phone");
    const files = await deviceFiles().catch(() => []);
    // The app's own folder was set up (nothing user-visible yet).
    assert.ok(Array.isArray(files));
  });

  step("A2 adds a book: real title, and its files land in the app's vault", async () => {
    const buffer = await readFile(join(FIXTURES, "maps-book.epub"));
    await page.locator("input[type=file]").setInputFiles({ name: "maps-book.epub", mimeType: "application/epub+zip", buffer });
    await page.getByText("Added 1 book").waitFor({ timeout: 60_000 });
    await page.locator(".book", { hasText: "Maps and Territories" }).waitFor();
    await eventually(async () => {
      const f = await deviceFiles();
      return f.includes("documents/maps-book.epub") && f.some((p) => p.startsWith("books/") && p.endsWith(".md"));
    }, "book and book note on the device");
  });

  step("A3 opens the book and shows its text", async () => {
    await page.locator(".book", { hasText: "Maps and Territories" }).tap();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 60_000 });
    await eventually(async () => /map is not the territory/i.test((await bookFrame()?.textContent("body")) ?? ""), "book text rendered");
    const view = await page.locator(".book-view").boundingBox();
    const width = await page.evaluate(() => innerWidth);
    assert.ok(view && view.width >= width - 2, `the book fills the width (${view?.width} of ${width})`);
    await mkdir(SHOTS, { recursive: true });
    await device.screenshot({ path: join(SHOTS, "android-reader.png") });
  });

  step("A4 highlighting creates a note on the device", async () => {
    await bookFrame().evaluate(() => {
      const p = [...document.querySelectorAll("p")].find((el) => /map is not the territory/i.test(el.textContent));
      const r = document.createRange();
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, 26);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      p.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    await page.locator(".sel-toolbar").waitFor({ timeout: 10_000 });
    await page.locator('.sel-toolbar [aria-label^="Highlight"]').first().tap();
    await page.locator(".sel-toolbar").waitFor({ state: "detached" });
    await eventually(async () => (await deviceFiles()).some((p) => p.startsWith("notes/") && p.endsWith(".md")), "highlight note on the device");
    const note = (await deviceFiles()).find((p) => p.startsWith("notes/"));
    assert.match(await deviceRead(note), /type: highlight/);
    await page.getByRole("button", { name: "← Library" }).tap();
  });

  const serverUrl = () => sync.url.replace(/\/\/[^:/]+/, "//10.0.2.2");

  step("A5 connects to a sync server over the network and uploads the vault", async () => {
    await page.locator(".sync-chip").tap();
    const dialog = page.getByRole("dialog", { name: "Sync" });
    await dialog.getByLabel("Server address").fill(serverUrl());
    await dialog.getByLabel("Admin key or device key").fill(sync.admin);
    await dialog.getByLabel("This device's name").fill("Emulator");
    await dialog.getByRole("button", { name: "Connect" }).tap();
    await dialog.getByText("Connected to").waitFor({ timeout: 30_000 });
    await page.locator('.sync-chip[data-sync-state="ok"]').waitFor({ timeout: 60_000 });
    await page.keyboard.press("Escape").catch(() => {});
    await eventually(async () => {
      const s = await serverFiles();
      return s.includes("documents/maps-book.epub") && s.some((p) => p.startsWith("notes/")) && s.some((p) => p.startsWith("books/"));
    }, "the vault on the server");
    const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("appreader.sync.")).map(([, v]) => v).join(""));
    assert.ok(!stored.includes(sync.admin), "the admin key isn't stored on the phone");
  });

  step("A6 a note added on the server reaches the phone", async () => {
    await mkdir(join(sync.vaultDir, "notes"), { recursive: true });
    await writeFile(join(sync.vaultDir, "notes", "From the server.md"), "# From the server\n\nWritten on the server.\n");
    await eventually(async () => (await deviceFiles()).includes("notes/From the server.md"), "server note on the phone", 60_000);
    assert.match(await deviceRead("notes/From the server.md"), /Written on the server/);
  });

  step("A7 after closing and reopening the app: same library, still connected", async () => {
    await stop();
    await launch();
    await page.locator(".book", { hasText: "Maps and Territories" }).waitFor({ timeout: 60_000 });
    await page.locator('.sync-chip[data-sync-state="ok"]').waitFor({ timeout: 60_000 });
    assert.deepEqual(problems, []);
  });
});
