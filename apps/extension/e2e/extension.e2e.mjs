// End-to-end tests of the browser extension: the Chrome build (dist/test)
// loaded into real Chromium, a real AppReader sync server, and a stand-in
// website. Run with `pnpm e2e` (needs `pnpm --filter @appreader/server build`).

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startFakeWeb } from "../../../tests/fake-web/server.mjs";
import { startSyncServer } from "../../../tests/sync-server/start.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const EXT = join(here, "..", "dist", "test");
const SHOTS = join(tmpdir(), "appreader-e2e-shots");
mkdirSync(SHOTS, { recursive: true });

let ctx, sw, extId, web, sync;
const problems = [];

const waitFor = async (fn, { message = "condition", timeout = 15000 } = {}) => {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() > end) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

// Errors in the extension's own pages (the stand-in website's pages have
// broken scripts on purpose).
const watch = (page) => {
  const ours = () => page.url().startsWith("chrome-extension://");
  page.on("pageerror", (e) => ours() && problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => ours() && m.type() === "error" && problems.push(`console: ${m.text()}`));
  return page;
};

/** Opens a page in a new tab and returns it with its tab id. */
async function openTab(url) {
  const page = watch(await ctx.newPage());
  await page.goto(url);
  // The tab's address can show up a moment after the page loads.
  const id = await waitFor(() => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url), { message: `tab id for ${url}` });
  return { page, id };
}

/** The toolbar popup for a tab (opened in its own tab: tests can't click the toolbar). */
async function popupFor(tabId) {
  const p = watch(await ctx.newPage());
  await p.setViewportSize({ width: 360, height: 400 });
  await p.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
  return p;
}

const vault = (...p) => join(sync.vaultDir, ...p);
const note = (title) => readFileSync(vault("books", `${title}.md`), "utf8");
const badge = (tabId) => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
const countOf = (path) => web.requests.filter((r) => r === path).length;

before(async () => {
  assert.ok(existsSync(join(EXT, "manifest.json")), "build the extension first (node build.mjs --test)");
  web = await startFakeWeb();
  sync = await startSyncServer();
  // Chromium's own headless mode ("chromium" channel) runs extensions.
  ctx = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  extId = new URL(sw.url()).host;
});

after(async () => {
  await ctx?.close();
  await sync?.stop();
  await web?.close();
});

const step = (name, fn) =>
  test(name, async () => {
    try {
      await fn();
    } catch (e) {
      for (const p of ctx.pages()) await p.screenshot({ path: join(SHOTS, `${name.split(" ")[0]}-${ctx.pages().indexOf(p)}.png`) }).catch(() => {});
      throw e;
    }
  });

describe("browser extension", { timeout: 300000 }, () => {
  step("E1 installing opens the options page; a wrong key or address explains itself; the admin key adds this browser as a device", async () => {
    const options = watch(await waitFor(() => ctx.pages().find((p) => p.url().endsWith("/options.html")), { message: "options page opened on install" }));
    await options.getByLabel("Sync server address").fill(sync.url);
    await options.getByLabel("Admin key (or a device key)").fill("ar_admin_wrong");
    await options.getByRole("button", { name: "Connect" }).click();
    await options.getByRole("alert").filter({ hasText: "Wrong admin key." }).waitFor();

    await options.getByLabel("Sync server address").fill("http://127.0.0.1:9");
    await options.getByRole("button", { name: "Connect" }).click();
    await options.getByRole("alert").filter({ hasText: "Can't reach your sync server at 127.0.0.1:9" }).waitFor();

    await options.getByLabel("Sync server address").fill(`${sync.url}/`);
    await options.getByLabel("Admin key (or a device key)").fill(sync.admin);
    await options.getByRole("button", { name: "Connect" }).click();
    await options.getByText(`Connected to ${sync.url}.`).waitFor();
    const stored = JSON.stringify(await sw.evaluate(() => chrome.storage.local.get(null)));
    assert.match(stored, /ar_dev_/, "keeps its own device key");
    assert.ok(!stored.includes(sync.admin), "never keeps the admin key");
    const devices = await (await fetch(`${sync.url}/api/devices`, { headers: { Authorization: `Bearer ${sync.admin}` } })).json();
    assert.deepEqual(devices.devices.map((d) => d.name), ["Browser extension"]);
    await options.close();
  });

  step("E2 the popup saves the page you're on, as shown, with tags; it lands in the vault with its picture", async () => {
    const { page, id } = await openTab(`${web.url}/articles/maps`);
    const popup = await popupFor(id);
    await popup.getByText("How maps lie — The Cartographer").waitFor();
    await popup.getByText("127.0.0.1").first().waitFor();
    await popup.getByLabel("Tags (optional)").fill("maps, #reading, maps");
    await popup.getByRole("button", { name: "Save" }).click();
    await popup.getByText("Saved “How maps lie”.").waitFor();
    await popup.getByText("It's in Read later in AppReader.").waitFor();
    await popup.screenshot({ path: join(SHOTS, "extension-popup.png") });
    const md = note("How maps lie");
    assert.match(md, /^tags: \[maps, reading\]$|^tags:\n  - maps\n  - reading$/m);
    assert.match(md, /^status: unread$/m);
    assert.match(md, new RegExp(`^url: ${web.url}/articles/maps$`, "m"));
    assert.match(readFileSync(vault("documents", "How maps lie.html"), "utf8"), /src="data:image\/png;base64,/);
    assert.equal(countOf("/articles/maps"), 1, "the page came from the tab, not downloaded again");
    await popup.close();
    await page.close();
  });

  step("E3 opening the popup on a saved page says so; saving again doesn't make a copy", async () => {
    const { page, id } = await openTab(`${web.url}/articles/maps?utm_source=newsletter#comments`);
    const popup = await popupFor(id);
    await popup.getByText("Already in your library: “How maps lie”.").waitFor();
    await popup.getByRole("button", { name: "Save again" }).click();
    await popup.getByText("Already saved: “How maps lie”.").waitFor();
    assert.equal(readdirSync(vault("documents")).filter((f) => f.startsWith("How maps lie")).length, 1);
    await popup.close();
    await page.close();
  });

  step("E4 Save page (menu or shortcut) sends the page as you see it: a members-only page is saved, not its sign-in page", async () => {
    await ctx.addCookies([{ name: "member", value: "1", url: web.url }]);
    const { page, id } = await openTab(`${web.url}/members/letter`);
    await page.getByText("Paragraph 3: every letter").waitFor();
    const r = await sw.evaluate((tab) => globalThis.appreaderTest.savePageInTab(tab), id);
    assert.deepEqual(r, { ok: true, message: "Saved “The members' letter”." });
    assert.equal(await badge(id), "✓");
    assert.match(readFileSync(vault("documents", "The members' letter.html"), "utf8"), /Paragraph 5: every letter/);
    assert.equal(countOf("/members/letter"), 1, "the server didn't download it (it would get the sign-in page)");
    await page.close();
  });

  step("E5 Save link: the server downloads the linked page (following redirects); a page with no article says why", async () => {
    const { page, id } = await openTab(`${web.url}/articles/vietnamese`);
    const r = await sw.evaluate(([url, tab]) => globalThis.appreaderTest.saveLink(url, tab), [`${web.url}/old-address`, id]);
    assert.deepEqual(r, { ok: true, message: "Saved “A second article”." });
    assert.ok(existsSync(vault("documents", "A second article.html")));
    assert.match(note("A second article"), new RegExp(`^url: ${web.url}/articles/second$`, "m"));

    const bad = await sw.evaluate(([url, tab]) => globalThis.appreaderTest.saveLink(url, tab), [`${web.url}/login`, id]);
    assert.equal(bad.ok, false);
    assert.match(bad.message, /no article text/);
    assert.equal(await badge(id), "!");
    const title = await sw.evaluate((tab) => chrome.action.getTitle({ tabId: tab }), id);
    assert.match(title, /no article text/, "the button's tooltip says why");
    await page.close();
  });

  step("E6 pages that aren't web pages can't be saved, and the popup says so", async () => {
    // A blank tab (the browser's own pages, the web store and other
    // extensions' pages are the same: no http/https address to save). The
    // extension isn't told such a tab's address at all.
    const page = await ctx.newPage();
    await page.goto("about:blank");
    const id = await waitFor(() => sw.evaluate(async () => (await chrome.tabs.query({})).filter((t) => !/^https?:/.test(t.url ?? "")).at(-1)?.id), { message: "the blank tab" });
    const popup = await popupFor(id);
    await popup.getByText("This page can't be saved. Only web pages (http and https) can.").waitFor();
    await popup.close();
    await page.close();
  });

  step("E7 a removed device: saving explains the key isn't accepted; Disconnect forgets it and the popup asks to connect", async () => {
    const devices = await (await fetch(`${sync.url}/api/devices`, { headers: { Authorization: `Bearer ${sync.admin}` } })).json();
    for (const d of devices.devices) await fetch(`${sync.url}/api/devices/${d.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${sync.admin}` } });
    const { page, id } = await openTab(`${web.url}/articles/vietnamese`);
    let popup = await popupFor(id);
    await popup.getByText("The sync server didn't accept this browser's key.", { exact: false }).first().waitFor();
    await popup.getByRole("button", { name: "Save" }).click();
    await popup.getByText("The sync server didn't accept this browser's key.", { exact: false }).first().waitFor();
    assert.ok(!existsSync(vault("books", "Bản đồ và lãnh thổ.md")));
    await popup.getByRole("button", { name: "Try again" }).waitFor();
    await popup.close();

    const options = watch(await ctx.newPage());
    await options.goto(`chrome-extension://${extId}/options.html`);
    await options.getByRole("button", { name: "Disconnect" }).click();
    await options.getByLabel("Sync server address").waitFor();
    assert.deepEqual(await sw.evaluate(() => chrome.storage.local.get(null)), {});
    popup = await popupFor(id);
    await popup.getByRole("button", { name: "Connect to your sync server" }).waitFor();
    await popup.close();
    await options.close();
    await page.close();
  });

  step("E8 the Firefox build has an add-on id and a background script; the store builds ask for no site access", async () => {
    const dist = join(here, "..", "dist");
    const ff = JSON.parse(readFileSync(join(dist, "firefox", "manifest.json"), "utf8"));
    const cr = JSON.parse(readFileSync(join(dist, "chrome", "manifest.json"), "utf8"));
    assert.equal(ff.browser_specific_settings.gecko.id, "extension@appreader.dev");
    assert.deepEqual(ff.background.scripts, ["background.js"]);
    assert.equal(cr.background.service_worker, "background.js");
    for (const m of [ff, cr]) {
      assert.equal(m.host_permissions, undefined, "no access to sites until you click");
      assert.deepEqual(m.permissions.sort(), ["activeTab", "contextMenus", "scripting", "storage"]);
    }
    // Expected failures in E1 (wrong key, unreachable server) and E5/E7 are
    // shown to the user; nothing else may log errors.
    const unexpected = problems.filter((p) => !/Failed to load resource|net::ERR_CONNECTION_REFUSED/.test(p));
    assert.deepEqual(unexpected, []);
  });
});
