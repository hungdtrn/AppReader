// Keeps the search index in step with the vault: indexes new or changed
// books and notes, drops deleted ones, then fills in embeddings in the
// background. The index is saved per device (IndexStore), never in the vault.

import { type Block, type Chunk, chunkNote, packBlocks } from "./chunk";
import type { VaultFS } from "./fs";
import type { Highlight } from "./highlights";
import { linkName } from "./links";
import { joinPath } from "./paths";
import { type Embedder, type IndexSnapshot, type SearchHit, SearchIndex, type SearchOptions } from "./search";
import { VAULT_DIRS, type Document, type Vault } from "./vault";

/** Reads a book's text as blocks (the app does this with its reader engine). */
export type BookTextReader = (doc: Document) => Promise<Block[]>;

/** Where the index is kept on this device. */
export interface IndexStore {
  load(): Promise<IndexSnapshot | null>;
  save(snapshot: IndexSnapshot): Promise<void>;
}

export interface IndexStatus {
  state: "idle" | "indexing" | "embedding";
  /** Items done / total in the current step. */
  done: number;
  total: number;
  /** Number of chunks in the index, and how many have vectors. */
  chunks: number;
  embedded: number;
  /** Last error, if a book or note could not be read. */
  error?: string;
}

const EMBED_BATCH = 16;
const SAVE_EVERY_MS = 5000;

/** Folders that are never searched for notes. */
const SKIP_DIRS = new Set([VAULT_DIRS.books, VAULT_DIRS.documents, "node_modules"]);

/** Every Markdown file in the vault, outside books/, documents/ and hidden folders. */
export async function listMarkdownFiles(fs: VaultFS, dir = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.list(dir)) {
    if (e.name.startsWith(".")) continue;
    const path = dir ? joinPath(dir, e.name) : e.name;
    if (e.kind === "directory") {
      if (!(dir === "" && SKIP_DIRS.has(e.name as never))) out.push(...(await listMarkdownFiles(fs, path)));
    } else if (/\.md$/i.test(e.name)) out.push(path);
  }
  return out;
}

export class Indexer {
  index = new SearchIndex();
  status: IndexStatus = { state: "idle", done: 0, total: 0, chunks: 0, embedded: 0 };
  private listeners = new Set<(s: IndexStatus) => void>();
  private running: Promise<void> | null = null;
  private again = false;
  private dirtySince = 0;
  private stopped = false;

  constructor(
    private readonly vault: Vault,
    private readonly readBook: BookTextReader,
    private readonly embedder: Embedder | null = null,
    private readonly store: IndexStore | null = null,
  ) {}

  /** Loads the saved index (if any) and starts bringing it up to date. */
  async start(): Promise<void> {
    const saved = await this.store?.load().catch(() => null);
    if (saved) this.index = SearchIndex.fromSnapshot(saved);
    const model = this.embedder?.model ?? null;
    if (this.index.model !== model) this.index.clearVectors(model);
    this.emit({});
    void this.refresh();
  }

  stop(): void {
    this.stopped = true;
  }

  onStatus(fn: (s: IndexStatus) => void): () => void {
    this.listeners.add(fn);
    fn(this.status);
    return () => this.listeners.delete(fn);
  }

  private emit(patch: Partial<IndexStatus>) {
    this.status = { ...this.status, ...patch, chunks: this.index.size, embedded: this.index.embeddedCount };
    for (const fn of this.listeners) fn(this.status);
  }

  /** Checks the vault for changes and updates the index. Safe to call often (e.g. when the window gets focus). */
  refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let failures = 0;
      do {
        this.again = false;
        try {
          await this.sync();
          await this.embedPending();
        } catch (e) {
          // E.g. a note deleted while the folder was being listed: try again
          // once or twice, then report it instead of failing silently.
          if (++failures <= 2) this.again = true;
          else this.emit({ error: `Indexing: ${e instanceof Error ? e.message : e}` });
        }
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.running = null;
      this.emit({ state: "idle", done: 0, total: 0 });
    });
    return this.running;
  }

  /** Re-indexes one note right away (after the app wrote it). */
  async noteChanged(path: string): Promise<void> {
    const fs = this.vault.fs;
    try {
      if (!(await fs.exists(path))) this.index.removeSource(path);
      else {
        const st = await fs.stat(path);
        this.index.setSource(path, `${st.size}:${st.mtime}`, chunkNote(path, await fs.readText(path)));
      }
    } catch (e) {
      // Deleted while we were reading it (e.g. a highlight undone at once).
      if (await fs.exists(path).catch(() => false)) throw e;
      this.index.removeSource(path);
    }
    this.markDirty();
    this.emit({});
    void this.refresh(); // embed it
  }

  private async sync(): Promise<void> {
    const fs = this.vault.fs;
    const seen = new Set<string>();
    const docs = await this.vault.listDocuments();
    const notes = await listMarkdownFiles(fs);
    const total = docs.length + notes.length;
    let done = 0;
    this.emit({ state: "indexing", done, total });

    for (const doc of docs) {
      if (this.stopped) return;
      seen.add(doc.id);
      try {
        const st = await fs.stat(doc.source);
        const version = `${st.size}:${st.mtime}:${doc.title}`;
        if (this.index.sourceVersion(doc.id) !== version) {
          const blocks = await this.readBook(doc);
          this.index.setSource(doc.id, version, packBlocks(doc.id, { title: doc.title, documentId: doc.id }, blocks));
          this.markDirty();
        }
      } catch (e) {
        this.emit({ error: `${doc.title}: ${e instanceof Error ? e.message : e}` });
      }
      this.emit({ done: ++done });
    }

    for (const path of notes) {
      if (this.stopped) return;
      seen.add(path);
      try {
        const st = await fs.stat(path);
        const version = `${st.size}:${st.mtime}`;
        if (this.index.sourceVersion(path) !== version) {
          this.index.setSource(path, version, chunkNote(path, await fs.readText(path)));
          this.markDirty();
        }
      } catch (e) {
        // A note deleted while we were reading it is simply gone, not an error.
        if (await fs.exists(path).catch(() => true)) this.emit({ error: `${path}: ${e instanceof Error ? e.message : e}` });
        else seen.delete(path);
      }
      this.emit({ done: ++done });
    }

    for (const id of this.index.sourceIds()) {
      if (!seen.has(id)) {
        this.index.removeSource(id);
        this.markDirty();
      }
    }
    await this.save(true);
  }

  private async embedPending(): Promise<void> {
    if (!this.embedder) return;
    const pending = this.index.unembedded();
    if (!pending.length) return;
    let done = 0;
    this.emit({ state: "embedding", done, total: pending.length });
    for (let i = 0; i < pending.length; i += EMBED_BATCH) {
      if (this.stopped || this.again) break; // a refresh came in: sync first
      const batch = pending.slice(i, i + EMBED_BATCH).filter((c) => this.index.getChunk(c.id));
      if (!batch.length) continue;
      try {
        const vectors = await this.embedder.embed(
          batch.map((c) => [c.title, c.section, c.text].filter(Boolean).join("\n")),
          "passage",
        );
        batch.forEach((c, j) => {
          const v = vectors[j];
          if (v) this.index.setVector(c.id, v);
        });
      } catch (e) {
        this.emit({ error: `Embedding: ${e instanceof Error ? e.message : e}` });
        break;
      }
      done += batch.length;
      this.markDirty();
      this.emit({ done });
      await this.save(false);
    }
    await this.save(true);
  }

  private markDirty() {
    if (!this.dirtySince) this.dirtySince = Date.now();
  }

  private async save(force: boolean) {
    if (!this.store || !this.dirtySince) return;
    if (!force && Date.now() - this.dirtySince < SAVE_EVERY_MS) return;
    this.dirtySince = 0;
    await this.store.save(this.index.toSnapshot()).catch((e) => this.emit({ error: `Saving index: ${e}` }));
  }

  /** Hybrid search. Meaning-based search is used once embeddings exist. */
  async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    let vector: Float32Array | null = null;
    if (this.embedder && this.index.embeddedCount > 0 && query.trim()) {
      vector = (await this.embedder.embed([query], "query").catch(() => []))[0] ?? null;
    }
    return this.index.search(query, vector, options, this.embedder?.minSimilarity);
  }

  /**
   * Notes and highlights related to a highlight, best first, one result per
   * note, leaving out the highlight itself. Used for the Related list.
   */
  related(h: Pick<Highlight, "quote" | "comment" | "notePath">, options: { limit?: number; offset?: number; query?: string } = {}) {
    const query = options.query?.trim() || [h.quote, h.comment].filter(Boolean).join("\n");
    return this.search(query, {
      kinds: ["highlight", "note"],
      excludeSources: [h.notePath],
      onePerSource: true,
      limit: options.limit ?? 5,
      offset: options.offset ?? 0,
    });
  }

  /** The indexed note (first chunk) that a [[link name]] points to, if any. */
  noteByLinkName(name: string): Chunk | undefined {
    for (const id of this.index.sourceIds()) {
      if (id.endsWith(".md") && linkName(id) === name) return this.index.chunksOf(id)[0];
    }
    return undefined;
  }
}
