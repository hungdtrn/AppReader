// The toolbar popup: save the page you're on, with optional tags.
import { ApiError, getSettings, isSavable, isSaved, parseTags, saveTab } from "./api";

const main = document.getElementById("main")!;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const e = Object.assign(document.createElement(tag), props) as HTMLElementTagNameMap[K];
  e.append(...children);
  return e;
};

const show = (...nodes: Node[]) => main.replaceChildren(...nodes);
const message = (e: unknown) => (e instanceof ApiError ? e.message : `Something went wrong: ${(e as Error).message}`);

async function currentTab(): Promise<chrome.tabs.Tab | undefined> {
  // ?tab=<id> opens the popup for a given tab (tests open it in a tab of its own).
  const id = Number(new URLSearchParams(location.search).get("tab"));
  if (id) return chrome.tabs.get(id);
  return (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
}

async function start() {
  const settings = await getSettings();
  if (!settings) {
    const open = el("button", { className: "primary", type: "button", textContent: "Connect to your sync server" });
    open.onclick = () => chrome.runtime.openOptionsPage().then(() => window.close());
    return show(el("p", {}, "Pages are saved through your own AppReader sync server. Connect the extension to it first."), el("div", { className: "row" }, open));
  }
  const tab = await currentTab();
  if (!tab || !isSavable(tab.url)) return show(el("p", { className: "muted" }, "This page can't be saved. Only web pages (http and https) can."));

  const url = tab.url!;
  const host = new URL(url).host.replace(/^www\./, "");
  const title = el("p", { className: "page-title", textContent: tab.title || url });
  const site = el("p", { className: "page-site", textContent: host });
  const status = el("p", { className: "muted", textContent: "" });
  status.setAttribute("role", "status");
  const tags = el("input", { type: "text", id: "tags", placeholder: "maps, to-think-about" });
  const tagsLabel = el("label", {}, "Tags (optional)", tags);
  const save = el("button", { className: "primary", type: "submit", textContent: "Save" });
  const form = el("form", {}, tagsLabel, el("div", { className: "row" }, save));
  show(title, site, status, form);
  tags.focus();

  isSaved(settings, url)
    .then((r) => {
      if (r.saved && !save.disabled) {
        status.className = "muted";
        status.textContent = `Already in your library${r.title ? `: “${r.title}”` : ""}.`;
        save.textContent = "Save again";
      }
    })
    .catch((e) => {
      status.className = "error";
      status.textContent = message(e);
    });

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    save.disabled = true;
    tags.disabled = true;
    save.textContent = "Saving…";
    status.className = "muted";
    status.textContent = "";
    try {
      const r = await saveTab(settings, tab, parseTags(tags.value));
      status.className = "ok";
      status.textContent = r.duplicate ? `Already saved: “${r.title}”.` : `Saved “${r.title}”.`;
      form.replaceWith(el("p", { className: "muted small", textContent: "It's in Read later in AppReader." }));
      setTimeout(() => window.close(), 2500);
    } catch (e) {
      status.className = "error";
      status.textContent = message(e);
      save.disabled = false;
      tags.disabled = false;
      save.textContent = "Try again";
    }
  };
}

start().catch((e) => show(el("p", { className: "error", textContent: message(e) })));
