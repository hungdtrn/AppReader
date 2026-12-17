// Splitting books and notes into chunks for search. See docs/DESIGN.md
// ("Search index"): books by section, then paragraphs packed to a few
// hundred tokens with a sentence of overlap; a highlight note is one chunk;
// other notes are split at their headings.

import { normalizeText } from "./anchor";
import { parseMarkdown } from "./frontmatter";

/** "web": a page found by Search internet (never stored in the index). */
export type ChunkKind = "book" | "highlight" | "note" | "web";

export interface Chunk {
  /** Unique: `${sourceId}#${n}`. */
  id: string;
  /** What the chunk came from: a document id, or a note's path. */
  sourceId: string;
  kind: ChunkKind;
  /** Document the chunk belongs to (book passages and highlights). */
  documentId?: string;
  /** Book or note title. */
  title: string;
  /** Chapter or note heading. */
  section?: string;
  text: string;
  /** Where to open it in the book: a CFI. */
  location?: string;
  /** Vault path of the note (highlights and notes). */
  notePath?: string;
}

/** A paragraph-like block of a book, in reading order. */
export interface Block {
  text: string;
  /** Chapter/section title it belongs to. */
  section?: string;
  /** Position of the block in the book (CFI). */
  location?: string;
}

/** Rough token count: about 4 characters per token for English, a little less for Vietnamese. */
export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export const CHUNK_TOKENS = 350;

function lastSentence(text: string): string {
  const parts = text.match(/[^.!?。]+[.!?。]+["”’)]*\s*/g);
  const last = parts?.at(-1)?.trim() ?? "";
  return last.length < text.length && last.length <= 300 ? last : "";
}

/**
 * Packs a book's blocks into chunks of about `maxTokens`, never crossing a
 * section boundary, and starting each chunk with the last sentence of the
 * previous one (so an idea split across two chunks is found in both).
 */
export function packBlocks(
  sourceId: string,
  meta: { title: string; documentId?: string },
  blocks: Block[],
  maxTokens = CHUNK_TOKENS,
): Chunk[] {
  const chunks: Chunk[] = [];
  let parts: string[] = [];
  let size = 0;
  let start: Block | null = null; // block where the chunk's new text starts
  let hasNew = false; // the chunk has more than the overlap sentence

  const flush = (overlap: boolean) => {
    if (hasNew && start) {
      chunks.push({
        id: `${sourceId}#${chunks.length}`,
        sourceId,
        kind: "book",
        documentId: meta.documentId,
        title: meta.title,
        section: start.section,
        text: parts.join("\n"),
        location: start.location,
      });
    }
    const carry = overlap ? lastSentence(parts.at(-1) ?? "") : "";
    parts = carry ? [carry] : [];
    size = approxTokens(carry);
    hasNew = false;
  };

  for (const block of blocks) {
    const text = normalizeText(block.text);
    if (!text) continue;
    if (start && block.section !== start.section) flush(false);
    const pieces = approxTokens(text) > maxTokens ? splitSentences(text, maxTokens) : [text];
    for (const piece of pieces) {
      const t = approxTokens(piece);
      if (hasNew && size + t > maxTokens) flush(true);
      if (!hasNew) start = block;
      parts.push(piece);
      size += t;
      hasNew = true;
    }
  }
  flush(false);
  return chunks;
}

function splitSentences(text: string, maxTokens: number): string[] {
  const sentences = text.match(/[^.!?。]+[.!?。]+["”’)]*\s*|[^.!?。]+$/g) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (cur && approxTokens(cur + s) > maxTokens) {
      out.push(cur.trim());
      cur = "";
    }
    // A single sentence longer than the limit is cut by length.
    if (approxTokens(s) > maxTokens) {
      for (let i = 0; i < s.length; i += maxTokens * 4) out.push(s.slice(i, i + maxTokens * 4).trim());
      continue;
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Turns a Markdown note into chunks: a highlight is one chunk; other notes are split at headings. */
export function chunkNote(notePath: string, markdown: string): Chunk[] {
  const { data, body } = parseMarkdown<Record<string, unknown>>(markdown);
  const fileTitle = notePath.split("/").pop()?.replace(/\.md$/i, "") ?? notePath;
  const tags = Array.isArray(data.tags) ? data.tags.filter((t) => typeof t === "string").map((t) => `#${t}`) : [];

  if (data.type === "highlight" && typeof data.quote === "string") {
    const text = normalizeText([data.quote, stripMarkdown(body.replace(/^\s*>.*$/gm, "")), tags.join(" ")].join("\n"));
    return [
      {
        id: `${notePath}#0`,
        sourceId: notePath,
        kind: "highlight",
        documentId: typeof data.document === "string" ? data.document : undefined,
        title: fileTitle,
        section: typeof data.chapter === "string" ? data.chapter : undefined,
        text,
        location: typeof data.location === "string" ? data.location : undefined,
        notePath,
      },
    ];
  }
  if (data.type === "document") return []; // book notes: the book itself is indexed

  const title = typeof data.title === "string" && data.title ? data.title : fileTitle;
  const chunks: Chunk[] = [];
  let section: string | undefined;
  let lines: string[] = [];
  const flush = () => {
    const text = normalizeText(stripMarkdown(lines.join("\n")));
    if (text || (section && chunks.length === 0)) {
      for (const piece of approxTokens(text) > CHUNK_TOKENS ? splitSentences(text, CHUNK_TOKENS) : [text]) {
        const withTitle = normalizeText([chunks.length === 0 ? title : "", section ?? "", piece, chunks.length === 0 ? tags.join(" ") : ""].join(" "));
        if (!withTitle) continue;
        chunks.push({ id: `${notePath}#${chunks.length}`, sourceId: notePath, kind: "note", title, section, text: withTitle, notePath });
      }
    }
    lines = [];
  };
  for (const line of body.split(/\r?\n/)) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      section = h[2]?.trim();
    } else lines.push(line);
  }
  flush();
  return chunks;
}

/** Removes Markdown syntax that adds nothing to search, keeping link text. */
export function stripMarkdown(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[\[[^\]]*\]\]/g, " ") // embeds
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+(\[[ x]\]\s+)?/gim, "")
    .replace(/[*_`~]+/g, "");
}
