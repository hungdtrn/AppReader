// Finding a highlighted passage again from its quote, when its stored
// position no longer matches the book (a new edition, a fixed typo, a
// re-exported file). The same idea as Hypothesis / W3C text quote selectors.

/** Collapses runs of whitespace to one space and trims. */
export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** How much context to store on each side of a quote. */
export const CONTEXT_CHARS = 40;

/**
 * Finds `quote` in `text` and returns its start/end offsets in `text`.
 * Whitespace differences are ignored. When the quote occurs more than once,
 * the occurrence whose surrounding text best matches `prefix` / `suffix`
 * wins. Returns null if the quote is not in the text.
 */
export function locateQuote(text: string, quote: string, prefix = "", suffix = ""): { start: number; end: number } | null {
  const q = normalizeText(quote);
  if (!q) return null;

  // Normalised copy of `text`, with a map back to original offsets.
  let norm = "";
  const map: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (/\s/.test(ch)) {
      pendingSpace = norm.length > 0;
      continue;
    }
    if (pendingSpace) {
      norm += " ";
      map.push(i);
      pendingSpace = false;
    }
    norm += ch;
    map.push(i);
  }

  const pre = normalizeText(prefix);
  const suf = normalizeText(suffix);
  let best: { at: number; score: number } | null = null;
  for (let at = norm.indexOf(q); at !== -1; at = norm.indexOf(q, at + 1)) {
    const score = commonSuffix(norm.slice(Math.max(0, at - pre.length), at), pre) + commonPrefix(norm.slice(at + q.length), suf);
    if (!best || score > best.score) best = { at, score };
  }
  if (!best) return null;

  const start = map[best.at] as number;
  const last = map[best.at + q.length - 1] as number;
  return { start, end: last + 1 };
}

function commonPrefix(a: string, b: string): number {
  const s = a.trimStart();
  const t = b.trimStart();
  let n = 0;
  while (n < s.length && n < t.length && s[n] === t[n]) n++;
  return n;
}

function commonSuffix(a: string, b: string): number {
  const s = a.trimEnd();
  const t = b.trimEnd();
  let n = 0;
  while (n < s.length && n < t.length && s[s.length - 1 - n] === t[t.length - 1 - n]) n++;
  return n;
}
