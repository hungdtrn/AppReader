// Drives the real desktop app (Tauri, WebKitGTK) for end-to-end tests on Linux.
//
// - a virtual display (Xvfb) unless DISPLAY is already set
// - tauri-driver + WebKitWebDriver to control the app's webview
// - xdotool to operate the native GTK folder dialog, exactly as a person would
// - a throwaway HOME per run, so app data (localStorage, granted folders) starts clean
//   and survives app restarts within the run
//
// Requirements: xvfb, webkit2gtk-driver, xdotool, `cargo install tauri-driver`,
// and a built app: `pnpm tauri build --debug --no-bundle`.

import { execFile, spawn } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { remote } from "webdriverio";

const run = promisify(execFile);
const here = new URL(".", import.meta.url).pathname;

export const APP_BINARY = process.env.APPREADER_BIN ?? resolve(here, "../src-tauri/target/debug/appreader");
export const FIXTURES = resolve(here, "../../../tests/fixtures");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForPort(port, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const ok = await new Promise((res) => {
      const s = connect(port, "127.0.0.1", () => {
        s.end();
        res(true);
      });
      s.on("error", () => res(false));
    });
    if (ok) return;
    await sleep(200);
  }
  throw new Error(`Nothing listening on port ${port}`);
}

/** Starts the display and tauri-driver. Call once per test file. */
export async function startHarness() {
  if (!existsSync(APP_BINARY)) throw new Error(`App not built: ${APP_BINARY}. Run: pnpm tauri build --debug --no-bundle`);
  const children = [];
  const env = { ...process.env };

  if (!env.DISPLAY) {
    const display = `:${90 + Math.floor(Math.random() * 9)}`;
    children.push(spawn("Xvfb", [display, "-screen", "0", "1280x900x24", "-nolisten", "tcp"], { stdio: "ignore" }));
    env.DISPLAY = display;
    await sleep(800);
  }

  // Fresh home: the app keeps localStorage and its persisted folder access here.
  const home = mkdtempSync(join(tmpdir(), "appreader-e2e-home-"));
  Object.assign(env, { HOME: home, XDG_DATA_HOME: join(home, ".local/share"), XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache") });
  // Use GTK's own dialog, not the desktop portal (none in CI).
  env.GTK_USE_PORTAL = "0";

  const port = 4444;
  const driverBin = existsSync(join(homedir(), ".cargo/bin/tauri-driver")) ? join(homedir(), ".cargo/bin/tauri-driver") : "tauri-driver";
  const driver = spawn(driverBin, ["--port", String(port)], { env, stdio: ["ignore", "ignore", "pipe"] });
  let driverLog = "";
  driver.stderr.on("data", (d) => (driverLog += d));
  children.push(driver);
  await waitForPort(port);

  return {
    env,
    home,
    driverLog: () => driverLog,
    /** Launches the app and returns a WebdriverIO browser for its window. */
    async launch() {
      const browser = await remote({
        hostname: "127.0.0.1",
        port,
        logLevel: "error",
        capabilities: { "tauri:options": { application: APP_BINARY }, "wdio:enforceWebDriverClassic": true },
      });
      await browser.setTimeout({ implicit: 0 });
      return browser;
    },
    async stop() {
      for (const c of children.reverse()) c.kill();
      await sleep(300);
    },
    /** Types a folder path into the open GTK "Choose your vault folder" dialog and confirms it. */
    async pickFolderInDialog(folder) {
      const xenv = { env };
      const { stdout } = await run("xdotool", ["search", "--sync", "--onlyvisible", "--name", "Choose your vault folder"], { ...xenv, timeout: 15000 });
      const win = stdout.trim().split("\n").pop();
      const isOpen = () =>
        run("xdotool", ["search", "--onlyvisible", "--name", "Choose your vault folder"], xenv).then(
          () => true,
          () => false,
        );
      // GTK ignores synthetic per-window events, so send real (XTEST) input,
      // as a mouse and keyboard would. The dialog opens on "Recent", where
      // "Open" is disabled: go to Home first, type the path, press Enter to
      // move into the folder, then click "Open".
      const geo = await run("xdotool", ["getwindowgeometry", "--shell", win], xenv);
      const g = Object.fromEntries(geo.stdout.trim().split("\n").map((l) => l.split("=")));
      const [x, y, w, h] = [Number(g.X), Number(g.Y), Number(g.WIDTH), Number(g.HEIGHT)];
      const click = async (cx, cy) => {
        await run("xdotool", ["mousemove", "--sync", String(cx), String(cy)], xenv);
        await run("xdotool", ["click", "1"], xenv);
        await sleep(400);
      };
      await run("xdotool", ["windowfocus", "--sync", win], xenv).catch(() => {});
      await sleep(400);
      await click(x + 60, y + 59); // sidebar: Home
      await run("xdotool", ["key", "ctrl+l"], xenv);
      await sleep(300);
      await run("xdotool", ["type", "--delay", "10", `${folder.replace(/\/$/, "")}/`], xenv);
      await sleep(500);
      await run("xdotool", ["key", "Return"], xenv);
      await sleep(800);
      await click(x + w - 50, y + h - 24); // bottom-right button: Open
      for (let i = 0; i < 10; i++) {
        if (!(await isOpen())) return;
        await sleep(300);
      }
      throw new Error("Folder dialog did not close");
    },
    /** Saves a screenshot of the whole virtual screen (useful when a test fails). */
    async screenshot(path) {
      await run("import", ["-window", "root", path], { env }).catch(() => {});
    },
  };
}

/** Waits until fn() returns a truthy value, polling. Returns that value. */
export async function waitFor(fn, { timeout = 15000, interval = 250, message = "condition" } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${message}${last instanceof Error ? `: ${last.message}` : ""}`);
}
