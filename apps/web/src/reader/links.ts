import type { FoliateBook } from "./foliate";

/**
 * Links inside a book. A footnote reference shows its note in a popup instead
 * of jumping away; this tells the two apart (as foliate-js's footnotes.js does).
 */
const OPS = "http://www.idpf.org/2007/ops";
const words = (v: string | null | undefined) => new Set((v ?? "").split(/\s+/).filter(Boolean));
const typesOf = (el: Element | null) => words(el?.getAttributeNS?.(OPS, "type") ?? el?.getAttribute?.("epub:type"));
const rolesOf = (el: Element | null) => words(el?.getAttribute?.("role"));

function isSuper(el: Element | null): boolean {
  if (!el) return false;
  if (el.matches("sup")) return true;
  const v = el.ownerDocument.defaultView?.getComputedStyle(el).verticalAlign ?? "";
  return v === "super" || v === "top" || v === "text-top";
}

/** "yes": marked as a note reference; "maybe": looks like one (a superscript number); "no". */
export function footnoteRef(a: Element): "yes" | "maybe" | "no" {
  const t = typesOf(a);
  const r = rolesOf(a);
  if (["noteref", "biblioref", "glossref"].some((x) => t.has(x)) || ["doc-noteref", "doc-biblioref", "doc-glossref"].some((x) => r.has(x))) return "yes";
  if (t.has("backlink") || r.has("doc-backlink")) return "no";
  if (isSuper(a) || (a.children.length === 1 && isSuper(a.children[0] ?? null)) || isSuper(a.parentElement)) return "maybe";
  return "no";
}

export type NoteKind = "Footnote" | "Endnote" | "Note" | "Definition" | "Reference";

function kindOf(el: Element): NoteKind | null {
  const t = typesOf(el);
  const r = rolesOf(el);
  if (r.has("doc-endnote") || t.has("endnote") || t.has("rearnote")) return "Endnote";
  if (r.has("doc-footnote") || t.has("footnote")) return "Footnote";
  if (r.has("doc-biblioentry") || t.has("biblioentry")) return "Reference";
  if (r.has("definition") || t.has("glossdef")) return "Definition";
  if (r.has("note") || t.has("note")) return "Note";
  return null;
}

const INLINE = "a, span, sup, sub, em, strong, i, b, small, big";

export interface NoteContent {
  kind: NoteKind;
  text: string;
}

/**
 * The text a footnote link points to, or null if it isn't a note (then the
 * link is an ordinary jump). Only plain text is taken from the book.
 */
export async function readNote(book: FoliateBook & { resolveHref?(href: string): unknown }, a: Element, href: string): Promise<NoteContent | null> {
  const ref = footnoteRef(a);
  if (ref === "no" || !book.resolveHref) return null;
  const target = (await book.resolveHref(href)) as { index: number; anchor: (doc: Document) => Element | Range | null } | null;
  if (!target) return null;
  const section = book.sections?.[target.index];
  if (!section?.createDocument) return null;
  const doc = await section.createDocument();
  const found = target.anchor(doc);
  let el: Element | null = found && "startContainer" in found ? found.startContainer.parentElement : (found as Element | null);
  if (!el || el === doc.body) return null;
  // A target on an inline element (e.g. <a id="n1">) means the note is its block.
  while (el.matches(INLINE) && el.parentElement && el.parentElement !== doc.body) el = el.parentElement;
  let kind = kindOf(el) ?? (el.parentElement ? kindOf(el.parentElement) : null);
  if (!kind) {
    if (ref === "maybe" && (el.textContent ?? "").length > 800) return null; // a long section, not a note
    kind = "Note";
  }
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  return text ? { kind, text } : null;
}

/** Where an element inside a book page is, in window coordinates. */
export function elementRectInWindow(el: Element) {
  const r = el.getBoundingClientRect();
  const frame = el.ownerDocument.defaultView?.frameElement as HTMLElement | null;
  if (!frame) return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  const f = frame.getBoundingClientRect();
  const sx = frame.offsetWidth ? f.width / frame.offsetWidth : 1;
  const sy = frame.offsetHeight ? f.height / frame.offsetHeight : 1;
  return { top: f.top + r.top * sy, bottom: f.top + r.bottom * sy, left: f.left + r.left * sx, right: f.left + r.right * sx };
}
