import { ObservedFS, Vault } from "@appreader/core";
import { BrowserFS } from "./browser-fs";
import { idbDelete, idbGet, idbSet } from "./idb";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** True inside the phone app (Tauri on Android or iOS). */
export const isMobileApp = isTauri && typeof navigator !== "undefined" && /Android|iPhone|iPad/i.test(navigator.userAgent);

/** True inside the Tauri desktop app. */
export const isDesktop = isTauri && !isMobileApp;

/** True if the browser can open a real folder (Chrome/Edge desktop). */
export const canPickFolder = !isDesktop && typeof window !== "undefined" && "showDirectoryPicker" in window;

/** True if the browser has private file storage (OPFS). */
export const hasBrowserStorage =
  typeof navigator !== "undefined" && !!navigator.storage && "getDirectory" in navigator.storage;

type RememberedVault =
  | { kind: "folder"; handle: FileSystemDirectoryHandle }
  | { kind: "opfs" }
  | { kind: "desktop"; path: string };

const LAST_VAULT = "lastVault";
const DESKTOP_KEY = "appreader.lastVaultPath";

async function remember(v: RememberedVault): Promise<void> {
  if (v.kind === "desktop") localStorage.setItem(DESKTOP_KEY, v.path);
  else await idbSet(LAST_VAULT, v);
}

/**
 * On phones the vault is a folder in the app's own storage (phones don't let
 * apps use any folder freely): it opens without asking, and sync fills it.
 */
async function openMobileVault(): Promise<Vault> {
  const { appDataDir, join } = await import("@tauri-apps/api/path");
  const { mkdir } = await import("@tauri-apps/plugin-fs");
  const { TauriFS } = await import("./tauri-fs");
  const path = await join(await appDataDir(), "vault");
  await mkdir(path, { recursive: true });
  return Vault.open(new ObservedFS(new TauriFS(path, "AppReader")));
}

export async function forgetVault(): Promise<void> {
  if (isDesktop) localStorage.removeItem(DESKTOP_KEY);
  else await idbDelete(LAST_VAULT);
}

/** Asks the user for a folder and opens it as a vault. Null if cancelled. */
export async function pickVault(): Promise<Vault | null> {
  if (isDesktop) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    // recursive: grant access to everything inside the folder, not just its
    // direct children (otherwise .appreader/vault.json etc. are forbidden).
    const path = await open({ directory: true, recursive: true, multiple: false, title: "Choose your vault folder" });
    if (typeof path !== "string") return null;
    return openDesktopVault(path);
  }
  try {
    const handle = await window.showDirectoryPicker({ id: "appreader-vault", mode: "readwrite" });
    await remember({ kind: "folder", handle });
    return Vault.open(new ObservedFS(new BrowserFS(handle)));
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") return null;
    throw e;
  }
}

/** Opens a vault in the browser's private storage (no folder access needed). */
export async function openBrowserStorageVault(): Promise<Vault> {
  const root = await navigator.storage.getDirectory();
  await navigator.storage.persist?.().catch(() => false);
  await remember({ kind: "opfs" });
  return Vault.open(new ObservedFS(new BrowserFS(root, "Browser storage")));
}

async function openDesktopVault(path: string): Promise<Vault> {
  const { TauriFS } = await import("./tauri-fs");
  const vault = await Vault.open(new ObservedFS(new TauriFS(path)));
  await remember({ kind: "desktop", path });
  return vault;
}

export type RestoreResult =
  | { status: "opened"; vault: Vault }
  /** A folder was used before, but the browser needs a click to grant access again. */
  | { status: "needs-permission"; name: string; reopen: () => Promise<Vault | null> }
  | { status: "none" };

/** Reopens the last vault, if any. */
export async function restoreVault(): Promise<RestoreResult> {
  if (isMobileApp) return { status: "opened", vault: await openMobileVault() };
  if (isDesktop) {
    const path = localStorage.getItem(DESKTOP_KEY);
    if (!path) return { status: "none" };
    try {
      return { status: "opened", vault: await openDesktopVault(path) };
    } catch {
      return { status: "none" };
    }
  }

  const last = await idbGet<RememberedVault>(LAST_VAULT).catch(() => undefined);
  if (!last) return { status: "none" };
  if (last.kind === "opfs" && hasBrowserStorage) return { status: "opened", vault: await openBrowserStorageVault() };
  if (last.kind !== "folder") return { status: "none" };

  const handle = last.handle;
  if ((await handle.queryPermission({ mode: "readwrite" })) === "granted") {
    return { status: "opened", vault: await Vault.open(new ObservedFS(new BrowserFS(handle))) };
  }
  return {
    status: "needs-permission",
    name: handle.name,
    reopen: async () => {
      if ((await handle.requestPermission({ mode: "readwrite" })) !== "granted") return null;
      return Vault.open(new ObservedFS(new BrowserFS(handle)));
    },
  };
}
