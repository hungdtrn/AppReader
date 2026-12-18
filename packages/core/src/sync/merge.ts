// Three-way merge for text files edited on two devices since they last
// agreed (the "base"). Conservative: anything it can't combine with
// certainty is reported as a conflict, and the caller keeps both versions.

import { parseMarkdown, stringifyMarkdown } from "../frontmatter";

export interface MergeResult {
  /** The merged text (only meaningful when clean). */
  text: string;
  /** True when every change could be combined without guessing. */
  clean: boolean;
}

/** Beyond this many line pairs left after trimming, don't try (fall back to a conflict copy). */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * For each line of `a`, the index of the line of `b` it matches in a longest
 * common subsequence, or -1. Null if the texts are too different to diff cheaply.
 */
function matchLines(a: string[], b: string[]): Int32Array | null {
  const match = new Int32Array(a.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    match[start] = start;
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
    match[endA] = endB;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0) return match;
  if (n * m > MAX_DIFF_CELLS) return null;
  // LCS table over the middle part, filled from the end.
  const w = m + 1;
  const table = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * w + j] = a[start + i] === b[start + j] ? table[(i + 1) * w + j + 1]! + 1 : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[start + i] === b[start + j]) {
      match[start + i] = start + j;
      i++;
      j++;
    } else if (table[(i + 1) * w + j]! >= table[i * w + j + 1]!) i++;
    else j++;
  }
  return match;
}

const sameLines = (x: string[], y: string[]) => x.length === y.length && x.every((l, i) => l === y[i]);

/** Three-way line merge of `ours` and `theirs`, both changed from `base`. */
export function mergeLines(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { text: ours, clean: true };
  if (ours === base) return { text: theirs, clean: true };
  if (theirs === base) return { text: ours, clean: true };
  const B = base.split("\n");
  const O = ours.split("\n");
  const T = theirs.split("\n");
  const mO = matchLines(B, O);
  const mT = matchLines(B, T);
  if (!mO || !mT) return { text: ours, clean: false };

  const out: string[] = [];
  let clean = true;
  let pb = -1;
  let po = -1;
  let pt = -1;
  // Walk the base lines kept unchanged on both sides; resolve what lies between.
  const step = (k: number, ko: number, kt: number) => {
    const b = B.slice(pb + 1, k);
    const o = O.slice(po + 1, ko);
    const t = T.slice(pt + 1, kt);
    if (sameLines(o, b)) out.push(...t);
    else if (sameLines(t, b) || sameLines(o, t)) out.push(...o);
    else {
      clean = false;
      out.push(...o);
    }
  };
  for (let k = 0; k < B.length; k++) {
    const ko = mO[k]!;
    const kt = mT[k]!;
    if (ko < 0 || kt < 0) continue;
    step(k, ko, kt);
    out.push(B[k]!);
    pb = k;
    po = ko;
    pt = kt;
  }
  step(B.length, O.length, T.length);
  return { text: out.join("\n"), clean };
}

/** Frontmatter fields that make up a reading position: taken together from the side read last. */
const POSITION_KEYS = ["position", "progress", "read_at"];

const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);

function readAt(data: Record<string, unknown>): number {
  const v = data.read_at;
  const t = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(t) ? t : -Infinity;
}

function hasFrontmatter(text: string): boolean {
  return /^\uFEFF?---\r?\n/.test(text);
}

/**
 * Merges a Markdown note: frontmatter field by field (the reading position
 * from whichever side was read last), the body line by line.
 * `base` null means there is no common version (first sync, lost state).
 */
export function mergeMarkdown(base: string | null, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { text: ours, clean: true };
  if (base !== null && !hasFrontmatter(ours) && !hasFrontmatter(theirs) && !hasFrontmatter(base)) return mergeLines(base, ours, theirs);

  const b = base === null ? { data: {} as Record<string, unknown>, body: "" } : parseMarkdown<Record<string, unknown>>(base);
  const o = parseMarkdown<Record<string, unknown>>(ours);
  const t = parseMarkdown<Record<string, unknown>>(theirs);
  // A file whose frontmatter didn't parse is all body: don't touch its fields.
  if ((hasFrontmatter(ours) && o.body === ours.replace(/^\uFEFF/, "")) || (hasFrontmatter(theirs) && t.body === theirs.replace(/^\uFEFF/, ""))) {
    return base === null ? { text: ours, clean: false } : mergeLines(base, ours, theirs);
  }

  let clean = true;
  const data: Record<string, unknown> = {};
  const positionFrom = readAt(t.data) > readAt(o.data) ? t.data : o.data;
  const keys = [...new Set([...Object.keys(o.data), ...Object.keys(t.data), ...Object.keys(b.data)])];
  for (const key of keys) {
    const bv = b.data[key];
    const ov = o.data[key];
    const tv = t.data[key];
    let v: unknown;
    if (same(ov, tv)) v = ov;
    else if (POSITION_KEYS.includes(key)) v = positionFrom[key];
    else if (base !== null && same(ov, bv)) v = tv;
    else if (base !== null && same(tv, bv)) v = ov;
    else {
      clean = false;
      v = ov;
    }
    if (v !== undefined) data[key] = v;
  }

  let body: MergeResult;
  if (o.body === t.body) body = { text: o.body, clean: true };
  else if (base === null) body = { text: o.body, clean: false };
  else body = mergeLines(b.body, o.body, t.body);
  clean &&= body.clean;

  // Keep a side's frontmatter exactly as written when it is the result,
  // so merging doesn't reformat YAML (comments, quoting, order).
  const head = (text: string, parsed: { body: string }) => text.slice(0, text.length - parsed.body.length);
  let text: string;
  if (same(data, t.data) && hasFrontmatter(theirs)) text = head(theirs, t) + body.text;
  else if (same(data, o.data) && hasFrontmatter(ours)) text = head(ours, o) + body.text;
  else text = stringifyMarkdown(data, body.text);
  return { text, clean };
}

/** Whether a file is merged as text. Others (books, images) become conflict copies. */
export function isMergeable(path: string): boolean {
  return /\.(md|markdown|txt)$/i.test(path);
}
