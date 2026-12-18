import type { Document, Vault } from "@appreader/core";
import { formatContributors, formatLang, loadFoliate } from "./foliate";

const MIME: Record<string, string> = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  cbz: "application/vnd.comicbook+zip",
  fb2: "application/x-fictionbook+xml",
  mobi: "application/x-mobipocket-ebook",
  azw3: "application/vnd.amazon.ebook",
};

/** Reads a document's file from the vault as a File, ready for foliate-js. */
export async function readBookFile(vault: Vault, doc: Document): Promise<File> {
  const bytes = await vault.readDocumentFile(doc);
  const name = doc.source.split("/").pop() ?? `book.${doc.format}`;
  return new File([bytes as Uint8Array<ArrayBuffer>], name, { type: MIME[doc.format] ?? "" });
}

/**
 * Reads the title, author and cover from inside the book file and stores
 * them: title/author in the book note, the cover in .appreader/covers/.
 * Used once, when a book is added. Never throws: a book with unreadable
 * metadata keeps its file-name title.
 */
export async function enrichDocument(vault: Vault, doc: Document, attempt = 0): Promise<Document> {
  try {
    const { makeBook } = await loadFoliate();
    const book = await makeBook(await readBookFile(vault, doc));
    const title = formatLang(book.metadata?.title).trim();
    const author = formatContributors(book.metadata?.author).trim();

    const patch: { title?: string; author?: string } = {};
    if (title && title !== doc.title) patch.title = title;
    if (author && author !== doc.author) patch.author = author;
    const updated = Object.keys(patch).length ? await vault.updateDocument(doc, patch) : doc;

    const cover = await Promise.resolve(book.getCover?.()).catch(() => null);
    if (cover) await vault.saveCover(updated, new Uint8Array(await cover.arrayBuffer()));
    return updated;
  } catch (e) {
    // A file still being copied in can fail to open: try once more shortly.
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 500));
      return enrichDocument(vault, doc, 1);
    }
    console.warn(`Could not read metadata of ${doc.source}`, e);
    return doc;
  }
}
