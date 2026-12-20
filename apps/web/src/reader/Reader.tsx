import type { Document, Highlight, HighlightColor, HighlightPatch, SearchHit, Vault } from "@appreader/core";
import { SyncControl } from "../sync/SyncControl";
import type { SyncService } from "../sync/sync-service";
import { applyTheme, bookCSS, layoutAttributes, loadReadingSettings, type ReadingSettings, saveReadingSettings, stepSetting } from "./reading-settings";
import { ReadingSettingsPanel } from "./ReadingSettingsPanel";
import type { SearchService } from "../search/search-service";
import { CompanionPanel, type CompanionHandle } from "./CompanionPanel";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Annotation, createView, type FoliateView, loadFoliate, type RelocateDetail, type TocItem } from "./foliate";
import { HighlightCard } from "./HighlightCard";
import { COLOR_HEX, contextOf, drawHighlight, drawInPage, reanchor } from "./highlight-dom";
import { openBook } from "./metadata";
import { elementRectInWindow, type NoteContent, readNote } from "./links";
import { NotePopup } from "./NotePopup";
import { LookupPopup } from "./LookupPopup";
import { isDesktop } from "../platform/platform";
import { appSelectionMenu } from "../platform/book-selection";
import { type BookSelection, HIGHLIGHT_COLORS, type SelectionAction, SelectionToolbar } from "./SelectionToolbar";

interface Props {
  vault: Vault;
  doc: Document;
  /** Called with the latest version of the document (progress saved). */
  onClose: (doc: Document) => void;
  /** Where closing goes back to ("Library" or "Notes"). */
  closeLabel?: string;
  sync?: SyncService | null;
  search: SearchService;
  /** Open at this location instead of where you left off (a CFI, or "page:N" for PDFs). */
  startAt?: string;
  /** Opens another book at a location (from a search result). */
  onOpenDocument: (documentId: string, location?: string) => void;
}

const SAVE_DELAY_MS = 1500;
const ZOOM_KEY = "appreader.pdfZoom";
const QUICK_KEY = "appreader.quickHighlight";
const PANEL_KEY = "appreader.panelOpen";
/** Wide enough to open the side panel next to the book without crowding it. */
const WIDE_SCREEN = 1000;

/** Goes to a stored location: a CFI, or "page:N" for a PDF page. */
function goToLocation(view: FoliateView, location: string) {
  const page = /^page:(\d+)$/.exec(location);
  return view.goTo(page ? Number(page[1]) : location);
}

/** "8 min", "1 h 20 min". */
export function formatMinutes(min: number): string {
  const m = Math.max(1, Math.round(min));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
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

export function Reader({ vault, doc, onClose, search, startAt, onOpenDocument, sync, closeLabel = "Library" }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<FoliateView | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [location, setLocation] = useState<RelocateDetail | null>(null);
  const [toc, setToc] = useState<TocItem[]>([]);
  const [tocOpen, setTocOpen] = useState(false);
  const [fixedLayout, setFixedLayout] = useState(false);
  const [reading, setReading] = useState<ReadingSettings>(loadReadingSettings);
  const [moreOpen, setMoreOpen] = useState(false);
  const [readingOpen, setReadingOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [zoom, setZoom] = useState(() => localStorage.getItem(ZOOM_KEY) ?? "fit-page");
  const [selection, setSelection] = useState<BookSelection | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [highlights, setHighlightsState] = useState<Highlight[]>([]);
  const [lost, setLost] = useState<ReadonlySet<string>>(new Set());
  const [card, setCard] = useState<{ id: string; rect: BookSelection["rect"]; justCreated?: boolean; typed?: { text: string; n: number } } | null>(null);
  /** The highlight just made: typing now writes its note (until the page moves or you click). */
  // The highlight that typed keys go to. `id` is null while it is still being saved: keys
  // are kept meanwhile, and the note opens with them once it is.
  const typeTarget = useRef<{ id: string | null; rect: BookSelection["rect"]; text: string } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [quick, setQuick] = useState(() => localStorage.getItem(QUICK_KEY) === "1");
  const [panelOpen, setPanelOpen] = useState(() => localStorage.getItem(PANEL_KEY) === "1");
  const [backTo, setBackTo] = useState<string | null>(null);
  const lastCfi = useRef<string | null>(null);
  const lastPage = useRef<string | null>(null);
  // Android: AppReader's toolbar, not Android's Copy menu, for text selected in the book.
  useEffect(() => appSelectionMenu(), []);

  // Keys keep going to the new highlight's note (even ones that reach the page while the note
  // box is taking focus) until the card closes.
  useEffect(() => {
    if (!card) typeTarget.current = null;
  }, [card]);
  const [lookup, setLookup] = useState<{ text: string; rect: BookSelection["rect"] } | null>(null);
  const closeLookup = useCallback(() => setLookup(null), []);
  const [notePopup, setNotePopup] = useState<{ note: NoteContent; rect: ReturnType<typeof elementRectInWindow>; href: string } | null>(null);
  // The highlight the Related list is for: the last one made or clicked.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const newHighlight = useRef(false);
  // Narrow screens: a small bar after highlighting that opens the Related list.
  const [peek, setPeek] = useState(false);
  const panelRef = useRef<CompanionHandle>(null);
  const pendingSearch = useRef<string | null>(null);

  // Latest values for event listeners registered once.
  const selectionRef = useRef<BookSelection | null>(null);
  selectionRef.current = selection;
  const docRef = useRef(doc);
  const pendingSave = useRef<{ progress: number; position: string } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const savingRef = useRef<Promise<void>>(Promise.resolve());
  const highlightsRef = useRef<Highlight[]>([]);
  const lostRef = useRef<ReadonlySet<string>>(new Set());
  /** When a highlight was last clicked (a tap on it opens its card, not the next page). */
  const annotationAt = useRef(0);
  const wheelRef = useRef({ sum: 0, last: 0, turned: 0 });
  /** Paginated (not scrolling) and, for a PDF, a whole page on screen. */
  const pagesTurn = () => {
    const view = viewRef.current;
    if (!view) return false;
    if (view.isFixedLayout) return (view.renderer.getAttribute?.("zoom") ?? "fit-page") === "fit-page";
    return view.renderer.getAttribute?.("flow") !== "scrolled";
  };
  /** The mouse wheel turns the page: one page per notch, or per swipe on a touchpad. */
  const turnByWheel = (ev: WheelEvent) => {
    if (ev.ctrlKey || !pagesTurn()) return; // Ctrl + wheel zooms
    const delta = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) ? ev.deltaY : ev.deltaX;
    if (!delta) return;
    ev.preventDefault();
    const w = wheelRef.current;
    const now = Date.now();
    // A touchpad sends a stream of small steps: add them up, and turn once per swipe.
    if (now - w.last > 250 || Math.sign(delta) !== Math.sign(w.sum)) w.sum = 0;
    w.last = now;
    w.sum += ev.deltaMode === 1 ? delta * 40 : delta;
    if (Math.abs(w.sum) < 40 || now - w.turned < 350) return;
    w.turned = now;
    const forward = w.sum > 0;
    w.sum = 0;
    void (forward ? viewRef.current?.next() : viewRef.current?.prev());
  };
  /** A tap on the left third goes back a page, on the right third forward. */
  const tapToTurn = (x: number) => {
    const view = viewRef.current;
    const box = (view as unknown as HTMLElement | null)?.getBoundingClientRect?.();
    if (!view || !box || !pagesTurn()) return;
    const at = (x - box.left) / box.width;
    if (at < 1 / 3) void view.goLeft();
    else if (at > 2 / 3) void view.goRight();
  };
  const quickRef = useRef(quick);
  quickRef.current = quick;
  /** Note writes run one at a time, so a colour change and a comment can't clash. */
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  /** PDF page documents by page index, and what was drawn in each. */
  const pdfPages = useRef(new Map<number, globalThis.Document>());
  const pdfDrawn = useRef(new Map<globalThis.Document, { h: Highlight; rects: DOMRect[] }[]>());
  /** Ids of highlights drawn on screen (also exposed as data-drawn, for tests). */
  const drawnIds = useRef(new Set<string>());

  const setHighlights = useCallback((list: Highlight[]) => {
    highlightsRef.current = list;
    setHighlightsState(list);
  }, []);

  const markDrawn = useCallback((id: string, drawn: boolean) => {
    if (drawn) drawnIds.current.add(id);
    else drawnIds.current.delete(id);
    if (containerRef.current) containerRef.current.dataset.drawn = [...drawnIds.current].join(" ");
  }, []);

  const sectionOf = useCallback((h: Highlight): number => {
    try {
      return viewRef.current?.resolveCFI(h.location).index ?? -1;
    } catch {
      return -1;
    }
  }, []);

  /** PDFs: draws the highlights of one page into the page's document. */
  const drawPage = useCallback(
    (index: number) => {
      const view = viewRef.current;
      const page = pdfPages.current.get(index);
      if (!view || !page?.body) return;
      for (const { h } of pdfDrawn.current.get(page) ?? []) markDrawn(h.id, false);
      const items: { h: Highlight; range: Range }[] = [];
      for (const h of highlightsRef.current) {
        if (lostRef.current.has(h.id) || sectionOf(h) !== index) continue;
        try {
          const a = view.resolveCFI(h.location).anchor(page);
          // The range comes from the page's frame, so `instanceof Range` would be false.
          if ("collapsed" in a && !a.collapsed) items.push({ h, range: a });
        } catch {
          // Not on this page.
        }
      }
      const drawn = drawInPage(page, items);
      pdfDrawn.current.set(page, drawn);
      for (const { h } of drawn) markDrawn(h.id, true);
    },
    [markDrawn, sectionOf],
  );

  const draw = useCallback(
    (h: Highlight) => {
      const view = viewRef.current;
      if (!view || lostRef.current.has(h.id)) return;
      if (view.isFixedLayout) drawPage(sectionOf(h));
      else void view.addAnnotation({ value: h.location, color: COLOR_HEX[h.color] } satisfies Annotation);
    },
    [drawPage, sectionOf],
  );

  const undraw = useCallback(
    (h: Highlight) => {
      const view = viewRef.current;
      markDrawn(h.id, false);
      if (!view) return;
      if (view.isFixedLayout) drawPage(sectionOf(h));
      else void view.deleteAnnotation({ value: h.location });
    },
    [drawPage, markDrawn, sectionOf],
  );

  const queue = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const next = writes.current.then(fn);
    writes.current = next.catch(() => {});
    return next;
  }, []);

  const createHighlight = useCallback(
    (sel: BookSelection, color: HighlightColor): Promise<Highlight> => {
      const target = { id: null as string | null, rect: sel.rect, text: "" };
      typeTarget.current = target;
      return queue(async () => {
        const { prefix, suffix } = contextOf(sel.range);
        const chapter = viewRef.current?.lastLocation?.tocItem?.label;
        const h = await vault.createHighlight(docRef.current, { quote: sel.text, prefix, suffix, location: sel.cfi, color, chapter });
        setHighlights([...highlightsRef.current, h]);
        if (typeTarget.current === target) {
          target.id = h.id;
          if (target.text) setCard({ id: h.id, rect: target.rect, typed: { text: target.text, n: target.text.length } });
        }
        newHighlight.current = true;
        setFocusedId(h.id);
        draw(h);
        void search.indexer.noteChanged(h.notePath);
        return h;
      }).catch((e) => {
        if (typeTarget.current === target) typeTarget.current = null;
        throw e;
      });
    },
    [draw, queue, search, setHighlights, vault],
  );

  const updateHighlight = useCallback(
    (id: string, patch: HighlightPatch) =>
      queue(async () => {
        const current = highlightsRef.current.find((x) => x.id === id);
        if (!current) return;
        const next = await vault.updateHighlight(current, patch);
        setHighlights(highlightsRef.current.map((x) => (x.id === id ? next : x)));
        if (patch.color && patch.color !== current.color) draw(next);
        void search.indexer.noteChanged(next.notePath);
      }).catch((e) => {
        console.error(e);
        setToast("Couldn’t save the highlight note");
      }),
    [draw, queue, search, setHighlights, vault],
  );

  const deleteHighlight = useCallback(
    (id: string) =>
      queue(async () => {
        const current = highlightsRef.current.find((x) => x.id === id);
        if (!current) return;
        await vault.deleteHighlight(docRef.current, current);
        setHighlights(highlightsRef.current.filter((x) => x.id !== id));
        setFocusedId((f) => (f === id ? null : f));
        undraw(current);
        void search.indexer.noteChanged(current.notePath);
      }).catch((e) => {
        console.error(e);
        setToast("Couldn’t delete the highlight note");
      }),
    [queue, search, setHighlights, undraw, vault],
  );

  const linkHighlight = useCallback(
    (id: string, target: string, present: boolean) =>
      queue(async () => {
        const current = highlightsRef.current.find((x) => x.id === id);
        if (!current) return;
        const next = await vault.linkFromHighlight(current, target, present);
        setHighlights(highlightsRef.current.map((x) => (x.id === id ? next : x)));
        void search.indexer.noteChanged(next.notePath);
      }).catch((e) => {
        console.error(e);
        setToast("Couldn’t save the link");
      }),
    [queue, search, setHighlights, vault],
  );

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

  const showPanel = useCallback((open: boolean) => {
    setPanelOpen(open);
    localStorage.setItem(PANEL_KEY, open ? "1" : "0");
  }, []);

  // Clicking a highlight makes it the one the Related list is for.
  useEffect(() => {
    if (card) setFocusedId(card.id);
  }, [card]);

  // After a new highlight, open the panel on its Related list when there is room for it.
  useEffect(() => {
    if (!focusedId || !newHighlight.current) return;
    newHighlight.current = false;
    if (window.innerWidth >= WIDE_SCREEN) showPanel(true);
    else if (!panelOpen) setPeek(true);
  }, [focusedId, showPanel, panelOpen]);

  useEffect(() => {
    if (!peek) return;
    const t = setTimeout(() => setPeek(false), 7000);
    return () => clearTimeout(t);
  }, [peek, focusedId]);
  useEffect(() => {
    if (panelOpen) setPeek(false);
  }, [panelOpen]);

  const searchFor = useCallback(
    (q: string) => {
      if (panelRef.current) panelRef.current.search(q);
      else pendingSearch.current = q;
      showPanel(true);
    },
    [showPanel],
  );

  const pendingWeb = useRef<string | null>(null);
  const searchWeb = useCallback(
    (q: string) => {
      if (panelRef.current) panelRef.current.searchWeb(q);
      else pendingWeb.current = q;
      showPanel(true);
    },
    [showPanel],
  );

  const searchWebRef = useRef(searchWeb);
  searchWebRef.current = searchWeb;

  const pendingAiSettings = useRef(false);
  const openAiSettings = useCallback(() => {
    if (panelRef.current) panelRef.current.openAiSettings();
    else pendingAiSettings.current = true;
    showPanel(true);
  }, [showPanel]);

  const pendingAsk = useRef<string | null>(null);
  const askAbout = useCallback(
    (text: string) => {
      if (panelRef.current) panelRef.current.askAbout(text);
      else pendingAsk.current = text;
      showPanel(true);
    },
    [showPanel],
  );

  useEffect(() => {
    if (panelOpen && pendingAsk.current !== null && panelRef.current) {
      panelRef.current.askAbout(pendingAsk.current);
      pendingAsk.current = null;
    }
    if (panelOpen && pendingSearch.current !== null && panelRef.current) {
      panelRef.current.search(pendingSearch.current);
      pendingSearch.current = null;
    }
    if (panelOpen && pendingWeb.current !== null && panelRef.current) {
      panelRef.current.searchWeb(pendingWeb.current);
      pendingWeb.current = null;
    }
    if (panelOpen && pendingAiSettings.current && panelRef.current) {
      panelRef.current.openAiSettings();
      pendingAiSettings.current = false;
    }
  }, [panelOpen]);

  /** Opens a search result: in this book, another book, or (notes) in the panel. */
  const openHit = useCallback(
    (hit: SearchHit) => {
      const c = hit.chunk;
      if (!c.location || !c.documentId) return;
      if (c.documentId !== docRef.current.id) {
        onOpenDocument(c.documentId, c.location);
        return;
      }
      const view = viewRef.current;
      if (!view) return;
      setBackTo(view.lastLocation?.cfi ?? null);
      void goToLocation(view, c.location);
    },
    [onOpenDocument],
  );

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
          createHighlight(sel, action.color).catch((e) => {
            console.error(e);
            showToast("Couldn’t save the highlight");
          });
          break;
        case "ask":
          askAbout(sel.text);
          break;
        case "search":
          searchFor(sel.text);
          break;
        case "web":
          searchWeb(sel.text);
          break;
        case "lookup":
          setLookup({ text: sel.text, rect: sel.rect });
          break;
      }
      clearSelection();
    },
    [askAbout, clearSelection, createHighlight, searchFor, searchWeb, showToast],
  );

  // Ctrl+K on a closed panel: focus its box once it has opened.
  const focusPanelOnOpen = useRef(false);
  useEffect(() => {
    if (panelOpen && focusPanelOnOpen.current) {
      focusPanelOnOpen.current = false;
      panelRef.current?.focus();
    }
  }, [panelOpen]);

  /** Keys work whether focus is in the app or inside the book's frame. */
  const onKey = useCallback(
    (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        if (panelRef.current) panelRef.current.focus();
        else {
          focusPanelOnOpen.current = true;
          showPanel(true);
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setPanelOpen((o) => {
          localStorage.setItem(PANEL_KEY, o ? "0" : "1");
          return !o;
        });
        return;
      }
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const view = viewRef.current;
      if (!view) return;
      // Typing straight after highlighting writes the note.
      // Keys are collected until the note box has focus, so fast typing loses nothing.
      const t = typeTarget.current;
      if (t && !selectionRef.current && e.key.length === 1 && (e.key !== " " || t.text)) {
        e.preventDefault();
        t.text += e.key;
        const typed = { text: t.text, n: t.text.length };
        const id = t.id;
        if (id) setCard((c) => (c?.id === id ? { ...c, typed } : { id, rect: t.rect, typed }));
        return;
      }
      if (selectionRef.current) {
        const k = e.key.toLowerCase();
        const colorIndex = "1234".indexOf(k);
        if (k === "h") runAction({ type: "highlight", color: "yellow" });
        else if (colorIndex >= 0) runAction({ type: "highlight", color: HIGHLIGHT_COLORS[colorIndex] ?? "yellow" });
        else if (k === "a") runAction({ type: "ask" });
        else if (k === "s") runAction({ type: "search" });
        else if (k === "w") runAction({ type: "web" });
        else if (k === "l") runAction({ type: "lookup" });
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
        case "f":
        case "F":
          setFocusMode((f) => !f);
          break;
        case "Escape":
          // Also when the key comes from the book page (focus is often there).
          setFocusMode(false);
          typeTarget.current = null;
          setCard(null);
          setLookup(null);
          setTocOpen(false);
          setReadingOpen(false);
          setNotePopup(null);
          return;
        default:
          return;
      }
      e.preventDefault();
    },
    [clearSelection, runAction, showPanel],
  );

  // Open the book.
  useEffect(() => {
    let cancelled = false;
    let view: FoliateView | null = null;
    docRef.current = doc;

    (async () => {
      const opening = openBook(vault, doc);
      view = await createView();
      if (cancelled || !containerRef.current) return;
      viewRef.current = view;
      containerRef.current.append(view);
      const book = await opening;
      // PDFs: one page at a time, centred (foliate otherwise lays pages out as a book spread).
      if (doc.format === "pdf" && book.rendition) book.rendition.spread = "none";
      await view.open(book);
      if (cancelled) return;

      // Highlights: check each still points at its quote; find it again if the book changed.
      const docs = new Map<number, Promise<globalThis.Document | null>>();
      const sectionDoc = (i: number) => {
        if (!docs.has(i)) docs.set(i, Promise.resolve(view?.book.sections?.[i]?.createDocument?.() ?? null).catch(() => null));
        return docs.get(i) as Promise<globalThis.Document | null>;
      };
      const loaded: Highlight[] = [];
      const lostIds = new Set<string>();
      for (const h of await vault.listHighlights(doc)) {
        const result = await reanchor(view, h, sectionDoc).catch(() => ({ status: "ok" as const }));
        if (result.status === "moved") {
          loaded.push(await vault.updateHighlight(h, { location: result.location }).catch(() => ({ ...h, location: result.location })));
        } else {
          if (result.status === "lost") lostIds.add(h.id);
          loaded.push(h);
        }
      }
      if (cancelled) return;
      lostRef.current = lostIds;
      setLost(lostIds);
      setHighlights(loaded);

      view.addEventListener("draw-annotation", (e) => {
        const { draw: drawWith, annotation } = (e as CustomEvent<{ draw: (f: typeof drawHighlight, o: object) => void; annotation: Annotation }>).detail;
        drawWith(drawHighlight, { color: annotation.color });
        const h = highlightsRef.current.find((x) => x.location === annotation.value);
        if (h) markDrawn(h.id, true);
      });
      view.addEventListener("create-overlay", (e) => {
        const { index } = (e as CustomEvent<{ index: number }>).detail;
        for (const h of highlightsRef.current) if (sectionOf(h) === index) draw(h);
      });
      view.addEventListener("show-annotation", (e) => {
        const { value, range } = (e as CustomEvent<{ value: string; range: Range }>).detail;
        const h = highlightsRef.current.find((x) => x.location === value);
        const owner = range?.startContainer?.ownerDocument;
        const rect = h && owner ? rangeRectInWindow(range, owner) : null;
        if (h && rect) {
          annotationAt.current = Date.now();
          setCard({ id: h.id, rect });
        }
      });

      // Links in the book: a footnote shows in a popup; other links jump, with
      // "Back to where I was"; web links open in the panel (desktop) or a new tab.
      view.addEventListener("link", (e) => {
        const { a, href } = (e as CustomEvent<{ a: Element; href: string }>).detail;
        e.preventDefault();
        const v = viewRef.current;
        if (!v) return;
        void (async () => {
          const note = await readNote(v.book, a, href).catch(() => null);
          if (note) {
            setNotePopup({ note, rect: elementRectInWindow(a), href });
            return;
          }
          setBackTo(v.lastLocation?.cfi ?? null);
          await v.goTo(href);
        })();
      });
      view.addEventListener("external-link", (e) => {
        e.preventDefault();
        const { href_ } = (e as CustomEvent<{ href_: string }>).detail;
        if (!/^https?:/i.test(href_)) return;
        if (isDesktop) searchWebRef.current(href_);
        else window.open(href_, "_blank", "noopener,noreferrer");
      });

      view.addEventListener("relocate", (e) => {
        const detail = (e as CustomEvent<RelocateDetail>).detail;
        setLocation(detail);
        setSelection(null);
        // Clicking in the page can report the same place again: only a real move closes the footnote.
        if (detail.cfi !== lastCfi.current) setNotePopup(null);
        lastCfi.current = detail.cfi;
        // The highlight card, and typing into a new highlight's note, last until the page really
        // turns. (The reported place can shift slightly on the same page, e.g. when the
        // selection is cleared, which would close the note while you type.)
        const page = `${detail.section?.current}:${detail.location?.current}`;
        if (page !== lastPage.current) {
          setCard(null);
          setLookup(null);
          typeTarget.current = null;
        }
        lastPage.current = page;
        if (detail.cfi && Number.isFinite(detail.fraction)) {
          pendingSave.current = { progress: Math.round(detail.fraction * 10000) / 10000, position: detail.cfi };
          clearTimeout(saveTimer.current);
          saveTimer.current = setTimeout(() => void flushSave(), SAVE_DELAY_MS);
        }
      });

      view.addEventListener("load", (e) => {
        const { doc: sectionDoc, index } = (e as CustomEvent<{ doc: globalThis.Document; index: number }>).detail;
        sectionDoc.addEventListener("keydown", onKey);
        sectionDoc.addEventListener("pointerdown", () => {
          setNotePopup(null);
          setLookup(null);
          typeTarget.current = null;
        });
        const readSelection = (plain = false) => {
          const sel = sectionDoc.getSelection();
          const text = sel?.toString().trim() ?? "";
          if (!sel || sel.isCollapsed || !text || !sel.rangeCount) return setSelection(null);
          const range = sel.getRangeAt(0);
          const rect = rangeRectInWindow(range, sectionDoc);
          if (!rect || !viewRef.current) return setSelection(null);
          const selection: BookSelection = { text, index, rect, range, cfi: viewRef.current.getCFI(index, range) };
          // Quick-highlight: selecting highlights at once. A single word, or holding Alt/Option, selects only.
          if (quickRef.current && !plain && /\s/.test(text)) {
            setSelection(null);
            createHighlight(selection, "yellow")
              .then((h) => {
                viewRef.current?.deselect();
                setCard({ id: h.id, rect, justCreated: true });
              })
              .catch(() => showToast("Couldn’t save the highlight"));
            return;
          }
          setSelection(selection);
        };
        // Show the toolbar when the selection is finished, not while dragging.
        // A mouse: when the button is released. A touch screen: long-press
        // and the selection handles send no "released" (the touch is
        // cancelled), so the toolbar comes once the selection stops changing.
        // Only a mouse button counts as "still dragging": Android doesn't end
        // a touch that turned into a long-press selection.
        let pressed = false;
        let settle: ReturnType<typeof setTimeout> | undefined;
        sectionDoc.addEventListener("pointerdown", (ev) => {
          pressed = ev.pointerType === "mouse";
          clearTimeout(settle);
        });
        sectionDoc.addEventListener("pointercancel", () => {
          pressed = false;
        });
        sectionDoc.addEventListener("pointerup", (ev) => {
          pressed = false;
          clearTimeout(settle);
          const plain = ev.altKey;
          setTimeout(() => readSelection(plain), 0);
        });
        sectionDoc.addEventListener("keyup", (ev) => {
          if (ev.shiftKey) readSelection();
        });
        sectionDoc.addEventListener("selectionchange", () => {
          clearTimeout(settle);
          if (sectionDoc.getSelection()?.isCollapsed) return setSelection(null);
          if (pressed) return; // a mouse still dragging: wait for pointerup
          setSelection(null); // hidden while the handles move
          settle = setTimeout(() => {
            if (!pressed) readSelection();
          }, 450);
        });

        // Turning pages without the arrows: the mouse wheel (or a touchpad)
        // on a computer, a tap on the left or right side on a touch screen.
        sectionDoc.addEventListener("wheel", (ev) => turnByWheel(ev), { passive: false });
        // Taps are read from the touch itself, not from "click": the reader
        // library cancels touch moves to swipe pages, which can stop the
        // browser from sending a click after a touch.
        let down: { x: number; y: number; t: number } | null = null;
        sectionDoc.addEventListener("touchstart", (ev) => {
          const t = ev.touches.length === 1 ? ev.touches[0] : null;
          down = t ? { x: t.clientX, y: t.clientY, t: Date.now() } : null;
        }, { passive: true });
        sectionDoc.addEventListener("touchend", (ev) => {
          const start = down;
          down = null;
          const t = ev.changedTouches[0];
          // A tap: short, without moving (not a swipe or a long-press), on
          // nothing that does something itself (a link, a highlight, a form).
          if (!start || !t || ev.touches.length) return;
          if (Date.now() - start.t > 400 || Math.hypot(t.clientX - start.x, t.clientY - start.y) > 12) return;
          if (!sectionDoc.getSelection()?.isCollapsed) return;
          if ((ev.target as Element | null)?.closest?.("a, button, input, textarea, select, label, audio, video, [onclick]")) return;
          const frame = sectionDoc.defaultView?.frameElement as HTMLElement | null;
          if (!frame) return;
          const f = frame.getBoundingClientRect();
          const x = f.left + t.clientX * (frame.offsetWidth ? f.width / frame.offsetWidth : 1);
          // After a highlight's own click (which opens its card) has had its turn.
          const at = Date.now();
          setTimeout(() => {
            if (annotationAt.current >= at - 50) return;
            tapToTurn(x);
          }, 120);
        }, { passive: true });

        // PDFs: draw highlights on the page, and open the card when one is clicked.
        if (view?.isFixedLayout) {
          pdfPages.current.set(index, sectionDoc);
          drawPage(index);
          // pdf.js fills the text layer after the page loads: draw again once it's there.
          const textLayer = sectionDoc.querySelector(".textLayer");
          if (textLayer) {
            let t: ReturnType<typeof setTimeout> | undefined;
            const observer = new MutationObserver(() => {
              clearTimeout(t);
              t = setTimeout(() => drawPage(index), 50);
            });
            observer.observe(textLayer, { childList: true, subtree: true });
            setTimeout(() => observer.disconnect(), 10000);
          }
          sectionDoc.addEventListener("click", (ev) => {
            if (!sectionDoc.getSelection()?.isCollapsed) return;
            const hit = (pdfDrawn.current.get(sectionDoc) ?? []).find(({ rects }) =>
              rects.some((r) => ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom),
            );
            if (!hit) return;
            annotationAt.current = Date.now();
            const box = hit.rects.reduce(
              (a, r) => ({ top: Math.min(a.top, r.top), bottom: Math.max(a.bottom, r.bottom), left: Math.min(a.left, r.left), right: Math.max(a.right, r.right) }),
              { top: Infinity, bottom: -Infinity, left: Infinity, right: -Infinity },
            );
            const frame = sectionDoc.defaultView?.frameElement as HTMLElement | null;
            if (!frame) return;
            const f = frame.getBoundingClientRect();
            const sx = frame.offsetWidth ? f.width / frame.offsetWidth : 1;
            const sy = frame.offsetHeight ? f.height / frame.offsetHeight : 1;
            setCard({
              id: hit.h.id,
              rect: { top: f.top + box.top * sy, bottom: f.top + box.bottom * sy, left: f.left + box.left * sx, right: f.left + box.right * sx },
            });
          });
        }
      });

      setFixedLayout(view.isFixedLayout);
      if (view.isFixedLayout) view.renderer.setAttribute("zoom", localStorage.getItem(ZOOM_KEY) ?? "fit-page");
      else {
        const rs = loadReadingSettings();
        for (const [k, v] of Object.entries(layoutAttributes(rs))) view.renderer.setAttribute(k, v);
        view.renderer.setStyles?.(bookCSS(rs));
      }
      setToc(view.book.toc ?? []);
      const start = startAt && !startAt.startsWith("page:") ? startAt : doc.position;
      try {
        await view.init({ lastLocation: start ?? null, showTextStart: !start });
      } catch (e) {
        // The saved place no longer exists (e.g. the book file was replaced by
        // another edition): open at the start of its chapter instead of failing.
        if (!start) throw e;
        console.warn("Saved reading position is no longer valid; opening its chapter instead.", e);
        let index: number | undefined;
        try {
          index = view.resolveCFI(start)?.index;
        } catch {}
        await view.init({ lastLocation: typeof index === "number" ? index : null, showTextStart: typeof index !== "number" });
      }
      if (startAt?.startsWith("page:")) await goToLocation(view, startAt);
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
      // Closing while the book is still opening must never break the app.
      try {
        view?.close();
      } catch (e) {
        console.warn("closing the book:", e);
      }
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

  function applyReading(next: ReadingSettings) {
    setReading(next);
    saveReadingSettings(next);
    applyTheme(next.theme);
    const view = viewRef.current;
    if (!view || view.isFixedLayout) return;
    for (const [k, v] of Object.entries(layoutAttributes(next))) {
      if (view.renderer.getAttribute?.(k) !== v) view.renderer.setAttribute(k, v);
    }
    view.renderer.setStyles?.(bookCSS(next));
  }

  // The wheel over the margins around the page turns it too (inside the
  // page, the book's own frame handles it).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => turnByWheel(ev);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // "Match system": follow the system's light/dark switch while reading.
  useEffect(() => {
    if (reading.theme !== "system") return;
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const update = () => applyReading(reading);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reading]);

  function changeFont(dir: 1 | -1) {
    applyReading(stepSetting(reading, "fontScale", dir));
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

  // Saved web pages: Archive when you've read it (back to the library), or back to Read later.
  const [archived, setArchived] = useState(doc.status === "archived");
  async function toggleArchived() {
    await flushSave();
    docRef.current = await vault.updateDocument(docRef.current, { status: archived ? "unread" : "archived" });
    if (archived) setArchived(false);
    else onClose(docRef.current);
  }

  const fraction = location && Number.isFinite(location.fraction) ? location.fraction : doc.progress;
  const chapter = location?.tocItem?.label;

  const focused = focusedId ? (highlights.find((x) => x.id === focusedId) ?? null) : null;

  return (
    <div className={`reader${panelOpen ? " with-panel" : ""}${focusMode ? " focus" : ""}`}>
      <header className="reader-bar">
        <button type="button" onClick={() => void close()} title={`Back to ${closeLabel.toLowerCase()}`}>
          ← <span className="back-label">{closeLabel}</span>
        </button>
        <div className="reader-title">
          <span className="book-title">{doc.title}</span>
          {chapter && <span className="chapter"> · {chapter}</span>}
        </div>
        <div className="reader-tools">
          {sync?.getStatus().connected && <SyncControl service={sync} />}
          <button type="button" onClick={() => showPanel(!panelOpen)} aria-expanded={panelOpen} aria-label="Search and ask" title="Search and ask (Ctrl+K)">
            ✦ Ask
          </button>
          {/* On a phone these go under ⋯ so the bar fits; on a wide screen they sit in the bar. */}
          <button type="button" className="more-toggle" aria-label="More" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)}>
            ⋯
          </button>
          <div className={`reader-more${moreOpen ? " open" : ""}`} onClick={() => setMoreOpen(false)}>
            {doc.format === "html" && (
              <button type="button" onClick={() => void toggleArchived()} title={archived ? "Move back to Read later" : "Done reading: archive it and go back to the library"}>
                {archived ? "Unarchive" : "Archive"}
              </button>
            )}
            <button type="button" onClick={() => setListOpen((o) => !o)} aria-expanded={listOpen}>
              Highlights{highlights.length ? ` (${highlights.length})` : ""}
            </button>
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
              <div className="font-size" role="group" aria-label="Text size" onClick={(e) => e.stopPropagation()}>
                <button type="button" onClick={() => changeFont(-1)} aria-label="Smaller text">
                  A−
                </button>
                <button type="button" onClick={() => changeFont(1)} aria-label="Larger text">
                  A+
                </button>
              </div>
            )}
          </div>
          <div className="reading-settings-wrap">
            <button type="button" onClick={() => setReadingOpen((o) => !o)} aria-expanded={readingOpen} aria-label="Reading settings" title="Reading settings: theme, font, spacing, layout">
              Aa
            </button>
            {readingOpen && (
              <ReadingSettingsPanel
                settings={reading}
                fixedLayout={fixedLayout}
                onChange={applyReading}
                onClose={() => setReadingOpen(false)}
                focusMode={focusMode}
                onFocusMode={(on) => {
                  setFocusMode(on);
                  setReadingOpen(false);
                }}
              />
            )}
          </div>
        </div>
      </header>

      <div className="reader-body">
        <button type="button" className="page-turn left" onClick={() => void viewRef.current?.goLeft()} aria-label="Previous page">
          ‹
        </button>
        <div ref={containerRef} className={`book-view${fixedLayout ? " fixed-layout" : ""}`} />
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

      {peek && !card && (
        <button
          type="button"
          className="related-peek"
          onClick={() => {
            setPeek(false);
            showPanel(true);
          }}
        >
          <span>Highlighted. Link it to related notes</span>
          <span aria-hidden="true">→</span>
        </button>
      )}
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
        {!fixedLayout && location?.time && Number.isFinite(location.time.section) && (
          <span className="time-left" title={`About ${formatMinutes(location.time.total)} left in the book`}>
            {location.time.section < 1 ? "Less than a minute left in chapter" : `${formatMinutes(location.time.section)} left in chapter`}
          </span>
        )}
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

      {listOpen && (
        <aside className="toc hl-list" aria-label="Highlights">
          <div className="toc-head">
            <strong>Highlights</strong>
            <button type="button" className="link" onClick={() => setListOpen(false)} aria-label="Close highlights">
              ✕
            </button>
          </div>
          {highlights.length === 0 ? (
            <p className="hl-empty">Select text and pick a colour (or press H) to highlight it.</p>
          ) : (
            <ul>
              {highlights.map((h) => (
                <li key={h.id}>
                  <button
                    type="button"
                    disabled={lost.has(h.id)}
                    onClick={() => {
                      void viewRef.current?.goTo(h.location);
                      setListOpen(false);
                    }}
                  >
                    <span className={`hl-dot ${h.color}`} aria-hidden="true" />
                    <span className="hl-quote">{h.quote}</span>
                    {h.comment && <span className="hl-comment">{h.comment}</span>}
                    {lost.has(h.id) && <span className="hl-lost">Not found in this version of the book</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <label className="hl-quick">
            <input
              type="checkbox"
              checked={quick}
              onChange={(e) => {
                setQuick(e.target.checked);
                localStorage.setItem(QUICK_KEY, e.target.checked ? "1" : "0");
              }}
            />
            Highlight as soon as I select text (hold Alt to just select)
          </label>
        </aside>
      )}

      {panelOpen && (
        <CompanionPanel
          ref={panelRef}
          service={search}
          documentId={doc.id}
          onOpen={openHit}
          onClose={() => showPanel(false)}
          saveTarget={focused ? { notePath: focused.notePath, label: "this highlight’s note" } : { notePath: docRef.current.notePath, label: "the book’s note" }}
          onSaveDiscussion={(notePath, question, answer) =>
            queue(() => vault.saveDiscussion(notePath, question, answer)).then(() => void search.indexer.noteChanged(notePath))
          }
          related={focused ? { highlight: focused, onLink: (target, present) => linkHighlight(focused.id, target, present) } : null}
        />
      )}
      {lookup && (
        <LookupPopup
          key={lookup.text}
          text={lookup.text}
          rect={lookup.rect}
          bookLanguage={[viewRef.current?.book?.metadata?.language ?? []].flat()[0]}
          onOpenUrl={(url) => {
            setLookup(null);
            if (isDesktop) searchWeb(url);
            else window.open(url, "_blank", "noopener,noreferrer");
          }}
          onSetUpAi={() => {
            setLookup(null);
            openAiSettings();
          }}
          onClose={closeLookup}
        />
      )}
      {notePopup && (
        <NotePopup
          note={notePopup.note}
          rect={notePopup.rect}
          onClose={() => setNotePopup(null)}
          onGo={() => {
            const view = viewRef.current;
            setNotePopup(null);
            if (!view) return;
            setBackTo(view.lastLocation?.cfi ?? null);
            void view.goTo(notePopup.href);
          }}
        />
      )}
      {backTo && (
        <button
          type="button"
          className="back-chip"
          onClick={() => {
            if (viewRef.current) void viewRef.current.goTo(backTo);
            setBackTo(null);
          }}
        >
          ← Back to where I was
        </button>
      )}

      {selection && <SelectionToolbar selection={selection} onAction={runAction} />}
      {card &&
        (() => {
          const h = highlights.find((x) => x.id === card.id);
          return h ? (
            <HighlightCard
              key={h.id}
              highlight={h}
              rect={card.rect}
              typed={card.typed}
              justCreated={card.justCreated}
              onColor={(color) => void updateHighlight(h.id, { color })}
              onComment={(comment) => void updateHighlight(h.id, { comment })}
              onDelete={() => {
                setCard(null);
                void deleteHighlight(h.id);
              }}
              onClose={() => setCard(null)}
              onShowRelated={
                panelOpen
                  ? undefined
                  : () => {
                      setFocusedId(h.id);
                      setCard(null);
                      showPanel(true);
                    }
              }
            />
          ) : null;
        })()}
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
