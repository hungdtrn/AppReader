// Highlights are notes: one Markdown file per highlight in notes/, with the
// quote and where it is in the frontmatter, and your thoughts in the body.
// See docs/DESIGN.md ("Data model").

import { normalizeText } from "./anchor";
import { parseMarkdown, stringifyMarkdown, updateFrontmatter } from "./frontmatter";
import { relatedLinks, setRelatedLink } from "./links";
import type { VaultFS } from "./fs";
import { newId } from "./ids";
import { basename, extname, joinPath, safeFileName, stripExtension } from "./paths";

export const HIGHLIGHT_COLORS = ["yellow", "green", "blue", "purple"] as const;
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

export function isHighlightColor(c: unknown): c is HighlightColor {
  return typeof c === "string" && (HIGHLIGHT_COLORS as readonly string[]).includes(c);
}

export interface Highlight {
  id: string;
  /** Id of the document it was made in. */
  documentId: string;
  /** The highlighted text (whitespace collapsed). */
  quote: string;
  /** Text just before and after the quote, used to find it again. */
  prefix: string;
  suffix: string;
  /** Position in the book: an EPUB CFI (or the reader's equivalent for PDFs). */
  location: string;
  color: HighlightColor;
  chapter?: string;
  /** ISO date-time it was created. */
  created: string;
  /** Your thoughts: the note body below the quote, up to the first "## " section. */
  comment: string;
  /** Vault-relative path of the note. */
  notePath: string;
  /** Notes linked under "## Related" (link names, as in [[name]]). */
  related: string[];
}

export interface NewHighlight {
  quote: string;
  prefix?: string;
  suffix?: string;
  location: string;
  color: HighlightColor;
  chapter?: string;
  comment?: string;
}

export type HighlightPatch = Partial<Pick<Highlight, "color" | "comment" | "location" | "prefix" | "suffix">>;

interface HighlightNoteData {
  id?: unknown;
  type?: unknown;
  document?: unknown;
  quote?: unknown;
  before?: unknown;
  after?: unknown;
  location?: unknown;
  color?: unknown;
  chapter?: unknown;
  created?: unknown;
}

const HIGHLIGHTS_HEADING = "## Highlights";

/** The note body: the quote as a block quote, then your thoughts, then any other sections. */
export function highlightBody(quote: string, comment: string, rest = ""): string {
  const block = quote
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const parts = [block];
  if (comment.trim()) parts.push(comment.trim());
  let body = `${parts.join("\n\n")}\n`;
  if (rest.trim()) body += `\n${rest.trim()}\n`;
  return body;
}

/** Splits a highlight note body into its comment and the sections after it. */
export function splitHighlightBody(body: string): { comment: string; rest: string } {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && lines[i]?.trim() === "") i++;
  while (i < lines.length && lines[i]?.startsWith(">")) i++; // the quote
  const after = lines.slice(i);
  const sectionAt = after.findIndex((l) => /^##\s/.test(l));
  const commentLines = sectionAt === -1 ? after : after.slice(0, sectionAt);
  const rest = sectionAt === -1 ? "" : after.slice(sectionAt).join("\n");
  return { comment: commentLines.join("\n").trim(), rest };
}

export function toHighlight(data: HighlightNoteData, body: string, notePath: string): Highlight | null {
  if (data.type !== "highlight" || typeof data.id !== "string" || typeof data.document !== "string") return null;
  if (typeof data.quote !== "string" || typeof data.location !== "string") return null;
  return {
    id: data.id,
    documentId: data.document,
    quote: data.quote,
    prefix: typeof data.before === "string" ? data.before : "",
    suffix: typeof data.after === "string" ? data.after : "",
    location: data.location,
    color: isHighlightColor(data.color) ? data.color : "yellow",
    chapter: typeof data.chapter === "string" && data.chapter ? data.chapter : undefined,
    created: typeof data.created === "string" ? data.created : data.created instanceof Date ? data.created.toISOString() : "",
    comment: splitHighlightBody(body).comment,
    notePath,
    related: relatedLinks(body).map((l) => l.target),
  };
}

/** A readable, unique-ish note name: the date and the first words of the quote. */
export function highlightNoteName(quote: string, created: string): string {
  const words = normalizeText(quote).split(" ").slice(0, 8).join(" ");
  return safeFileName(`${created.slice(0, 10)} ${words}`, 70);
}

/** Store for highlight notes. Used through Vault. */
export class HighlightStore {
  constructor(
    private readonly fs: VaultFS,
    private readonly notesDir: string,
    private readonly uniquePath: (dir: string, base: string, ext: string) => Promise<string>,
    private readonly withFile: <T>(path: string, fn: () => Promise<T>) => Promise<T> = (_p, fn) => fn(),
  ) {}

  /** All highlights in the vault, or only those of one document. Sorted by creation time. */
  async list(documentId?: string): Promise<Highlight[]> {
    const out: Highlight[] = [];
    for (const entry of await this.fs.list(this.notesDir)) {
      if (entry.kind !== "file" || extname(entry.name) !== "md") continue;
      const notePath = joinPath(this.notesDir, entry.name);
      let text: string;
      try {
        text = await this.fs.readText(notePath);
      } catch (e) {
        // Deleted while listing (e.g. a highlight undone, or removed in Obsidian).
        if (await this.fs.exists(notePath).catch(() => true)) throw e;
        continue;
      }
      const { data, body } = parseMarkdown<HighlightNoteData>(text);
      const h = toHighlight(data, body, notePath);
      if (h && (!documentId || h.documentId === documentId)) out.push(h);
    }
    return out.sort((a, b) => a.created.localeCompare(b.created));
  }

  async create(documentId: string, bookNotePath: string, input: NewHighlight): Promise<Highlight> {
    const created = new Date().toISOString();
    const quote = normalizeText(input.quote);
    if (!quote) throw new Error("Nothing to highlight");
    const notePath = await this.uniquePath(this.notesDir, highlightNoteName(quote, created), "md");
    const h: Highlight = {
      id: newId("n"),
      documentId,
      quote,
      prefix: normalizeText(input.prefix ?? ""),
      suffix: normalizeText(input.suffix ?? ""),
      location: input.location,
      color: input.color,
      chapter: input.chapter || undefined,
      created,
      comment: (input.comment ?? "").trim(),
      notePath,
      related: [],
    };
    const data = {
      id: h.id,
      type: "highlight",
      document: documentId,
      // A link Obsidian follows, to the book's note.
      book: `[[${stripExtension(basename(bookNotePath))}]]`,
      chapter: h.chapter,
      color: h.color,
      quote: h.quote,
      before: h.prefix || undefined,
      after: h.suffix || undefined,
      location: h.location,
      created: h.created,
    };
    await this.fs.writeText(notePath, stringifyMarkdown(data, highlightBody(h.quote, h.comment)));
    await this.setEmbed(bookNotePath, notePath, true);
    return h;
  }

  update(h: Highlight, patch: HighlightPatch): Promise<Highlight> {
    return this.withFile(h.notePath, () => this.writePatch(h, patch));
  }

  private async writePatch(h: Highlight, patch: HighlightPatch): Promise<Highlight> {
    let text = await this.fs.readText(h.notePath);
    const fm: Record<string, unknown> = {};
    if (patch.color !== undefined) fm.color = patch.color;
    if (patch.location !== undefined) fm.location = patch.location;
    if (patch.prefix !== undefined) fm.before = normalizeText(patch.prefix);
    if (patch.suffix !== undefined) fm.after = normalizeText(patch.suffix);
    if (Object.keys(fm).length) text = updateFrontmatter(text, fm);
    if (patch.comment !== undefined) {
      const { body } = parseMarkdown(text);
      const { rest } = splitHighlightBody(body);
      text = `${text.slice(0, text.length - body.length)}\n${highlightBody(h.quote, patch.comment, rest)}`;
    }
    await this.fs.writeText(h.notePath, text);
    return { ...h, ...patch, comment: patch.comment !== undefined ? patch.comment.trim() : h.comment };
  }

  /** Links a note under the highlight's "## Related" (present) or removes the link. */
  setLink(h: Highlight, target: string, present: boolean, reason?: string): Promise<Highlight> {
    return this.withFile(h.notePath, async () => {
      const text = await this.fs.readText(h.notePath);
      const next = setRelatedLink(text, target, present, reason);
      if (next !== text) await this.fs.writeText(h.notePath, next);
      return { ...h, related: relatedLinks(parseMarkdown(next).body).map((l) => l.target) };
    });
  }

  async remove(h: Highlight, bookNotePath: string): Promise<void> {
    await this.fs.remove(h.notePath);
    await this.setEmbed(bookNotePath, h.notePath, false);
  }

  /** Adds or removes `![[note]]` in the book note's "## Highlights" section, leaving the rest alone. */
  private setEmbed(bookNotePath: string, notePath: string, present: boolean): Promise<void> {
    return this.withFile(bookNotePath, () => this.writeEmbed(bookNotePath, notePath, present));
  }

  private async writeEmbed(bookNotePath: string, notePath: string, present: boolean): Promise<void> {
    if (!(await this.fs.exists(bookNotePath))) return;
    const text = (await this.fs.readText(bookNotePath)).replace(/\r\n/g, "\n");
    const embed = `![[${stripExtension(basename(notePath))}]]`;
    const lines = text.split("\n");
    let head = lines.findIndex((l) => l.trim() === HIGHLIGHTS_HEADING);
    const has = lines.findIndex((l) => l.trim() === embed);
    if (present) {
      if (has !== -1) return;
      if (head === -1) {
        while (lines.length && lines[lines.length - 1]?.trim() === "") lines.pop();
        lines.push("", HIGHLIGHTS_HEADING, "");
        head = lines.length - 2;
      }
      // Append after the last line of the section.
      let end = head + 1;
      for (let i = head + 1; i < lines.length && !/^##?\s/.test(lines[i] ?? ""); i++) if (lines[i]?.trim()) end = i + 1;
      if (end === head + 1 && lines[end]?.trim() === "") end++; // keep a blank line under the heading
      lines.splice(end, 0, embed);
    } else {
      if (has === -1) return;
      lines.splice(has, 1);
    }
    let out = lines.join("\n");
    if (!out.endsWith("\n")) out += "\n";
    await this.fs.writeText(bookNotePath, out);
  }
}
