// Builds the extension for Chromium browsers (Chrome, Edge, Brave…) and for
// Firefox into dist/chrome and dist/firefox. The two differ only in the
// manifest: Firefox runs the background script as a page script and needs an
// add-on id.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version;
const icons = join(here, "..", "desktop", "src-tauri", "icons");

const manifest = (target) => ({
  manifest_version: 3,
  name: "AppReader",
  short_name: "AppReader",
  version,
  description: "Save web pages to read later in AppReader, through your own AppReader sync server.",
  icons: { 32: "icons/32.png", 64: "icons/64.png", 128: "icons/128.png" },
  action: { default_title: "Save to AppReader", default_popup: "popup.html", default_icon: { 32: "icons/32.png", 64: "icons/64.png" } },
  options_ui: { page: "options.html", open_in_tab: true },
  // activeTab + scripting: read the page you're on, only when you ask
  // (button, menu or shortcut). No access to any site otherwise.
  permissions: ["storage", "activeTab", "scripting", "contextMenus"],
  commands: {
    "save-page": { suggested_key: { default: "Alt+Shift+S" }, description: "Save this page to AppReader" },
  },
  ...(target === "firefox"
    ? {
        background: { scripts: ["background.js"], type: "module" },
        browser_specific_settings: { gecko: { id: "extension@appreader.dev", strict_min_version: "121.0" } },
      }
    : { background: { service_worker: "background.js", type: "module" }, minimum_chrome_version: "116" }),
  ...(target === "test" ? { host_permissions: ["http://127.0.0.1/*"] } : {}),
});

// `--test` also builds dist/test: the Chrome build plus access to pages on
// 127.0.0.1. Clicking the toolbar button gives the extension the page you're
// on (activeTab); automated tests can't click it, so they get this instead.
const targets = process.argv.includes("--test") ? ["chrome", "firefox", "test"] : ["chrome", "firefox"];
for (const target of targets) {
  const out = join(here, "dist", target);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "icons"), { recursive: true });
  await build({
    entryPoints: ["background", "popup", "options"].map((n) => join(here, "src", `${n}.ts`)),
    bundle: true,
    format: "esm",
    target: ["chrome116", "firefox121"],
    outdir: out,
    logLevel: "warning",
  });
  cpSync(join(here, "static"), out, { recursive: true });
  for (const size of [32, 64, 128]) cpSync(join(icons, `${size}x${size}.png`), join(out, "icons", `${size}.png`));
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest(target), null, 2) + "\n");
}
console.log(`built AppReader extension ${version} → dist/chrome, dist/firefox`);
