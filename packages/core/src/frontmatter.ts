import { isMap, parse, parseDocument, stringify } from "yaml";

export interface ParsedMarkdown<T = Record<string, unknown>> {
  data: T;
  body: string;
}

const FENCE = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Splits a Markdown file into YAML frontmatter and body. */
export function parseMarkdown<T = Record<string, unknown>>(text: string): ParsedMarkdown<T> {
  const src = text.replace(/^\uFEFF/, "");
  const match = FENCE.exec(src);
  if (!match) return { data: {} as T, body: src };
  let data: unknown;
  try {
    data = parse(match[1] ?? "");
  } catch {
    // Broken YAML: treat the whole file as body rather than losing it.
    return { data: {} as T, body: src };
  }
  const obj = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  return { data: obj as T, body: src.slice(match[0].length) };
}

/** Serialises frontmatter + body. Undefined values are omitted. */
export function stringifyMarkdown(data: Record<string, unknown>, body: string): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (v !== undefined) clean[k] = v;
  const yaml = Object.keys(clean).length ? stringify(clean, { lineWidth: 0 }) : "";
  const trimmedBody = body.replace(/^\n+/, "");
  return `---\n${yaml}---\n${trimmedBody ? `\n${trimmedBody}` : ""}`;
}

/**
 * Changes some frontmatter fields of a Markdown file and leaves everything
 * else as it was: the body, other fields, their order and any YAML comments
 * (so files edited by hand or in Obsidian are not reformatted).
 * A value of undefined removes the field. Files whose frontmatter is not
 * valid YAML key/value pairs are returned unchanged.
 */
export function updateFrontmatter(text: string, patch: Record<string, unknown>): string {
  const src = text.replace(/^\uFEFF/, "");
  const match = FENCE.exec(src);
  if (!match) return stringifyMarkdown(patch, src);
  const doc = parseDocument(match[1] ?? "");
  const body = src.slice(match[0].length);
  // Broken YAML, or not key/value pairs: leave the file alone rather than
  // risk losing what the user wrote.
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) return text;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) doc.delete(key);
    else doc.set(key, value);
  }
  const yaml = isMap(doc.contents) && doc.contents.items.length ? doc.toString({ lineWidth: 0 }) : "";
  return `---\n${yaml}---\n${body}`;
}
