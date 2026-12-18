import { HIGHLIGHT_COLORS, type Highlight, type HighlightColor } from "@appreader/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BookSelection } from "./SelectionToolbar";

interface Props {
  highlight: Highlight;
  /** Where the highlight is on screen, in window coordinates. */
  rect: BookSelection["rect"];
  /** Just made by quick-highlight: Delete reads "Undo" and needs no confirmation. */
  justCreated?: boolean;
  onColor: (color: HighlightColor) => void;
  onComment: (comment: string) => void;
  onDelete: () => void;
  onClose: () => void;
  /** Shown when the side panel is closed: opens it on this highlight's Related list. */
  onShowRelated?: () => void;
  /** Text typed straight after highlighting: added to the note, with the cursor after it. */
  typed?: { text: string; n: number };
}

const SAVE_DELAY_MS = 700;
const GAP = 10;

/** Small card next to a highlight: your thoughts, colour, delete. */
export function HighlightCard({ highlight, rect, justCreated, onColor, onComment, onDelete, onClose, onShowRelated, typed }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [comment, setComment] = useState(highlight.comment);
  const [confirming, setConfirming] = useState(false);
  const saved = useRef(highlight.comment);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Latest values for the unmount flush.
  const latest = useRef({ comment, onComment });
  latest.current = { comment, onComment };

  const flush = () => {
    clearTimeout(timer.current);
    const { comment: c, onComment: save } = latest.current;
    if (c.trim() !== saved.current.trim()) {
      saved.current = c;
      save(c);
    }
  };

  useEffect(() => () => flush(), []); // save when the card closes

  const area = useRef<HTMLTextAreaElement>(null);
  const consumed = useRef(0); // how much of `typed.text` is already in the note
  const caretToEnd = useRef(false);
  // Before paint, so the note box has focus before the next key arrives: a key that still
  // reached the page while the box was taking focus could otherwise overwrite another.
  useLayoutEffect(() => {
    const more = typed?.text.slice(consumed.current) ?? "";
    if (!more) return;
    consumed.current = typed!.text.length;
    setComment((c) => (c && !c.endsWith(" ") && consumed.current === more.length ? `${c} ` : c) + more);
    caretToEnd.current = true;
    // A card that has just opened is shown only once placed: focus it then too.
    const focus = () => area.current?.focus({ preventScroll: true });
    focus();
    if (document.activeElement !== area.current) requestAnimationFrame(focus);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_DELAY_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed?.n]);
  useLayoutEffect(() => {
    const el = area.current;
    if (!caretToEnd.current || !el) return;
    caretToEnd.current = false;
    el.setSelectionRange(el.value.length, el.value.length);
  }, [comment]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const below = rect.bottom + GAP;
    const top = below + h < window.innerHeight - 8 ? below : Math.max(8, rect.top - h - GAP);
    const center = (rect.left + rect.right) / 2;
    const left = Math.max(8, Math.min(center - w / 2, window.innerWidth - w - 8));
    setPos({ top, left });
  }, [rect]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const remove = () => {
    if (justCreated || !comment.trim() || confirming) {
      saved.current = comment; // nothing to save: the note is going away
      onDelete();
    } else setConfirming(true);
  };

  return (
    <div
      ref={ref}
      className="hl-card"
      role="dialog"
      aria-label="Highlight"
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }}
    >
      <div className="hl-card-row">
        <div className="sel-colors" role="group" aria-label="Colour">
          {HIGHLIGHT_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              className={`sel-color ${c}${c === highlight.color ? " active" : ""}`}
              aria-label={`Colour ${c}`}
              aria-pressed={c === highlight.color}
              onClick={() => onColor(c)}
            />
          ))}
        </div>
        <button type="button" className="link" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <textarea
        ref={area}
        aria-label="Your thoughts"
        placeholder="Your thoughts…"
        value={comment}
        rows={3}
        autoFocus={!justCreated}
        onChange={(e) => {
          setComment(e.target.value);
          clearTimeout(timer.current);
          timer.current = setTimeout(flush, SAVE_DELAY_MS);
        }}
        onBlur={flush}
      />
      <div className="hl-card-row">
        {confirming ? (
          <>
            <span className="hl-confirm">Delete this highlight and your note?</span>
            <span>
              <button type="button" className="link" onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button type="button" className="danger" onClick={remove}>
                Delete
              </button>
            </span>
          </>
        ) : (
          <>
            <span className="hl-meta">{highlight.chapter ?? ""}</span>
            {onShowRelated && (
              <button type="button" className="link" onClick={onShowRelated}>
                Related{highlight.related.length ? ` (${highlight.related.length} linked)` : ""} →
              </button>
            )}
            <button type="button" className="link danger" onClick={remove}>
              {justCreated ? "Undo" : "Delete"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
