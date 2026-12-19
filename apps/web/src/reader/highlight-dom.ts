// Highlights inside the book's frames: drawing them, reading the text around a
// selection, and finding a quote again when its stored position is stale.

import { CONTEXT_CHARS, type Highlight, type HighlightColor, locateQuote, normalizeText } from "@appreader/core";
import type { FoliateView } from "./foliate";

export const COLOR_HEX: Record<HighlightColor, string> = {
  yellow: "#f2c94c",
  green: "#6fcf97",
  blue: "#56ccf2",
  purple: "#bb6bd9",
};

/** The text just before and after a range, within its section. */
export function contextOf(range: Range): { prefix: string; suffix: string } {
  const doc = range.startContainer.ownerDocument;
  const body = doc?.body;
  if (!doc || !body) return { prefix: "", suffix: "" };
  const before = doc.createRange();
  before.setStart(body, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const after = doc.createRange();
  after.setStart(range.endContainer, range.endOffset);
  after.setEnd(body, body.childNodes.length);
  return {
    prefix: normalizeText(before.toString()).slice(-CONTEXT_CHARS),
    suffix: normalizeText(after.toString()).slice(0, CONTEXT_CHARS),
  };
}

/** A range over characters [start, end) of the body's text. */
function textRange(doc: globalThis.Document, start: number, end: number): Range | null {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let pos = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const len = (node as Text).data.length;
    if (!started && start < pos + len) {
      range.setStart(node, start - pos);
      started = true;
    }
    if (started && end <= pos + len) {
      range.setEnd(node, end - pos);
      return range;
    }
    pos += len;
  }
  return null;
}

/** Finds a highlight's quote in a section document. */
export function findInDoc(doc: globalThis.Document, h: Highlight): Range | null {
  if (!doc.body) return null;
  const at = locateQuote(doc.body.textContent ?? "", h.quote, h.prefix, h.suffix);
  return at ? textRange(doc, at.start, at.end) : null;
}

function rangeOf(anchor: Range | Element): Range | null {
  // Ranges from another frame fail `instanceof Range`, so check the shape.
  if ("collapsed" in anchor) return anchor;
  if (!anchor?.ownerDocument) return null;
  const r = anchor.ownerDocument.createRange();
  r.selectNodeContents(anchor);
  return r;
}

export type AnchorResult = { status: "ok" } | { status: "moved"; location: string } | { status: "lost" };

/**
 * Checks that a highlight's stored position still points at its quote. If
 * the book changed, finds the quote again (first in the same section, then
 * in the whole book) and returns its new position.
 * Books without section documents (PDFs) are trusted as they are.
 */
export async function reanchor(
  view: FoliateView,
  h: Highlight,
  sectionDoc: (index: number) => Promise<globalThis.Document | null>,
): Promise<AnchorResult> {
  const sections = view.book.sections ?? [];
  if (!sections.some((s) => s.createDocument)) return { status: "ok" };

  let index = -1;
  try {
    const resolved = view.resolveCFI(h.location);
    index = resolved.index;
    const doc = await sectionDoc(index);
    if (doc) {
      const range = rangeOf(resolved.anchor(doc));
      if (range && normalizeText(range.toString()) === h.quote) return { status: "ok" };
      const found = findInDoc(doc, h);
      if (found) return { status: "moved", location: view.getCFI(index, found) };
    }
  } catch {
    // Position doesn't resolve in this edition: search everywhere.
  }
  for (let i = 0; i < sections.length; i++) {
    if (i === index) continue;
    const doc = await sectionDoc(i);
    const found = doc && findInDoc(doc, h);
    if (found) return { status: "moved", location: view.getCFI(i, found) };
  }
  return { status: "lost" };
}

const SVG = "http://www.w3.org/2000/svg";

/** Draw function for foliate's overlayer: filled rectangles behind the text. */
export function drawHighlight(rects: DOMRectList | DOMRect[], options: { color?: string } = {}): SVGElement {
  const doc = globalThis.document;
  const g = doc.createElementNS(SVG, "g");
  g.setAttribute("fill", options.color ?? COLOR_HEX.yellow);
  // Multiply tints the text's background on light pages, but turns a colour
  // almost black on a dark page; the theme picks the blend (styles.css).
  // Custom properties reach into foliate's shadow DOM, so a theme change
  // restyles highlights already drawn.
  g.style.opacity = "var(--hl-opacity, 0.5)";
  g.style.mixBlendMode = "var(--hl-blend, multiply)";
  for (const { left, top, height, width } of Array.from(rects)) {
    const el = doc.createElementNS(SVG, "rect");
    el.setAttribute("x", String(left));
    el.setAttribute("y", String(top));
    el.setAttribute("height", String(height));
    el.setAttribute("width", String(width));
    g.append(el);
  }
  return g;
}

/**
 * PDFs: foliate has no overlay for fixed-layout pages, so draw boxes in the
 * page's own document, under the transparent text layer. Returns the
 * highlights that were drawn, with their boxes for click testing.
 */
export function drawInPage(doc: globalThis.Document, items: { h: Highlight; range: Range }[]): { h: Highlight; rects: DOMRect[] }[] {
  doc.querySelector(".ar-highlights")?.remove();
  const layer = doc.createElement("div");
  layer.className = "ar-highlights";
  Object.assign(layer.style, { position: "absolute", inset: "0", pointerEvents: "none", zIndex: "1" });
  const drawn: { h: Highlight; rects: DOMRect[] }[] = [];
  const scrollX = doc.defaultView?.scrollX ?? 0;
  const scrollY = doc.defaultView?.scrollY ?? 0;
  for (const { h, range } of items) {
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    for (const r of rects) {
      const box = doc.createElement("div");
      box.dataset.highlight = h.id;
      Object.assign(box.style, {
        position: "absolute",
        left: `${r.left + scrollX}px`,
        top: `${r.top + scrollY}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
        background: COLOR_HEX[h.color],
        opacity: "0.5",
        mixBlendMode: "multiply",
      });
      layer.append(box);
    }
    drawn.push({ h, rects });
  }
  doc.body.append(layer);
  return drawn;
}
