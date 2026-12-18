import { parseMarkdown, stringifyMarkdown, updateFrontmatter } from "./frontmatter";
import type { VaultFS } from "./fs";
import { appendDiscussion } from "./ask";
import { type Article, type SaveArticleOptions, type SavedArticle, cleanTags, findSavedArticle, saveArticle } from "./article";
import { type Highlight, type HighlightPatch, HighlightStore, type NewHighlight } from "./highlights";
import { newId } from "./ids";
import { extname, joinPath, safeFileName, stripExtension } from "./paths";

/** Book formats the reader will open (via foliate-js / pdf.js). */
export const DOCUMENT_FORMATS = ["epub", "pdf", "mobi", "azw3", "fb2", "cbz", "html"] as const;
export type DocumentFormat = (typeof DOCUMENT_FORMATS)[number];

export function isDocumentFormat(ext: string): ext is DocumentFormat {
  return (DOCUMENT_FORMATS as readonly string[]).includes(ext);
}

export const VAULT_DIRS = {
  documents: "documents",
  notes: "notes",
  books: "books",
  app: ".appreader",
} as const;

const VAULT_MARKER = ".appreader/vault.json";

/** A source you read. Stored as the frontmatter of its book note in books/. */
export interface Document {
  id: string;
  format: DocumentFormat;
  title: string;
  author?: string;
  /** Vault-relative path of the source file, e.g. "documents/book.epub". */
  source: string;
  /** Reading progress, 0–1. */
  progress: number;
  /** Where you stopped reading: an EPUB CFI (or the reader's equivalent for other formats). */
  position?: string;
  /** ISO date the document was added. */
  added: string;
  /** Vault-relative path of the book note. */
  notePath: string;
  // Web articles (read later) also have:
  /** The page's address. */
  url?: string;
  /** Site name, e.g. "The Verge". */
  site?: string;
  excerpt?: string;
  /** Minutes to read. */
  minutes?: number;
  /** "unread" (in Read later) or "archived" (read, kept). Books have none. */
  status?: "unread" | "archived";
  tags?: string[];
  /** ISO time the article was saved. */
  saved?: string;
}

interface BookNoteData {
  id?: unknown;
  type?: unknown;
  format?: unknown;
  title?: unknown;
  author?: unknown;
  source?: unknown;
  progress?: unknown;
  position?: unknown;
  added?: unknown;
  url?: unknown;
  site?: unknown;
  excerpt?: unknown;
  minutes?: unknown;
  status?: unknown;
  tags?: unknown;
  saved?: unknown;
}

/** Book note fields the app may change. */
export type DocumentPatch = Partial<Pick<Document, "title" | "author" | "progress" | "position" | "status" | "tags">>;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * A vault is a folder of plain files: the source of truth for documents and
 * notes. See docs/DESIGN.md.
 */
export class Vault {
  private readonly highlightStore: HighlightStore;
  /** Read-modify-write of one file at a time, so two changes can't overwrite each other. */
  private readonly locks = new Map<string, Promise<unknown>>();

  private constructor(readonly fs: VaultFS) {
    this.highlightStore = new HighlightStore(
      fs,
      VAULT_DIRS.notes,
      (dir, base, ext) => this.uniquePath(dir, base, ext),
      (path, fn) => this.withFile(path, fn),
    );
  }

  /** Runs `fn` after any earlier change to the same file has finished. */
  withFile<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(path) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    this.locks.set(path, settled);
    void settled.then(() => {
      if (this.locks.get(path) === settled) this.locks.delete(path);
    });
    return next;
  }

  /** Stable id of this vault (from .appreader/vault.json), used to keep per-device data such as the search index. */
  id = "";

  /** Opens a folder as a vault, creating the vault layout if it is missing. */
  static async open(fs: VaultFS): Promise<Vault> {
    for (const dir of Object.values(VAULT_DIRS)) await fs.mkdir(dir);
    let info: Record<string, unknown> = {};
    if (await fs.exists(VAULT_MARKER)) {
      try {
        info = JSON.parse(await fs.readText(VAULT_MARKER));
      } catch {
        info = {};
      }
    }
    if (typeof info.id !== "string" || !info.id) {
      info = { version: 1, created: today(), ...info, id: newId("v") };
      await fs.writeText(VAULT_MARKER, `${JSON.stringify(info, null, 2)}\n`);
    }
    const vault = new Vault(fs);
    vault.id = info.id as string;
    return vault;
  }

  get name(): string {
    return this.fs.name;
  }

  /**
   * Lists every document that has a book note, sorted by title. Only reads:
   * books copied into documents/ by hand are adopted by scanLibrary().
   */
  async listDocuments(): Promise<Document[]> {
    return (await this.scanLibrary({ adopt: false })).documents;
  }

  /**
   * Lists every document, and gives source files in documents/ without a
   * book note (e.g. copied in by hand) one. Says which were just adopted,
   * so the app can read their metadata: only the library should adopt, so
   * that no book is adopted without its title being read.
   */
  async scanLibrary({ adopt = true }: { adopt?: boolean } = {}): Promise<{ documents: Document[]; adopted: Document[] }> {
    const docs: Document[] = [];
    const adopted: Document[] = [];
    const sources = new Set<string>();

    for (const entry of await this.fs.list(VAULT_DIRS.books)) {
      if (entry.kind !== "file" || extname(entry.name) !== "md") continue;
      const notePath = joinPath(VAULT_DIRS.books, entry.name);
      const doc = toDocument(parseMarkdown<BookNoteData>(await this.fs.readText(notePath)).data, notePath);
      if (doc) {
        docs.push(doc);
        sources.add(doc.source);
      }
    }

    for (const entry of adopt ? await this.fs.list(VAULT_DIRS.documents) : []) {
      if (entry.kind !== "file" || entry.name.startsWith(".")) continue;
      const source = joinPath(VAULT_DIRS.documents, entry.name);
      const format = extname(entry.name);
      if (sources.has(source) || !isDocumentFormat(format)) continue;
      const doc = await this.createBookNote(source, format, stripExtension(entry.name));
      docs.push(doc);
      adopted.push(doc);
    }

    return { documents: docs.sort((a, b) => a.title.localeCompare(b.title)), adopted };
  }

  /**
   * Updates fields in a document's book note, leaving the rest of the note
   * (your notes, other fields) untouched. Returns the updated document.
   */
  updateDocument(doc: Document, patch: DocumentPatch): Promise<Document> {
    return this.withFile(doc.notePath, () => this.writeDocumentPatch(doc, patch));
  }

  private async writeDocumentPatch(doc: Document, patch: DocumentPatch): Promise<Document> {
    // When you last read, so sync can tell which device's position is newer.
    const fields = patch.position !== undefined || patch.progress !== undefined ? { ...patch, read_at: new Date().toISOString() } : patch;
    let text = updateFrontmatter(await this.fs.readText(doc.notePath), fields);
    // The note's heading was written from the old title: keep it in step,
    // unless you've changed it yourself.
    if (patch.title && patch.title !== doc.title) {
      const { body } = parseMarkdown(text);
      const heading = `# ${doc.title}`;
      const first = body.trimStart().split(/\r?\n/, 1)[0];
      if (first === heading) {
        const at = text.length - body.length + body.indexOf(heading);
        text = text.slice(0, at) + `# ${patch.title}` + text.slice(at + heading.length);
      }
    }
    await this.fs.writeText(doc.notePath, text);
    return { ...doc, ...patch };
  }

  /** Reads a document's source file. */
  readDocumentFile(doc: Document): Promise<Uint8Array> {
    return this.fs.readBinary(doc.source);
  }

  /** Cover images are cached per device in .appreader/covers/ (they can be re-read from the book). */
  coverPath(doc: Document): string {
    return joinPath(VAULT_DIRS.app, "covers", doc.id);
  }

  async saveCover(doc: Document, image: Uint8Array): Promise<void> {
    await this.fs.mkdir(joinPath(VAULT_DIRS.app, "covers"));
    await this.fs.writeBinary(this.coverPath(doc), image);
  }

  async readCover(doc: Document): Promise<Uint8Array | null> {
    const path = this.coverPath(doc);
    return (await this.fs.exists(path)) ? this.fs.readBinary(path) : null;
  }

  /** Highlights made in a document, oldest first. */
  listHighlights(doc: Document): Promise<Highlight[]> {
    return this.highlightStore.list(doc.id);
  }

  /** Creates a highlight note in notes/ and embeds it in the book note. */
  createHighlight(doc: Document, input: NewHighlight): Promise<Highlight> {
    return this.highlightStore.create(doc.id, doc.notePath, input);
  }

  /** Changes a highlight's colour, your thoughts, or (after finding it again) its position. */
  updateHighlight(h: Highlight, patch: HighlightPatch): Promise<Highlight> {
    return this.highlightStore.update(h, patch);
  }

  /** Adds (or removes) a [[link]] to another note under the highlight's "## Related". */
  linkFromHighlight(h: Highlight, target: string, present: boolean, reason?: string): Promise<Highlight> {
    return this.highlightStore.setLink(h, target, present, reason);
  }

  /** Appends a question and answer to a note's "## Discussion" section. */
  saveDiscussion(notePath: string, question: string, answer: string): Promise<void> {
    return this.withFile(notePath, async () => {
      await this.fs.writeText(notePath, appendDiscussion(await this.fs.readText(notePath), question, answer));
    });
  }

  /** Deletes a highlight's note and its embed in the book note. */
  deleteHighlight(doc: Document, h: Highlight): Promise<void> {
    return this.highlightStore.remove(h, doc.notePath);
  }

  /** Saves a web article (documents/<title>.html and its book note); a page saved before isn't saved twice. */
  async saveArticle(article: Article, opts?: SaveArticleOptions): Promise<{ doc: Document; duplicate: boolean }> {
    const saved: SavedArticle = await saveArticle(this.fs, article, opts);
    const doc = toDocument(parseMarkdown<BookNoteData>(await this.fs.readText(saved.notePath)).data, saved.notePath);
    if (!doc) throw new Error(`Couldn't read ${saved.notePath}`);
    return { doc, duplicate: saved.duplicate };
  }

  /** The saved copy of a web page, if any. */
  async findArticle(url: string): Promise<Document | null> {
    const found = await findSavedArticle(this.fs, url);
    if (!found) return null;
    return toDocument(parseMarkdown<BookNoteData>(await this.fs.readText(found.notePath)).data, found.notePath);
  }

  /** Copies a book file into documents/ and creates its book note. */
  async importDocument(fileName: string, data: Uint8Array): Promise<Document> {
    const format = extname(fileName);
    if (!isDocumentFormat(format)) {
      throw new Error(`Unsupported file type ".${format}". Supported: ${DOCUMENT_FORMATS.join(", ")}`);
    }
    const base = safeFileName(stripExtension(fileName));
    const source = await this.uniquePath(VAULT_DIRS.documents, base, format);
    // The book note first: a library scan running meanwhile must not see the file
    // without its note and adopt it a second time.
    const doc = await this.createBookNote(source, format, base);
    try {
      await this.fs.writeBinary(source, data);
    } catch (e) {
      await this.fs.remove(doc.notePath).catch(() => {});
      throw e;
    }
    return doc;
  }

  private async createBookNote(source: string, format: DocumentFormat, title: string): Promise<Document> {
    const notePath = await this.uniquePath(VAULT_DIRS.books, safeFileName(title), "md");
    const doc: Document = { id: newId("d"), format, title, source, progress: 0, added: today(), notePath };
    const data = {
      id: doc.id,
      type: "document",
      format: doc.format,
      title: doc.title,
      author: doc.author,
      source: doc.source,
      progress: doc.progress,
      added: doc.added,
    };
    await this.fs.writeText(notePath, stringifyMarkdown(data, `# ${title}\n`));
    return doc;
  }

  /** Returns "dir/base.ext", or "dir/base (2).ext" etc. if that is taken. */
  private async uniquePath(dir: string, base: string, ext: string): Promise<string> {
    for (let i = 1; ; i++) {
      const path = joinPath(dir, `${i === 1 ? base : `${base} (${i})`}.${ext}`);
      if (!(await this.fs.exists(path))) return path;
    }
  }
}

function toDocument(data: BookNoteData, notePath: string): Document | null {
  if (data.type !== "document" || typeof data.id !== "string" || typeof data.source !== "string") return null;
  const format = typeof data.format === "string" ? data.format : extname(data.source);
  if (!isDocumentFormat(format)) return null;
  return {
    id: data.id,
    format,
    title: typeof data.title === "string" && data.title ? data.title : stripExtension(notePath.split("/").pop() ?? ""),
    author: typeof data.author === "string" ? data.author : undefined,
    source: data.source,
    progress: typeof data.progress === "number" ? Math.min(1, Math.max(0, data.progress)) : 0,
    position: typeof data.position === "string" && data.position ? data.position : undefined,
    added: typeof data.added === "string" ? data.added : String(data.added ?? ""),
    notePath,
    url: typeof data.url === "string" && data.url ? data.url : undefined,
    site: typeof data.site === "string" && data.site ? data.site : undefined,
    excerpt: typeof data.excerpt === "string" && data.excerpt ? data.excerpt : undefined,
    minutes: typeof data.minutes === "number" && data.minutes > 0 ? data.minutes : undefined,
    status: data.status === "unread" || data.status === "archived" ? data.status : undefined,
    tags: Array.isArray(data.tags) ? cleanTags(data.tags) : undefined,
    saved: typeof data.saved === "string" ? data.saved : data.saved instanceof Date ? data.saved.toISOString() : undefined,
  };
}
