// The notes view: every Markdown note in the vault with its links, backlinks
// and tags, worked out from the files (nothing extra is stored, so Obsidian
// sees the same notes and links). See docs/DESIGN.md, "v4: notes".

import { parseMarkdown, stringifyMarkdown } from "./frontmatter";
import type { VaultFS } from "./fs";
import { newId } from "./ids";
import { listMarkdownFiles } from "./indexer";
import { linkName, wikiLinks } from "./links";
import { dirname, joinPath, safeFileName } from "./paths";
import { VAULT_DIRS } from "./vault";

/** What a note is: a highlight, a note you wrote, a book's note, or a saved web page's note. */
export type NoteKind = "highlight" | "note" | "book" | "article";

export interface NoteInfo {
  path: string;
  /** What [[links]] call it: the file name without ".md". */
  name: string;
  title: string;
  kind: NoteKind;
  /** The book or page a highlight (or a book note) belongs to. */
  documentId?: string;
  /** From the frontmatter's tags and #tags in the text, without "#", lower case. */
  tags: string[];
  /** Every [[link]] target written in it (embeds included), in order. */
  links: string[];
  /** A line of its text, for lists. */
  excerpt: string;
  /** Last change, in ms (0 if unknown). */
  modified: number;
}

export interface Backlink {
  path: string;
  /** The line that links here. */
  context: string;
}

const today = () => new Date().toISOString().slice(0, 10);

/** Embeds (![[...]]) count as links too: book notes embed their highlights. */
function allLinks(body: string): string[] {
  const out = wikiLinks(body);
  for (const m of body.matchAll(/!\[\[([^\]\n]+?)\]\]/g)) {
    const target = (m[1] ?? "").split("|")[0]?.split("#")[0]?.trim();
    if (target && !out.includes(target)) out.push(target);
  }
  return out;
}

/** #tags in a Markdown text (not in code, links or headings' "#"). */
export function bodyTags(body: string): string[] {
  const text = body.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ").replace(/\[\[[^\]]*\]\]/g, " ").replace(/\]\([^)]*\)/g, "]");
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu)) out.add((m[1] ?? "").toLowerCase());
  return [...out];
}

function frontmatterTags(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,\s]+/) : [];
  return list
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.replace(/^#/, "").trim().toLowerCase())
    .filter(Boolean);
}

function excerptOf(body: string): string {
  for (const raw of body.split("\n")) {
    if (/^#{1,6}\s/.test(raw)) continue; // headings: the title is shown already
    const line = raw
      .replace(/^>\s?/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/!?\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, (_m, t, _a, alias) => alias ?? t)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // pictures
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // [text](address) → text
      .replace(/[*_`]/g, "")
      .replace(/^[\s·|–-]+/, "")
      .trim();
    if (line) return line.length > 160 ? `${line.slice(0, 157)}…` : line;
  }
  return "";
}

function highlightQuote(data: Record<string, unknown>, body: string): string {
  if (typeof data.quote === "string" && data.quote.trim()) return data.quote.trim().replace(/\s+/g, " ");
  const lines: string[] = [];
  for (const l of body.split("\n")) {
    if (/^>\s?/.test(l)) lines.push(l.replace(/^>\s?/, ""));
    else if (lines.length) break;
  }
  return lines.join(" ").trim().replace(/\s+/g, " ");
}

/** The quote, cut at a whole word near 60 characters. */
function shortQuote(q: string): string {
  if (q.length <= 60) return q;
  const cut = q.slice(0, 60);
  const space = cut.lastIndexOf(" ");
  return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, "")}…`;
}

/** Under a highlight's title: your thought if you wrote one, else where it's from. */
function highlightExcerpt(data: Record<string, unknown>, body: string): string {
  const rest = body.split("\n").filter((l) => !/^>/.test(l)).join("\n").split(/^## /m)[0] ?? "";
  const thought = excerptOf(rest);
  if (thought) return thought;
  return typeof data.chapter === "string" ? data.chapter : "";
}

/** Reads one note. */
export function describeNote(path: string, text: string, modified = 0): NoteInfo {
  const { data, body } = parseMarkdown<Record<string, unknown>>(text);
  const type = typeof data.type === "string" ? data.type : "";
  const kind: NoteKind =
    type === "highlight" ? "highlight" : type === "document" ? (data.format === "html" ? "article" : "book") : "note";
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  // A highlight is called by its words (its file name starts with the date).
  const quote = kind === "highlight" ? highlightQuote(data, body) : "";
  const title = (typeof data.title === "string" && data.title.trim()) || (quote && shortQuote(quote)) || heading || linkName(path);
  const documentId = typeof data.document === "string" ? data.document : kind === "book" || kind === "article" ? (data.id as string | undefined) : undefined;
  const tags = [...new Set([...frontmatterTags(data.tags), ...bodyTags(body)])];
  return { path, name: linkName(path), title, kind, documentId, tags, links: allLinks(body), excerpt: kind === "highlight" ? highlightExcerpt(data, body) : excerptOf(body), modified };
}

/** Every note in the vault: notes anywhere (outside hidden folders and documents/), and the book notes in books/. */
export async function loadNotes(fs: VaultFS): Promise<NoteInfo[]> {
  const paths = [...(await listMarkdownFiles(fs))];
  for (const e of await fs.list(VAULT_DIRS.books)) {
    if (e.kind === "file" && /\.md$/i.test(e.name)) paths.push(joinPath(VAULT_DIRS.books, e.name));
  }
  const notes: NoteInfo[] = [];
  for (const path of paths) {
    try {
      const [text, stat] = await Promise.all([fs.readText(path), fs.stat(path).catch(() => ({ mtime: 0 }))]);
      notes.push(describeNote(path, text, stat.mtime));
    } catch {
      // Removed while reading: skip it.
    }
  }
  return notes;
}

/** Links between notes, resolved the way Obsidian does (by file name, case ignored). */
export class NoteGraph {
  readonly byPath = new Map<string, NoteInfo>();
  private readonly byName = new Map<string, string>();
  private readonly back = new Map<string, Set<string>>();

  constructor(readonly notes: NoteInfo[]) {
    // Shorter paths win a name clash (a note at the top over one in a folder), as in Obsidian.
    const sorted = [...notes].sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
    for (const n of sorted) {
      this.byPath.set(n.path, n);
      const key = n.name.toLowerCase();
      if (!this.byName.has(key)) this.byName.set(key, n.path);
    }
    for (const n of notes) {
      for (const target of n.links) {
        const to = this.resolve(target);
        if (!to || to === n.path) continue;
        let s = this.back.get(to);
        if (!s) this.back.set(to, (s = new Set()));
        s.add(n.path);
      }
    }
  }

  /** The note a [[link]] points to, if it exists. Accepts "Name", "folder/Name" and "Name.md". */
  resolve(target: string): string | undefined {
    const t = target.trim().replace(/\\/g, "/");
    if (this.byPath.has(t)) return t;
    if (this.byPath.has(`${t}.md`)) return `${t}.md`;
    const name = t.split("/").pop()?.replace(/\.md$/i, "") ?? t;
    return this.byName.get(name.toLowerCase());
  }

  /** Notes this one links to that exist. */
  outgoing(path: string): string[] {
    const n = this.byPath.get(path);
    if (!n) return [];
    const out: string[] = [];
    for (const t of n.links) {
      const to = this.resolve(t);
      if (to && to !== path && !out.includes(to)) out.push(to);
    }
    return out;
  }

  /** [[Links]] in this note to notes that don't exist yet. */
  unresolved(path: string): string[] {
    return (this.byPath.get(path)?.links ?? []).filter((t) => !this.resolve(t));
  }

  /** Notes that link to this one. */
  backlinkPaths(path: string): string[] {
    return [...(this.back.get(path) ?? [])].sort();
  }

  /** Every link as a pair of paths, each pair once (for the graph). */
  edges(): [string, string][] {
    const seen = new Set<string>();
    const out: [string, string][] = [];
    for (const n of this.notes) {
      for (const to of this.outgoing(n.path)) {
        const key = n.path < to ? `${n.path}\n${to}` : `${to}\n${n.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([n.path, to]);
      }
    }
    return out;
  }

  /** Notes within `depth` links of this one, either direction (for the local graph). */
  neighbourhood(path: string, depth = 1): Set<string> {
    const out = new Set([path]);
    let frontier = [path];
    for (let d = 0; d < depth; d++) {
      const next: string[] = [];
      for (const p of frontier) {
        for (const q of [...this.outgoing(p), ...this.backlinkPaths(p)]) {
          if (!out.has(q)) {
            out.add(q);
            next.push(q);
          }
        }
      }
      frontier = next;
    }
    return out;
  }

  /** Every tag with how many notes have it, most used first. */
  tags(): { tag: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const n of this.notes) for (const t of n.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }
}

/** The lines of `fromText` that link to `target` (by any of its names), for the backlinks list. */
export function backlinkContext(fromText: string, graph: NoteGraph, target: string): string[] {
  const { body } = parseMarkdown(fromText);
  const out: string[] = [];
  for (const line of body.split("\n")) {
    for (const m of line.matchAll(/!?\[\[([^\]\n]+?)\]\]/g)) {
      const t = (m[1] ?? "").split("|")[0]?.split("#")[0]?.trim() ?? "";
      if (graph.resolve(t) === target) {
        const clean = line.replace(/^\s*[-*>]\s*/, "").trim();
        if (clean && !out.includes(clean)) out.push(clean);
        break;
      }
    }
  }
  return out;
}

async function uniqueNotePath(fs: VaultFS, dir: string, base: string): Promise<string> {
  for (let n = 1; ; n++) {
    const path = joinPath(dir, `${base}${n > 1 ? ` (${n})` : ""}.md`);
    if (!(await fs.exists(path))) return path;
  }
}

/** A new note of your own in notes/. The title becomes its file name (what [[links]] call it). */
export async function createNote(fs: VaultFS, title: string, body = ""): Promise<string> {
  await fs.mkdir(VAULT_DIRS.notes);
  const clean = title.trim() || "Untitled";
  const path = await uniqueNotePath(fs, VAULT_DIRS.notes, safeFileName(clean));
  const text = stringifyMarkdown({ id: newId("n"), type: "note", created: today() }, `# ${clean}\n\n${body}`.trimEnd() + "\n");
  await fs.writeText(path, text);
  return path;
}

export interface RenameResult {
  /** The note's new path. */
  path: string;
  /** Notes whose [[links]] were updated. */
  updated: string[];
}

/**
 * Renames a note (its file name is what [[links]] call it) and updates every
 * [[link]] and ![[embed]] to it across the vault, keeping "|alias" and
 * "#heading". The note's own "# Title" heading follows if it matched the old
 * name. Books' and saved pages' notes keep their names (the library owns them).
 */
export async function renameNote(fs: VaultFS, graph: NoteGraph, path: string, newTitle: string): Promise<RenameResult> {
  const info = graph.byPath.get(path);
  if (!info) throw new Error("That note isn't in the vault any more.");
  if (info.kind === "book" || info.kind === "article") throw new Error("A book's note keeps the book's name.");
  const base = safeFileName(newTitle.trim());
  if (!base) throw new Error("Give the note a name.");
  const oldName = info.name;
  if (base === oldName) return { path, updated: [] };
  const target = joinPath(dirname(path), `${base}.md`);
  // Only the case changed: same file on case-insensitive disks, so go through a temporary name.
  const sameIgnoringCase = base.toLowerCase() === oldName.toLowerCase();
  if (!sameIgnoringCase && (await fs.exists(target))) throw new Error(`There is already a note called “${base}”.`);

  // Which notes link here (before anything moves).
  const linking = graph.notes.filter((n) => n.path !== path && n.links.some((l) => graph.resolve(l) === path)).map((n) => n.path);

  let text = await fs.readText(path);
  const { data, body } = parseMarkdown(text);
  const heading = new RegExp(`^# ${escapeRegExp(oldName)}\\s*$`, "m");
  if (heading.test(body)) text = stringifyMarkdown(data, body.replace(heading, `# ${base}`));
  text = relink(text, oldName, base);
  if (sameIgnoringCase) {
    const tmp = joinPath(dirname(path), `.${base}.renaming.md`);
    await fs.writeText(tmp, text);
    await fs.remove(path);
    await fs.writeText(target, text);
    await fs.remove(tmp);
  } else {
    await fs.writeText(target, text);
    await fs.remove(path);
  }

  const updated: string[] = [];
  for (const p of linking) {
    const before = await fs.readText(p);
    const after = relink(before, oldName, base);
    if (after !== before) {
      await fs.writeText(p, after);
      updated.push(p);
    }
  }
  return { path: target, updated };
}

export interface DeleteResult {
  /** Notes that linked here: their [[links]] now show as missing. */
  linkedFrom: string[];
  /** Notes changed: a line that only embedded this note (![[name]]) was removed. */
  updated: string[];
}

/**
 * Deletes a note or highlight. Lines that only embed it (a book's list of its
 * highlights) go too; ordinary [[links]] to it stay and show as missing, as
 * in Obsidian. A book's or article's note goes with the book, not from here.
 */
export async function deleteNote(fs: VaultFS, graph: NoteGraph, path: string): Promise<DeleteResult> {
  const info = graph.byPath.get(path);
  if (!info) throw new Error("That note isn't in the vault any more.");
  if (info.kind === "book" || info.kind === "article") throw new Error("A book's note goes when the book is removed from the Library.");
  const linkedFrom = graph.notes.filter((n) => n.path !== path && n.links.some((l) => graph.resolve(l) === path)).map((n) => n.path);
  await fs.remove(path);
  const name = info.name.toLowerCase();
  const embedOnly = /^\s*!\[\[([^\]\n|#]+)(?:#[^\]\n|]*)?(?:\|[^\]\n]*)?\]\]\s*$/;
  const updated: string[] = [];
  for (const p of linkedFrom) {
    if (!(await fs.exists(p))) continue;
    const before = await fs.readText(p);
    let inCode = false;
    const after = before
      .split("\n")
      .filter((line) => {
        if (/^\s*```/.test(line)) inCode = !inCode;
        if (inCode) return true;
        const m = embedOnly.exec(line);
        const target = m?.[1]?.trim().toLowerCase();
        return !(target && (target === name || target.endsWith(`/${name}`)));
      })
      .join("\n");
    if (after !== before) {
      await fs.writeText(p, after);
      updated.push(p);
    }
  }
  return { linkedFrom, updated };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrites [[old]], [[old|alias]], [[old#heading]], ![[old]] (case ignored, folder prefix allowed) to the new name. Leaves code alone. */
export function relink(text: string, oldName: string, newName: string): string {
  const old = oldName.toLowerCase();
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/(!?)\[\[([^\]\n|#]+)((?:#[^\]\n|]*)?)((?:\|[^\]\n]*)?)\]\]/g, (m, bang: string, t: string, hash: string, alias: string) => {
            const name = t.trim().replace(/\.md$/i, "");
            const last = name.split("/").pop() ?? name;
            if (last.toLowerCase() !== old) return m;
            const prefix = name.includes("/") ? name.slice(0, name.length - last.length) : "";
            return `${bang}[[${prefix}${newName}${hash}${alias}]]`;
          }),
    )
    .join("");
}
