import { HIGHLIGHT_COLORS, type HighlightColor } from "@appreader/core";
import { useLayoutEffect, useRef, useState } from "react";

export { HIGHLIGHT_COLORS, type HighlightColor };

export type SelectionAction = { type: "highlight"; color: HighlightColor } | { type: "ask" } | { type: "search" } | { type: "web" } | { type: "lookup" } | { type: "copy" };

/** Text selected in the book, with its position on screen. */
export interface BookSelection {
  text: string;
  /** EPUB CFI of the selected range (or the reader's equivalent for PDFs). */
  cfi: string;
  /** The selected range, inside the book's frame. */
  range: Range;
  /** Section index within the book. */
  index: number;
  /** Bounding box of the selection, in window coordinates. */
  rect: { top: number; bottom: number; left: number; right: number };
}

interface Props {
  selection: BookSelection;
  onAction: (action: SelectionAction) => void;
}

const GAP = 10;

/**
 * Small toolbar shown above the selected text (below it near the top of the
 * screen). Keyboard shortcuts are handled by the reader: H highlight,
 * 1–4 colour, A ask, S search, W search the internet, L look up.
 */
export function SelectionToolbar({ selection, onAction }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  // Phones: one row of the main actions; the rest under ⋯.
  const compact = window.innerWidth <= 700;
  const [more, setMore] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { rect } = selection;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const above = rect.top - h - GAP;
    const top = above > 8 ? above : Math.min(rect.bottom + GAP, window.innerHeight - h - 8);
    const center = (rect.left + rect.right) / 2;
    const left = Math.max(8, Math.min(center - w / 2, window.innerWidth - w - 8));
    setPos({ top, left });
  }, [selection, more]);

  // A single word is most likely something to look up, so Look up comes first.
  const singleWord = !/\s/.test(selection.text.trim());

  const colors = (
    <div className="sel-colors" key="colors">
      {HIGHLIGHT_COLORS.map((color, i) => (
        <button
          key={color}
          type="button"
          className={`sel-color ${color}`}
          title={`Highlight ${color} (${i === 0 ? "H or " : ""}${i + 1})`}
          aria-label={`Highlight ${color}`}
          onClick={() => onAction({ type: "highlight", color })}
        />
      ))}
    </div>
  );
  const ask = (
    <button key="ask" type="button" title="Ask AI about this (A)" onClick={() => onAction({ type: "ask" })}>
      ✦ Ask
    </button>
  );
  const search = (
    <button key="search" type="button" title="Search for this (S)" onClick={() => onAction({ type: "search" })}>
      Search
    </button>
  );
  const web = (
    <button key="web" type="button" className="sel-web" title="Search the internet for this (W)" onClick={() => onAction({ type: "web" })}>
      Web
    </button>
  );
  const lookup = (
    <button key="lookup" type="button" className="sel-lookup" title="Meaning and translation (L)" onClick={() => onAction({ type: "lookup" })}>
      Look up
    </button>
  );
  const copy = (
    <button key="copy" type="button" title="Copy with source" onClick={() => onAction({ type: "copy" })}>
      Copy
    </button>
  );

  return (
    <div
      ref={ref}
      className="sel-toolbar"
      role="toolbar"
      aria-label="Selected text"
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }}
      // Keep the selection in the book when the toolbar is clicked.
      onMouseDown={(e) => e.preventDefault()}
    >
      {(() => {
        const all = singleWord ? [lookup, search, web, ask, colors, copy] : [colors, ask, lookup, search, web, copy];
        if (!compact) return all;
        const main = singleWord ? [lookup, colors] : [colors, ask];
        const toggle = (
          <button key="more" type="button" className="sel-more" aria-label="More" aria-expanded={more} onClick={() => setMore(!more)}>
            ⋯
          </button>
        );
        return more ? [...main, toggle, ...all.filter((b) => !main.includes(b))] : [...main, toggle];
      })()}
    </div>
  );
}
