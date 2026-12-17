import type { Document, Vault } from "@appreader/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { createView, type FoliateView, loadFoliate, type RelocateDetail, type TocItem } from "./foliate";
import { readBookFile } from "./metadata";
import { type BookSelection, HIGHLIGHT_COLORS, type SelectionAction, SelectionToolbar } from "./SelectionToolbar";

interface Props {
  vault: Vault;
  doc: Document;
  /** Called with the latest version of the document (progress saved). */
  onClose: (doc: Document) => void;
}

const SAVE_DELAY_MS = 1500;
const FONT_KEY = "appreader.fontScale";
const ZOOM_KEY = "appreader.pdfZoom";

function bookCSS(fontScale: number): string {
  return `
    html { color-scheme: light dark; font-size: ${fontScale}% !important; }
    @media (prefers-color-scheme: dark) { a:link { color: lightblue; } }
    p, li, blockquote, dd {
      line-height: 1.6;
      hyphens: auto;
      -webkit-hyphens: auto;
      widows: 2;
    }
    pre { white-space: pre-wrap !important; }
    ::selection { background: rgba(242, 201, 76, 0.45); }
  `;
}

/** Converts a range inside a book iframe to window coordinates. */
function rangeRectInWindow(range: Range, doc: globalThis.Document): BookSelection["rect"] | null {
  const frame = doc.defaultView?.frameElement as HTMLElement | null;
  const r = range.getBoundingClientRect();
  if (!frame || (r.width === 0 && r.height === 0)) return null;
  const f = frame.getBoundingClientRect();
  // The fixed-layout (PDF) renderer scales the iframe with CSS transforms.
  const sx = frame.offsetWidth ? f.width / frame.offsetWidth : 1;
  const sy = frame.offsetHeight ? f.height / frame.offsetHeight : 1;
  return { top: f.top + r.top * sy, bottom: f.top + r.bottom * sy, left: f.left + r.left * sx, right: f.left + r.right * sx };
}

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
}

export function Reader({ vault, doc, onClose }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<FoliateView | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [location, setLocation] = useState<RelocateDetail | null>(null);
  const [toc, setToc] = useState<TocItem[]>([]);
  const [tocOpen, setTocOpen] = useState(false);
  const [fixedLayout, setFixedLayout] = useState(false);
  const [fontScale, setFontScale] = useState(() => Number(localStorage.getItem(FONT_KEY)) || 100);
  const [zoom, setZoom] = useState(() => localStorage.getItem(ZOOM_KEY) ?? "fit-page");
  const [selection, setSelection] = useState<BookSelection | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Latest values for event listeners registered once.
  const selectionRef = useRef<BookSelection | null>(null);
  selectionRef.current = selection;
  const docRef = useRef(doc);
  const pendingSave = useRef<{ progress: number; position: string } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const savingRef = useRef<Promise<void>>(Promise.resolve());

  const showToast = useCallback((text: string) => setToast(text), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  /** Writes the reading position to the book note (debounced). */
  const flushSave = useCallback(() => {
    clearTimeout(saveTimer.current);
    const patch = pendingSave.current;
    if (!patch) return savingRef.current;
    pendingSave.current = null;
    savingRef.current = savingRef.current
      .then(async () => {
        docRef.current = await vault.updateDocument(docRef.current, patch);
      })
      .catch((e) => console.warn("Could not save reading position", e));
    return savingRef.current;
  }, [vault]);

  const clearSelection = useCallback(() => {
    viewRef.current?.deselect();
    setSelection(null);
  }, []);

  const runAction = useCallback(
    (action: SelectionAction) => {
      const sel = selectionRef.current;
      if (!sel) return;
      switch (action.type) {
        case "copy": {
          const chapter = viewRef.current?.lastLocation?.tocItem?.label;
          const source = [docRef.current.title, chapter].filter(Boolean).join(", ");
          navigator.clipboard
            .writeText(`${sel.text}\n— ${source}`)
            .then(() => showToast("Copied with source"))
            .catch(() => showToast("Couldn’t copy"));
          break;
        }
        case "highlight":
          showToast("Highlights arrive in the next milestone.");
          break;
        case "ask":
          showToast("Ask AI arrives in milestone 6.");
          break;
        case "search":
          showToast("Search arrives in milestone 4.");
          break;
      }
      clearSelection();
    },
    [clearSelection, showToast],
  );

  /** Keys work whether focus is in the app or inside the book's frame. */
  const onKey = useCallback(
    (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const view = viewRef.current;
      if (!view) return;
      if (selectionRef.current) {
        const k = e.key.toLowerCase();
        const colorIndex = "1234".indexOf(k);
        if (k === "h") runAction({ type: "highlight", color: "yellow" });
        else if (colorIndex >= 0) runAction({ type: "highlight", color: HIGHLIGHT_COLORS[colorIndex] ?? "yellow" });
        else if (k === "a") runAction({ type: "ask" });
        else if (k === "s") runAction({ type: "search" });
        else if (k === "escape") clearSelection();
        else return;
        e.preventDefault();
        return;
      }
      switch (e.key) {
        case "ArrowLeft":
          void view.goLeft();
          break;
        case "ArrowRight":
          void view.goRight();
          break;
        case "PageUp":
          void view.prev();
          break;
        case "PageDown":
        case " ":
          void view.next();
          break;
        case "Escape":
          setTocOpen(false);
          return;
        default:
          return;
      }
      e.preventDefault();
    },
    [clearSelection, runAction],
  );

  // Open the book.
  useEffect(() => {
    let cancelled = false;
    let view: FoliateView | null = null;
    docRef.current = doc;

    (async () => {
      const file = await readBookFile(vault, doc);
      view = await createView();
      if (cancelled || !containerRef.current) return;
      viewRef.current = view;
      containerRef.current.append(view);
      const book = await (await loadFoliate()).makeBook(file);
      // PDFs: one page at a time, centred (foliate otherwise lays pages out as a book spread).
      if (doc.format === "pdf" && book.rendition) book.rendition.spread = "none";
      await view.open(book);
      if (cancelled) return;

      view.addEventListener("relocate", (e) => {
        const detail = (e as CustomEvent<RelocateDetail>).detail;
        setLocation(detail);
        setSelection(null);
        if (detail.cfi && Number.isFinite(detail.fraction)) {
          pendingSave.current = { progress: Math.round(detail.fraction * 10000) / 10000, position: detail.cfi };
          clearTimeout(saveTimer.current);
          saveTimer.current = setTimeout(() => void flushSave(), SAVE_DELAY_MS);
        }
      });

      view.addEventListener("load", (e) => {
        const { doc: sectionDoc, index } = (e as CustomEvent<{ doc: globalThis.Document; index: number }>).detail;
        sectionDoc.addEventListener("keydown", onKey);
        const readSelection = () => {
          const sel = sectionDoc.getSelection();
          const text = sel?.toString().trim() ?? "";
          if (!sel || sel.isCollapsed || !text || !sel.rangeCount) return setSelection(null);
          const range = sel.getRangeAt(0);
          const rect = rangeRectInWindow(range, sectionDoc);
          if (!rect || !viewRef.current) return setSelection(null);
          setSelection({ text, index, rect, cfi: viewRef.current.getCFI(index, range) });
        };
        // Show the toolbar when the selection is finished, not while dragging.
        sectionDoc.addEventListener("pointerup", () => setTimeout(readSelection, 0));
        sectionDoc.addEventListener("keyup", (ev) => {
          if (ev.shiftKey) readSelection();
        });
        sectionDoc.addEventListener("selectionchange", () => {
          if (sectionDoc.getSelection()?.isCollapsed) setSelection(null);
        });
      });

      setFixedLayout(view.isFixedLayout);
      if (view.isFixedLayout) view.renderer.setAttribute("zoom", localStorage.getItem(ZOOM_KEY) ?? "fit-page");
      else {
        view.renderer.setAttribute("flow", "paginated");
        view.renderer.setAttribute("max-inline-size", "720px");
        view.renderer.setAttribute("gap", "6%");
        view.renderer.setAttribute("margin", "48px");
        view.renderer.setStyles?.(bookCSS(Number(localStorage.getItem(FONT_KEY)) || 100));
      }
      setToc(view.book.toc ?? []);
      await view.init({ lastLocation: doc.position ?? null, showTextStart: !doc.position });
      if (!cancelled) setStatus("ready");
    })().catch((e) => {
      if (cancelled) return;
      console.error(e);
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
    });

    return () => {
      cancelled = true;
      void flushSave();
      view?.close();
      view?.remove();
      viewRef.current = null;
    };
    // Reopen only when a different book is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault, doc.id]);

  useEffect(() => {
    document.addEventListener("keydown", onKey);
    const onHide = () => {
      if (document.visibilityState === "hidden") void flushSave();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [onKey, flushSave]);

  // Hide the toolbar when the window changes; the selection rectangle is stale.
  useEffect(() => {
    const hide = () => setSelection(null);
    window.addEventListener("resize", hide);
    return () => window.removeEventListener("resize", hide);
  }, []);

  function changeFont(delta: number) {
    const next = Math.max(70, Math.min(200, fontScale + delta));
    setFontScale(next);
    localStorage.setItem(FONT_KEY, String(next));
    viewRef.current?.renderer.setStyles?.(bookCSS(next));
  }

  function changeZoom(next: string) {
    setZoom(next);
    localStorage.setItem(ZOOM_KEY, next);
    viewRef.current?.renderer.setAttribute("zoom", next);
  }

  async function close() {
    await flushSave();
    onClose(docRef.current);
  }

  const fraction = location && Number.isFinite(location.fraction) ? location.fraction : doc.progress;
  const chapter = location?.tocItem?.label;

  return (
    <div className="reader">
      <header className="reader-bar">
        <button type="button" onClick={() => void close()} title="Back to library">
          ← Library
        </button>
        <div className="reader-title">
          <span className="book-title">{doc.title}</span>
          {chapter && <span className="chapter"> · {chapter}</span>}
        </div>
        <div className="reader-tools">
          {toc.length > 0 && (
            <button type="button" onClick={() => setTocOpen((o) => !o)} aria-expanded={tocOpen}>
              Contents
            </button>
          )}
          {fixedLayout ? (
            <button type="button" onClick={() => changeZoom(zoom === "fit-page" ? "fit-width" : "fit-page")}>
              {zoom === "fit-page" ? "Fit width" : "Fit page"}
            </button>
          ) : (
            <div className="font-size" role="group" aria-label="Text size">
              <button type="button" onClick={() => changeFont(-10)} aria-label="Smaller text">
                A−
              </button>
              <button type="button" onClick={() => changeFont(10)} aria-label="Larger text">
                A+
              </button>
            </div>
          )}
        </div>
      </header>

      <div className="reader-body">
        <button type="button" className="page-turn left" onClick={() => void viewRef.current?.goLeft()} aria-label="Previous page">
          ‹
        </button>
        <div ref={containerRef} className="book-view" />
        <button type="button" className="page-turn right" onClick={() => void viewRef.current?.goRight()} aria-label="Next page">
          ›
        </button>
        {status === "loading" && <div className="reader-status">Opening…</div>}
        {status === "error" && (
          <div className="reader-status error" role="alert">
            Couldn’t open this book: {error}
          </div>
        )}
      </div>

      <footer className="reader-foot">
        <input
          type="range"
          min={0}
          max={1}
          step="any"
          value={fraction}
          aria-label="Position in book"
          onChange={(e) => void viewRef.current?.goToFraction(Number(e.target.value))}
        />
        <span className="percent">{Math.round(fraction * 100)}%</span>
      </footer>

      {tocOpen && (
        <aside className="toc" aria-label="Contents">
          <div className="toc-head">
            <strong>Contents</strong>
            <button type="button" className="link" onClick={() => setTocOpen(false)} aria-label="Close contents">
              ✕
            </button>
          </div>
          <TocList
            items={toc}
            current={location?.tocItem?.href}
            onPick={(href) => {
              void viewRef.current?.goTo(href);
              setTocOpen(false);
            }}
          />
        </aside>
      )}

      {selection && <SelectionToolbar selection={selection} onAction={runAction} />}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

function TocList({ items, current, onPick }: { items: TocItem[]; current?: string; onPick: (href: string) => void }) {
  return (
    <ul>
      {items.map((item, i) => (
        <li key={`${item.href}-${i}`}>
          <button type="button" className={item.href === current ? "current" : ""} onClick={() => onPick(item.href)}>
            {item.label}
          </button>
          {item.subitems?.length ? <TocList items={item.subitems} current={current} onPick={onPick} /> : null}
        </li>
      ))}
    </ul>
  );
}
