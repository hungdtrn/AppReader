// Add link: saves a web page in the library (read later). With a sync server
// the server downloads and saves it (as for the browser extension), and sync
// brings it here. Without one, the desktop and phone apps download it
// themselves; the browser version can't (other sites don't let web pages
// read them).

import { type Document, type Vault, checkArticleUrl, extractArticle, fetchPage, inlineImages } from "@appreader/core";
import { isDesktop, isMobileApp } from "../platform/platform";
import type { SyncService } from "../sync/sync-service";

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

export interface SavedLink {
  title: string;
  duplicate: boolean;
  doc?: Document;
}

export const canSaveLinksHere = (sync?: SyncService | null) => !!sync?.getStatus().connected || isDesktop || isMobileApp;

export async function saveLink(vault: Vault, sync: SyncService | null | undefined, url: string, tags: string[] = []): Promise<SavedLink> {
  checkArticleUrl(url);
  const existing = await vault.findArticle(url);
  if (existing) return { title: existing.title, duplicate: true, doc: existing };
  if (sync?.getStatus().connected) {
    const saved = await sync.saveArticle(url, tags);
    return { title: saved.title, duplicate: saved.duplicate, doc: (await vault.findArticle(url)) ?? undefined };
  }
  if (isDesktop || isMobileApp) {
    const { fetch: appFetch } = await import("@tauri-apps/plugin-http");
    const page = await fetchPage(url, appFetch as typeof fetch);
    const article = await inlineImages(extractArticle(page, parse), parse, appFetch as typeof fetch);
    const { doc, duplicate } = await vault.saveArticle(article, { tags });
    return { title: doc.title, duplicate, doc };
  }
  throw new Error("The browser version can't download other websites' pages. Connect a sync server (Sync), or save pages with the AppReader browser extension.");
}
