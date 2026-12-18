// Saving web pages on the server ("read later"): the browser extension sends
// the page it is showing, or just a link, and the server cleans it into an
// article and writes it into the vault like any other file. Devices then get
// it through sync. See docs/DESIGN.md (v3).
//
//   POST /api/articles        { url, html?, title?, tags? }  save (fetches the page if no html)
//   GET  /api/articles?url=…  is this page saved?

import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { DOMParser } from "linkedom";
import {
  type Article,
  ArticleError,
  type SavedArticle,
  extractArticle,
  fetchPage,
  findSavedArticle,
  inlineImages,
  saveArticle,
} from "@appreader/core/article";
import type { DirEntry, FileStat, VaultFS } from "@appreader/core/fs";
import { isSyncablePath } from "@appreader/core/sync/paths";
import { type Store, SyncError } from "./store";

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html") as unknown as Document;

/** The server's vault as a VaultFS: reads from the folder, writes through the store (new revisions). */
export class StoreFS implements VaultFS {
  readonly name = "server";
  constructor(private readonly store: Store) {}

  private abs(path: string): string {
    return join(this.store.vaultDir, ...path.split("/").filter(Boolean));
  }
  readText(path: string): Promise<string> {
    return fsp.readFile(this.abs(path), "utf8");
  }
  async readBinary(path: string): Promise<Uint8Array> {
    return new Uint8Array(await fsp.readFile(this.abs(path)));
  }
  async writeText(path: string, data: string): Promise<void> {
    await this.store.writeLocal(path, new TextEncoder().encode(data));
  }
  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    await this.store.writeLocal(path, data);
  }
  async list(dir: string): Promise<DirEntry[]> {
    try {
      const entries = await fsp.readdir(this.abs(dir), { withFileTypes: true });
      return entries
        .filter((e) => isSyncablePath(dir ? `${dir}/${e.name}` : e.name))
        .map((e) => ({ name: e.name, kind: e.isDirectory() ? ("directory" as const) : ("file" as const) }));
    } catch {
      return [];
    }
  }
  async exists(path: string): Promise<boolean> {
    // A name that only differs in case counts as taken (it would clash on Windows and macOS).
    try {
      await fsp.access(this.abs(path));
      return true;
    } catch {
      const dir = path.split("/").slice(0, -1).join("/");
      const name = path.split("/").pop()!.toLowerCase();
      return (await this.list(dir)).some((e) => e.name.toLowerCase() === name);
    }
  }
  async mkdir(): Promise<void> {
    // Folders appear with their first file.
  }
  remove(path: string): Promise<void> {
    return this.store.removeLocal(path);
  }
  async stat(path: string): Promise<FileStat> {
    const st = await fsp.stat(this.abs(path));
    return { size: st.size, mtime: Math.floor(st.mtimeMs) };
  }
}

export interface ArticleOptions {
  /** How pages and images are downloaded (tests use a local web server). */
  fetch?: typeof fetch;
  /** Largest page accepted from the extension, in bytes. */
  maxPageBytes?: number;
}

/** Saves one page at a time, so two saves of the same page can't both write it. */
export class ArticleService {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly fs: StoreFS;
  private readonly fetchImpl: typeof fetch;

  constructor(
    store: Store,
    private readonly opts: ArticleOptions = {},
  ) {
    this.fs = new StoreFS(store);
    this.fetchImpl = opts.fetch ?? fetch;
  }

  get maxPageBytes(): number {
    return this.opts.maxPageBytes ?? 15 * 1024 * 1024;
  }

  private alone<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  find(url: string): Promise<SavedArticle | null> {
    return findSavedArticle(this.fs, url);
  }

  /** Cleans and saves a page. `html` is the page as the browser showed it; without it, the server downloads it. */
  async save(input: { url: string; html?: string; title?: string; tags?: string[] }): Promise<SavedArticle & { article: Pick<Article, "url" | "minutes" | "siteName"> }> {
    // Already saved? Then there's nothing to download.
    const before = await this.find(input.url);
    if (before) return { ...before, article: { url: input.url, minutes: 0 } };
    const page = input.html ? { url: input.url, html: input.html, title: input.title } : await fetchPage(input.url, this.fetchImpl);
    let article = extractArticle(page, parse);
    article = await inlineImages(article, parse, this.fetchImpl);
    const saved = await this.alone(() => saveArticle(this.fs, article, { tags: input.tags }));
    return { ...saved, article: { url: article.url, minutes: article.minutes, siteName: article.siteName } };
  }
}

/** HTTP status for a failed save. */
export function articleErrorStatus(e: unknown): { status: number; code: string; message: string } | null {
  if (e instanceof ArticleError) {
    const status = e.code === "bad_url" ? 400 : e.code === "too_large" ? 413 : e.code === "fetch_failed" ? 502 : 422;
    return { status, code: e.code, message: e.message };
  }
  if (e instanceof SyncError) return { status: e.status, code: e.code, message: e.message };
  return null;
}
