// Links between notes live in the notes themselves, as Obsidian-style
// [[wikilinks]]. A highlight's links to related notes are a list under
// "## Related":
//
//   ## Related
//
//   - [[Ch2 – abstraction]]
//   - [[Models are compression]]: extends this
//
// Backlinks are not stored: they come from scanning notes.

import { basename, stripExtension } from "./paths";

export const RELATED_HEADING = "## Related";

/** The name a note is linked by: its file name without ".md" (as Obsidian does). */
export function linkName(notePath: string): string {
  return stripExtension(basename(notePath));
}

/** Every [[link]] target in a Markdown text (without "|alias" or "#heading"), in order, without repeats. */
export function wikiLinks(markdown: string): string[] {
  const out: string[] = [];
  for (const m of markdown.matchAll(/(?<!!)\[\[([^\]\n]+?)\]\]/g)) {
    const target = (m[1] ?? "").split("|")[0]?.split("#")[0]?.trim();
    if (target && !out.includes(target)) out.push(target);
  }
  return out;
}

interface Section {
  lines: string[];
  /** Index of the heading line, or -1. */
  head: number;
  /** Index just after the section's last line. */
  end: number;
}

function findSection(lines: string[], heading: string): Section {
  const head = lines.findIndex((l) => l.trim() === heading);
  if (head === -1) return { lines, head, end: -1 };
  let end = head + 1;
  while (end < lines.length && !/^##?\s/.test(lines[end] ?? "")) end++;
  return { lines, head, end };
}

/** Link targets listed under "## Related", with the reason written after each (if any). */
export function relatedLinks(markdown: string): { target: string; reason?: string }[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const s = findSection(lines, RELATED_HEADING);
  if (s.head === -1) return [];
  const out: { target: string; reason?: string }[] = [];
  for (const line of lines.slice(s.head + 1, s.end)) {
    const m = line.match(/^\s*[-*]\s+\[\[([^\]\n]+?)\]\]\s*(?::\s*(.*))?$/);
    if (!m) continue;
    const target = (m[1] ?? "").split("|")[0]?.split("#")[0]?.trim();
    if (target && !out.some((o) => o.target === target)) out.push({ target, reason: m[2]?.trim() || undefined });
  }
  return out;
}

/**
 * Adds or removes `- [[target]]` under "## Related" and returns the new text.
 * The section is created (before "## Discussion" if there is one, otherwise at
 * the end) when the first link is added; everything else is left as it is.
 */
export function setRelatedLink(markdown: string, target: string, present: boolean, reason?: string): string {
  const text = markdown.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const s = findSection(lines, RELATED_HEADING);
  const isLink = (l: string) => {
    const m = l.match(/^\s*[-*]\s+\[\[([^\]\n]+?)\]\]/);
    return !!m && (m[1] ?? "").split("|")[0]?.split("#")[0]?.trim() === target;
  };
  const item = `- [[${target}]]${reason?.trim() ? `: ${reason.trim()}` : ""}`;

  if (!present) {
    if (s.head === -1) return markdown;
    const i = lines.findIndex((l, n) => n > s.head && n < s.end && isLink(l));
    if (i === -1) return markdown;
    lines.splice(i, 1);
    // Drop the section when it has nothing left.
    const left = findSection(lines, RELATED_HEADING);
    if (lines.slice(left.head + 1, left.end).every((l) => !l.trim())) {
      lines.splice(left.head, left.end - left.head);
      while (left.head > 0 && left.head <= lines.length && !lines[left.head - 1]?.trim() && !lines[left.head]?.trim()) {
        lines.splice(left.head - 1, 1);
        left.head--;
      }
    }
    return finish(lines);
  }

  if (s.head !== -1) {
    const i = lines.findIndex((l, n) => n > s.head && n < s.end && isLink(l));
    if (i !== -1) {
      if (reason === undefined) return markdown;
      lines[i] = item;
      return finish(lines);
    }
    // After the section's last non-empty line.
    let at = s.head + 1;
    for (let n = s.head + 1; n < s.end; n++) if (lines[n]?.trim()) at = n + 1;
    if (at === s.head + 1) {
      lines.splice(at, 0, "");
      at++;
    }
    lines.splice(at, 0, item);
    return finish(lines);
  }

  const discussion = lines.findIndex((l) => l.trim() === "## Discussion");
  const block = [RELATED_HEADING, "", item];
  if (discussion !== -1) {
    lines.splice(discussion, 0, ...block, "");
  } else {
    while (lines.length && !lines[lines.length - 1]?.trim()) lines.pop();
    lines.push("", ...block);
  }
  return finish(lines);
}

function finish(lines: string[]): string {
  let out = lines.join("\n");
  if (!out.endsWith("\n")) out += "\n";
  return out;
}
