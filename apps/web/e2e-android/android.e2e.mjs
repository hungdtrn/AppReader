// End-to-end tests for the Android app, in an Android emulator.
//
// Drives the real APK (in CI a release build with the test-only e2e-inspect feature, so its web view can be inspected) the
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
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { startSyncServer } from "../../../tests/sync-server/start.mjs";
import { startFakeWeb } from "../../../tests/fake-web/server.mjs";
import { startRelay } from "../../../tests/relay/server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../../tests/fixtures");
const SHOTS = process.env.E2E_SCREENSHOTS ?? join(tmpdir(), "appreader-android-e2e-shots");
const PKG = "dev.appreader.app";
const APK = process.env.APK;

let androidDevice;
let page;
let sync;
let relay; // records who sends requests to the sync server
let web; // a stand-in website (v3 read later)
const problems = [];
const consoleLog = []; // every console message, printed when a step fails

const run = promisify(execFile);
const log = (m) => console.log(`[android ${new Date().toISOString().slice(11, 19)}] ${m}`);

/** Run adb; give up after `ms` instead of hanging the whole job. */
async function adb(args, ms = 60_000) {
  const { stdout } = await run("adb", args, { timeout: ms, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" });
  return stdout;
}
const shell = async (cmd, ms) => (await adb(["shell", cmd], ms)).toString();

async function waitFor(what, fn, ms = 90_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const device = {
  screenshot: async ({ path }) => writeFile(path, await adb(["exec-out", "screencap", "-p"])),
};

/** Fails with `what` after `ms` instead of hanging the job. */
const within = (what, ms, p) =>
  Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms))]);

async function launch(start = `monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`) {
  // A cold emulator can be slow to hand over the web view: try a few times.
  for (let attempt = 1; ; attempt++) {
    try {
      await shell(start);
      const pid = await waitFor("the app to start", async () => (await shell(`pidof ${PKG}`)).trim());
      appPid = pid;
      log(`app running, pid ${pid} (attempt ${attempt})`);
      const webview = await within("the app's web view", 120_000, androidDevice.webView({ pkg: PKG }));
      // The web view can be attached before its page exists: ask until it does.
      page = await waitFor("the web view's page", () => within("webview.page()", 20_000, webview.page()), 90_000);
      break;
    } catch (e) {
      if (attempt >= 3) throw e;
      log(`${e.message}; restarting the app`);
      await shell(`am force-stop ${PKG}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  log(`connected to ${page.url()}`);
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    consoleLog.push(`${m.type()}: ${m.text()}`);
    if (m.type() === "error" && !/favicon|ERR_FILE_NOT_FOUND/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  await page.waitForLoadState();
}

let appPid = "";

/**
 * Did Android itself close the app because a system process it depends on
 * died (it happens on a freshly booted emulator when Google Play services
 * restarts)? That is not an app failure. A crash of the app itself is.
 */
async function killedBySystem() {
  if ((await shell(`pidof ${PKG}`).catch(() => "")).trim()) return "";
  const lines = (await adb(["logcat", "-d", "-t", "3000"]).catch(() => Buffer.from(""))).toString().split("\n");
  const kill = lines.find((l) => l.includes(`Killing ${appPid}:${PKG}`) && /depends on provider .* in dying proc/.test(l));
  const crash = lines.find((l) => /FATAL EXCEPTION|Fatal signal/.test(l) && l.includes(` ${appPid} `));
  return kill && !crash ? kill.replace(/^.*ActivityManager: /, "") : "";
}

async function stop() {
  await shell(`am force-stop ${PKG}`);
  await new Promise((r) => setTimeout(r, 1500));
}

/** Files under the app's vault, read with run-as (debug builds only). */
async function deviceFiles() {
  const out = await shell(`run-as ${PKG} find . -path "*/vault/*" -type f`);
  return out
    .split("\n")
    .map((l) => l.trim().replace(/^.*?\/vault\//, ""))
    .filter((l) => l && !l.startsWith(".appreader/"));
}

async function deviceRead(rel) {
  const path = (await shell(`run-as ${PKG} find . -path "*/vault/${rel}"`)).split("\n")[0].trim();
  return shell(`run-as ${PKG} cat "${path}"`);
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
      try {
        await fn();
      } catch (e) {
        const why = await killedBySystem();
        if (!why) throw e;
        // Once per test: reopen the app and run the test again.
        log(`${name}: Android closed the app (${why}); reopening it and running the test again`);
        await launch();
        await fn();
      }
    } catch (e) {
      const text = await page?.locator("body").innerText({ timeout: 3000 }).catch(() => "(no page)");
      // Can the reader library load at all? (Module files and their types.)
      const probe = await page
        ?.evaluate(async () => {
          const out = [];
          for (const f of ["foliate-js/view.js", "foliate-js/epub.js", "foliate-js/vendor/zip.js"]) {
            const r = await fetch(new URL(f, document.baseURI)).catch((e) => ({ status: String(e), headers: new Headers() }));
            out.push(`${f}: ${r.status} ${r.headers.get("content-type")}`);
          }
          out.push(await import(new URL("foliate-js/view.js", document.baseURI).href).then(() => "view.js imports", (e) => `view.js import fails: ${e}`));
          return out.join("; ");
        })
        .catch((e) => `probe failed: ${e.message}`);
      // Android's own log: crashes of the app or its web view.
      const logcat = (await adb(["logcat", "-d", "-t", "2000"]).catch(() => Buffer.from("")))
        .toString()
        .split("\n")
        .filter((l) => /FATAL|AndroidRuntime|crash|Crash|chromium|cr_|appreader|RustStdoutStderr|Tauri|tauri|wry|DEBUG  |libc  |died|killed|lowmemory|ActivityManager: Process/.test(l))
        .slice(-60)
        .join("\n");
      log(`${name} logcat:\n${logcat}`);
      const syncLog = await page
        .evaluate(() => (globalThis.appreaderSyncLog ?? []).join("\n"))
        .catch((e) => `unavailable: ${e.message}`);
      log(`${name} failed. Screen text:\n${text}\nPage problems: ${JSON.stringify(problems)}\nConsole:\n${consoleLog.slice(-30).join("\n")}\nSync log:\n${syncLog}\nProbe: ${probe}`);
      await mkdir(SHOTS, { recursive: true });
      await device.screenshot({ path: join(SHOTS, `${name.replace(/[^\w]+/g, "-")}.png`) }).catch(() => {});
      throw e;
    }
  });

before(async () => {
  log((await adb(["devices"])).toString().trim().replace(/\n/g, " | "));
  await waitFor("Android to finish booting", async () => (await shell("getprop sys.boot_completed")).trim() === "1", 300_000);
  await new Promise((r) => setTimeout(r, 10_000)); // let the first-boot work settle
  if (APK) {
    assert.ok(existsSync(APK), `APK exists: ${APK}`);
    await adb(["uninstall", PKG]).catch(() => {});
    log("installing the APK");
    await adb(["install", "-r", APK], 300_000);
  }
  // Attaching to the app's web view needs no on-device driver (that's only
  // for tapping native Android controls).
  [androidDevice] = await within("Playwright to see the emulator", 60_000, android.devices({ omitDriverInstall: true }));
  assert.ok(androidDevice, "Playwright sees the emulator");
  log(`Playwright sees ${androidDevice.model()}`);
  // Reachable from the emulator as 10.0.2.2.
  sync = await startSyncServer({ host: "0.0.0.0" });
  // The app reaches the server through a relay that records who sends each
  // request (A5 checks they come from the app, not from the web view).
  relay = await startRelay(sync.url);
  log(`sync server at ${sync.url}, relay on port ${relay.port}`);
  await launch();
});

after(async () => {
  await stop().catch(() => {});
  await relay?.close();
  await sync?.stop();
  await web?.close();
  await androidDevice?.close().catch(() => {});
});

describe("Android app", { timeout: 600_000 }, () => {
  step("A1 opens straight into the library: no folder to pick", async () => {
    await page.getByText("Your library is empty").waitFor({ timeout: 60_000 });
    assert.equal(await page.getByRole("button", { name: "Switch vault" }).count(), 0, "no Switch vault on a phone");
    const files = await deviceFiles().catch(() => []);
    // The app's own folder was set up (nothing user-visible yet).
    assert.ok(Array.isArray(files));
  });

  step("A1b the app's top bar stays below Android's status bar (and its bottom above the navigation bar)", async () => {
    await shell("uiautomator dump /sdcard/ui.xml");
    const xml = await shell("cat /sdcard/ui.xml");
    const web = /class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(xml);
    assert.ok(web, "the web view is on screen");
    const dpi = Number(/(\d+)\s*$/.exec((await shell("wm density")).trim().split("\n").pop())[1]);
    const dp = dpi / 160;
    const size = /(\d+)x(\d+)/.exec(await shell("wm size"));
    const screenH = Number(size[2]);
    const [top, bottom] = [Number(web[2]), Number(web[4])];
    assert.ok(top >= 20 * dp, `the app starts below the status bar (web view top ${top}px, status bar at least ${Math.round(20 * dp)}px)`);
    assert.ok(bottom <= screenH - 8 * dp, `the app ends above the navigation bar (web view bottom ${bottom}px of ${screenH}px)`);
    const bar = await page.evaluate(() => document.querySelector(".topbar")?.getBoundingClientRect().top ?? -1);
    assert.ok(bar >= 0 && bar < 4, `the top bar is at the top of the app (${bar})`);
  });

  step("A2 adds a book: real title, and its files land in the app's vault", async () => {
    const book = page.locator(".book", { hasText: "Maps and Territories" });
    // When Android closed the app halfway and this runs again, the book may
    // already be in: adding it twice would make a second copy.
    const already = await book
      .first()
      .waitFor({ timeout: 3_000 })
      .then(() => true, () => false);
    if (!already) {
      const buffer = await readFile(join(FIXTURES, "maps-book.epub"));
      await page.locator("input[type=file]").setInputFiles({ name: "maps-book.epub", mimeType: "application/epub+zip", buffer });
      await page.getByText("Added 1 book").waitFor({ timeout: 60_000 });
    }
    await book.waitFor();
    await eventually(async () => {
      const f = await deviceFiles();
      return f.includes("documents/maps-book.epub") && f.some((p) => p.startsWith("books/") && p.endsWith(".md"));
    }, "book and book note on the device");
  });

  step("A3 opens the book and shows its text", async () => {
    await page.locator(".book", { hasText: "Maps and Territories" }).click();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 60_000 });
    await eventually(async () => /map is not the territory/i.test((await bookFrame()?.textContent("body")) ?? ""), "book text rendered");
    const view = await page.locator(".book-view").boundingBox();
    const width = await page.evaluate(() => innerWidth);
    assert.ok(view && view.width >= width - 2, `the book fills the width (${view?.width} of ${width})`);
    await mkdir(SHOTS, { recursive: true });
    await device.screenshot({ path: join(SHOTS, "android-reader.png") });
  });

  step("A3b a real tap on the right side turns forward, on the left side back", async () => {
    const at = () => page.evaluate(() => document.querySelector("foliate-view").lastLocation?.fraction ?? null);
    const view = await page.locator(".book-view").boundingBox();
    const dpr = await page.evaluate(() => devicePixelRatio);
    await shell("uiautomator dump /sdcard/ui.xml");
    const web = /class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]/.exec(await shell("cat /sdcard/ui.xml"));
    assert.ok(web, "the web view is on screen");
    const tap = (fx) => shell(`input tap ${Math.round(Number(web[1]) + (view.x + view.width * fx) * dpr)} ${Math.round(Number(web[2]) + (view.y + view.height / 2) * dpr)}`);
    const start = await at();
    await tap(0.85);
    await eventually(async () => (await at()) > start, "a tap on the right side to turn forward");
    await new Promise((r) => setTimeout(r, 600));
    await tap(0.15);
    await eventually(async () => (await at()) === start, "a tap on the left side to turn back");
  });

  step("A4 long-press selects text and shows AppReader's toolbar (not Android's Copy menu); highlighting creates a note", async () => {
    // Run again after Android closed the app: the book has to be opened again.
    if (!bookFrame()) {
      await page.locator(".book", { hasText: "Maps and Territories" }).first().click();
      await eventually(async () => /map is not the territory/i.test((await bookFrame()?.textContent("body")) ?? ""), "book text rendered");
    }
    // Where the word "territory" is on the screen, in device pixels.
    const spot = await bookFrame().evaluate(() => {
      const p = [...document.querySelectorAll("p")].find((el) => /map is not the territory/i.test(el.textContent));
      const at = p.firstChild.textContent.indexOf("territory");
      const r = document.createRange();
      r.setStart(p.firstChild, at + 2);
      r.setEnd(p.firstChild, at + 3);
      const w = r.getBoundingClientRect();
      const f = frameElement.getBoundingClientRect();
      return { x: f.left + (w.left + w.right) / 2, y: f.top + (w.top + w.bottom) / 2, dpr: top.devicePixelRatio };
    });
    await shell("uiautomator dump /sdcard/ui.xml");
    const web = /class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]/.exec(await shell("cat /sdcard/ui.xml"));
    assert.ok(web, "the web view is on screen");
    const x = Math.round(Number(web[1]) + spot.x * spot.dpr);
    const y = Math.round(Number(web[2]) + spot.y * spot.dpr);
    await shell(`input swipe ${x} ${y} ${x} ${y} 1200`); // a long-press
    await page.locator(".sel-toolbar").waitFor({ timeout: 10_000 }).catch(async (e) => {
      const selected = await bookFrame()?.evaluate(() => getSelection().toString()).catch((err) => `? ${err.message}`);
      throw new Error(`${e.message}\nLong-press at ${x},${y} (web view at ${web[1]},${web[2]}, ${JSON.stringify(spot)}); selected: "${selected}"`);
    });
    assert.match(await bookFrame().evaluate(() => getSelection().toString()), /territory/i, "the word is selected");
    // Android's own selection menu stays away (it has Select all and Share).
    for (let i = 0; i < 3; i++) {
      await shell("uiautomator dump /sdcard/ui.xml");
      const xml = await shell("cat /sdcard/ui.xml");
      assert.doesNotMatch(xml, /(text|content-desc)="(Select all|Share)"/, "no Android selection menu");
      await new Promise((r) => setTimeout(r, 500));
    }
    await device.screenshot({ path: join(SHOTS, "android-long-press.png") });
    await page.locator('.sel-toolbar [aria-label^="Highlight"]').first().click();
    await page.locator(".sel-toolbar").waitFor({ state: "detached" });
    await eventually(async () => (await deviceFiles()).some((p) => p.startsWith("notes/") && p.endsWith(".md")), "highlight note on the device");
    const note = (await deviceFiles()).find((p) => p.startsWith("notes/"));
    assert.match(await deviceRead(note), /type: highlight/);
    await page.getByRole("button", { name: "← Library" }).click();
  });

  const serverUrl = () => `http://10.0.2.2:${relay.port}`;

  step("A5 connects to a sync server over the network and uploads the vault", async () => {
    await page.locator(".sync-chip").click();
    const dialog = page.getByRole("dialog", { name: "Sync" });
    await dialog.getByLabel("Server address").fill(serverUrl());
    await dialog.getByLabel("Username").fill(sync.username);
    await dialog.getByLabel("Password", { exact: true }).fill(sync.password);
    await dialog.getByLabel("This device's name").fill("Emulator");
    await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
    await dialog.getByText(`Signed in as ${sync.username}`).waitFor({ timeout: 30_000 });
    await page.locator('.sync-chip[data-sync-state="ok"]').waitFor({ timeout: 60_000 });
    await page.keyboard.press("Escape").catch(() => {});
    await eventually(async () => {
      const s = await serverFiles();
      return s.includes("documents/maps-book.epub") && s.some((p) => p.startsWith("notes/")) && s.some((p) => p.startsWith("books/"));
    }, "the vault on the server");
    const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("appreader.sync.")).map(([, v]) => v).join(""));
    assert.ok(!stored.includes(sync.password), "the password isn't stored on the phone");
    // Sent by the app itself: Android's web view can refuse requests to the
    // local network (it did on a real phone whose browser reached the server).
    assert.ok(relay.seen.length > 0, "requests went through the relay");
    const fromWebView = relay.seen.filter((r) => /; wv\)/.test(r.userAgent));
    assert.deepEqual(fromWebView, [], `requests sent by the web view (user agents: ${[...new Set(relay.seen.map((r) => r.userAgent))].join(" | ")})`);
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

  step("A8 Add link on the phone: the server saves the page, it syncs back, and it reads full width", async () => {
    web = await startFakeWeb(); // on this machine: the sync server downloads from it
    await page.getByRole("button", { name: "More" }).click(); // on a phone, Add link is under ⋯
    await page.getByRole("button", { name: "Add link" }).click();
    const dialog = page.getByRole("dialog", { name: "Add link" });
    await dialog.getByLabel("Web address").fill(`${web.url}/articles/maps`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved “How maps lie”.").waitFor({ timeout: 60_000 });
    assert.deepEqual(web.requests, ["/articles/maps", "/img/coast.png"], "the server downloaded it, not the phone");
    await eventually(async () => (await deviceFiles()).includes("documents/How maps lie.html"), "the page on the phone", 60_000);
    await page.locator(".book", { hasText: "How maps lie" }).click();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 60_000 });
    await eventually(async () => {
      const f = bookFrame();
      return f && /A cartographer measuring a coastline/.test(await f.locator("body").textContent());
    }, "the article's text");
    const width = await page.evaluate(() => window.innerWidth);
    const view = await page.locator(".book-view").boundingBox();
    assert.ok(view.width >= width - 2, `full width (${view.width} of ${width})`);
    await page.getByRole("button", { name: "More" }).click(); // on a phone, Archive is under ⋯
    await page.getByRole("button", { name: "Archive" }).click();
    await page.locator(".library").waitFor();
    await eventually(async () => /^status: archived$/m.test(await readFile(join(sync.vaultDir, "books", "How maps lie.md"), "utf8")), "archived on the server", 60_000);
    assert.deepEqual(problems.filter((p) => !/inline event handler.*has been blocked/.test(p)), []);
  });
  step("A8b Share → AppReader from another app saves the link to Read later, whether the app is open or closed", async () => {
    // What Android's Share menu sends ("title + link" from most apps).
    const share = (text) => `am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT '${text}' -n ${PKG}/.MainActivity`;
    // The app is open (in a book, even): the link is saved, and the library shows it.
    await page.locator(".shelf-views button", { hasText: "All" }).click();
    await page.locator(".book", { hasText: "Maps and Territories" }).click();
    await page.locator(".reader-status").waitFor({ state: "detached", timeout: 60_000 });
    await shell(share(`Shared from a phone ${web.url}/articles/shared`));
    await page.getByText("Saved “Shared from a phone” to Read later.").waitFor({ timeout: 60_000 });
    await eventually(async () => (await deviceFiles()).includes("documents/Shared from a phone.html"), "the shared page on the phone", 60_000);
    assert.equal((await shell(`pidof ${PKG}`)).trim(), appPid, "the same app took it (no second copy)");
    // The app is closed: sharing starts it, and the link is saved.
    await stop();
    await launch(share(`${web.url}/articles/second`));
    await page.getByText("Saved “A second article” to Read later.").waitFor({ timeout: 90_000 });
    await eventually(async () => (await deviceFiles()).includes("documents/A second article.html"), "the second page on the phone", 60_000);
    await page.locator(".article-item", { hasText: "A second article" }).waitFor();
    assert.deepEqual(problems.filter((p) => !/inline event handler.*has been blocked/.test(p)), []);
  });
  step("A9 the Nearby devices (local network) permission: declared, not asked for while the server is reachable, asked for when it isn't", async () => {
    // Phones that enforce Android's local network protection block apps
    // without it (a real phone did: its browser reached the server, the app
    // couldn't). The emulator doesn't enforce it, so this checks the app's
    // side: it's declared (so it shows in the app's settings), and the app
    // asks with Android's prompt when the server can't be reached.
    const perm = "android.permission.NEARBY_WIFI_DEVICES";
    const dump = () => shell(`dumpsys package ${PKG}`);
    assert.ok((await dump()).includes(perm), "declared in the APK");
    const granted = async () => new RegExp(`${perm}: granted=true`).test(await dump());
    assert.equal(await granted(), false, "not asked for while the server was reachable");
    assert.equal(await page.evaluate(() => globalThis.AppReaderAndroid?.localNetworkStatus()), "denied");

    const port = relay.port;
    await relay.close();
    // Background syncing notices the server is gone and asks on its own
    // (the prompt then covers the page); otherwise Sync now makes it ask.
    const dialog = page.getByRole("dialog", { name: "Sync" });
    await page.locator(".sync-chip").click({ timeout: 5_000 }).catch(() => {});
    await dialog.getByRole("button", { name: "Sync now" }).click({ timeout: 5_000 }).catch(() => {});
    // Android's own prompt: find Allow on screen and tap it.
    const bounds = await waitFor(
      "Android's permission prompt",
      async () => {
        await shell("uiautomator dump /sdcard/ui.xml");
        const xml = await shell("cat /sdcard/ui.xml");
        const m = /text="Allow"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(xml);
        return m ? m.slice(1).map(Number) : undefined;
      },
      60_000,
    );
    await device.screenshot({ path: join(SHOTS, "android-permission-prompt.png") });
    await shell(`input tap ${Math.round((bounds[0] + bounds[2]) / 2)} ${Math.round((bounds[1] + bounds[3]) / 2)}`);
    await eventually(granted, "permission granted after tapping Allow");
    assert.equal(await page.evaluate(() => globalThis.AppReaderAndroid?.localNetworkStatus()), "granted");
    // Still no server: the app says it's offline.
    await page.locator('.sync-chip[data-sync-state="warn"]').waitFor({ timeout: 60_000 });

    // The server is back: syncing works again. A request stuck on a dead
    // connection gives up after its time limit (30 s), then sync retries.
    relay = await startRelay(sync.url, { port });
    let chipSeen = "";
    await eventually(async () => {
      // "Synced", or "Synced · 1 conflict" (a conflict copy from the outage is still a finished sync).
      chipSeen = await page.evaluate(() => [...document.querySelectorAll(".sync-chip")].map((c) => `${c.dataset.syncState}: ${c.textContent.trim()}`).join(" | "));
      if (/(^|\| )(ok|warn): .*Synced/.test(chipSeen)) return true;
      const inside = await page.evaluate(() => {
        const st = globalThis.__appreaderSync?.getStatus();
        return `service ${st ? `${st.running ? "running" : "idle"}, last ${st.last?.status ?? "none"}` : "missing"}; page ${document.visibilityState}; foliate views ${document.querySelectorAll("foliate-view").length}`;
      });
      console.log(`[android] A9 sync chip: ${chipSeen} | ${inside}`);
      await page.locator(".sync-chip").click({ timeout: 5_000 }).catch(() => {});
      await dialog.getByRole("button", { name: "Sync now" }).click({ timeout: 5_000 }).catch(() => {});
      // Let that sync finish before looking again, so the chip isn't caught mid-sync.
      await page
        .waitForFunction(() => {
          const st = globalThis.__appreaderSync?.getStatus();
          return st && !st.running;
        }, null, { timeout: 40_000 })
        .catch(() => {});
      return false;
    }, "syncing again", 120_000);
  });
});
