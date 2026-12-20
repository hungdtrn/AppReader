// Shows a note's Markdown as HTML: [[links]] become clickable (or "missing"
// when the note doesn't exist yet), and the result is cleaned so nothing in
// a note can run scripts.

import DOMPurify from "dompurify";
import { Marked } from "marked";

const marked = new Marked({ gfm: true, breaks: true });

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Splits a note into its frontmatter block (kept as it is) and the text after it. */
export function splitNote(text: string): { head: string; body: string } {
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  return m ? { head: m[0], body: text.slice(m[0].length) } : { head: "", body: text };
}

/**
 * HTML for a note's text. `resolve` says which note a [[link]] points to
 * (undefined: it doesn't exist yet).
 */
export function renderNote(body: string, resolve: (target: string) => string | undefined): string {
  // Leave code alone: [[...]] inside it is just text.
  const parts = body.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  const linked = parts
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(/(!?)\[\[([^\]\n]+?)\]\]/g, (_m, embed: string, inner: string) => {
        const [targetRaw, alias] = inner.split("|");
        const target = (targetRaw ?? "").trim();
        const label = (alias ?? target.split("#")[0] ?? target).trim();
        const path = resolve(target.split("#")[0]?.trim() ?? target);
        const cls = `wikilink${path ? "" : " missing"}${embed ? " embed" : ""}`;
        const attr = path ? `data-path="${escape(path)}"` : `data-missing="${escape(target.split("#")[0]?.trim() ?? target)}"`;
        return `<a href="#" class="${cls}" ${attr}>${embed ? "↳ " : ""}${escape(label)}</a>`;
      });
    })
    .join("");
  const html = marked.parse(linked, { async: false }) as string;
  return DOMPurify.sanitize(html, { ADD_ATTR: ["data-path", "data-missing", "target"], FORBID_TAGS: ["style", "form", "input", "button"] });
}

/**
 * The text without lines that hold only #tags (shown as tag buttons above the
 * note instead). Tags inside sentences stay.
 */
export function withoutTagLines(body: string): string {
  let inCode = false;
  return body
    .split("\n")
    .filter((line) => {
      if (/^\s*```/.test(line)) inCode = !inCode;
      return inCode || !/^\s*(#[\p{L}\p{N}_/-]+\s*)+$/u.test(line);
    })
    .join("\n");
}
