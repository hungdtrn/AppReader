import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { NoteContent } from "./links";

interface Props {
  note: NoteContent;
  rect: { top: number; bottom: number; left: number; right: number };
  onGo: () => void;
  onClose: () => void;
}

/** A footnote shown next to its link, so you don't lose your place. */
export function NotePopup({ note, rect, onGo, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const below = rect.bottom + 8;
    const top = below + h < window.innerHeight - 8 ? below : Math.max(8, rect.top - h - 8);
    const left = Math.max(8, Math.min((rect.left + rect.right) / 2 - w / 2, window.innerWidth - w - 8));
    setPos({ top, left });
  }, [rect, note]);

  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // Clicks inside the book frame don't reach this document: the reader closes the popup on those.
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="note-popup"
      role="dialog"
      aria-label={note.kind}
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }}
    >
      <div className="note-popup-head">
        <span className="kind">{note.kind}</span>
        <button type="button" className="link" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>
      <p className="note-popup-text">{note.text}</p>
      <button type="button" className="link" onClick={onGo}>
        Go to note
      </button>
    </div>
  );
}
