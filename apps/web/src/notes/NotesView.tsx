// The notes view: every note in the vault (explorer), the open note (read or
// edit, with [[ autocomplete), and the notes that link to it (backlinks).
// Links are the [[wikilinks]] written in the notes, so Obsidian shows the
// same ones. On a phone, the explorer and the note take turns on screen.

import { backlinkContext, createNote, deleteNote, describeNote, loadNotes, NoteGraph, renameNote, type NoteInfo, type NoteKind, type Vault } from "@appreader/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GraphView } from "./GraphView";
import { renderNote, withoutTagLines, splitNote } from "./markdown";

type Filter = "all" | "note" | "highlight" | "source";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "note", label: "My notes" },
  { id: "highlight", label: "Highlights" },
  { id: "source", label: "Books & pages" },
];

const KIND_LABEL: Record<NoteKind, string> = { note: "Note", highlight: "Highlight", book: "Book", article: "Page" };

const matchesFilter = (n: NoteInfo, f: Filter) =>
  f === "all" || (f === "note" && n.kind === "note") || (f === "highlight" && n.kind === "highlight") || (f === "source" && (n.kind === "book" || n.kind === "article"));

interface Props {
  vault: Vault;
  /** Bumped when sync changed files here. */
  synced: number;
  onBack: () => void;
  onOpenDocument: (id: string, at?: string) => void;
  /** A note was written (so search can look again). */
  onChanged: () => void;
  /** Opens this note first (e.g. from a link elsewhere). */
  initialPath?: string;
}

export function NotesView({ vault, synced, onBack, onOpenDocument, onChanged, initialPath }: Props) {
  const [notes, setNotes] = useState<NoteInfo[] | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [tag, setTag] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [openPath, setOpenPath] = useState<string | null>(initialPath ?? null);
  const [creating, setCreating] = useState(false);
  // The graph is what Notes shows first (on a wide screen), as in Obsidian.
  const [showGraph, setShowGraph] = useState(() => !initialPath && window.matchMedia("(min-width: 701px)").matches);
  const [hideOrphans, setHideOrphans] = useState(false);
  /** Opens a note (which takes the graph's place). */
  const openNote = useCallback((p: string) => {
    setShowGraph(false);
    setOpenPath(p);
  }, []);

  const reload = useCallback(async () => setNotes(await loadNotes(vault.fs)), [vault]);
  useEffect(() => {
    void reload();
  }, [reload, synced]);
  // Edits made in another app (Obsidian) show up when the window comes back.
  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);

  const graph = useMemo(() => new NoteGraph(notes ?? []), [notes]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (notes ?? [])
      .filter((n) => matchesFilter(n, filter))
      .filter((n) => !tag || n.tags.includes(tag))
      .filter((n) => !q || n.title.toLowerCase().includes(q) || n.excerpt.toLowerCase().includes(q) || n.tags.some((t) => t.includes(q.replace(/^#/, ""))))
      .sort((a, b) => b.modified - a.modified || a.title.localeCompare(b.title));
  }, [notes, filter, tag, query]);

  const shownPaths = useMemo(() => new Set(shown.map((n) => n.path)), [shown]);

  /** A note changed here: update it in the list without reading the whole vault again. */
  const updated = useCallback(
    (path: string, text: string) => {
      setNotes((list) => {
        const info = describeNote(path, text, Date.now());
        const rest = (list ?? []).filter((n) => n.path !== path);
        return [...rest, info];
      });
      onChanged();
    },
    [onChanged],
  );

  const openOrCreate = useCallback(
    async (target: string) => {
      const existing = graph.resolve(target);
      if (existing) return openNote(existing);
      const path = await createNote(vault.fs, target);
      updated(path, await vault.fs.readText(path));
      openNote(path);
    },
    [graph, vault, updated, openNote],
  );

  return (
    <div className={`notes-view ${openPath || showGraph ? "has-note" : ""}`}>
      <header className="topbar notes-topbar">
        <button type="button" onClick={onBack}>
          ← Library
        </button>
        <h1 className="notes-heading">Notes</h1>
        <div className="topbar-actions">
          <button type="button" aria-pressed={showGraph} className={showGraph ? "active" : ""} onClick={() => setShowGraph(!showGraph)}>
            Graph
          </button>
          <button type="button" className="primary" onClick={() => setCreating(true)}>
            New note
          </button>
        </div>
      </header>

      <div className="notes-body">
        <aside className="notes-explorer" aria-label="Notes">
          <input className="notes-search" type="search" placeholder="Filter notes…" aria-label="Filter notes" value={query} onChange={(e) => setQuery(e.target.value)} />
          <div className="notes-filters" role="radiogroup" aria-label="Show">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" role="radio" aria-checked={filter === f.id} className={filter === f.id ? "active" : ""} onClick={() => setFilter(f.id)}>
                {f.label}
              </button>
            ))}
          </div>
          {graph.tags().length > 0 && (
            <div className="notes-tags" aria-label="Tags">
              {graph.tags().slice(0, 20).map(({ tag: t, count }) => (
                <button key={t} type="button" className={tag === t ? "active" : ""} aria-pressed={tag === t} onClick={() => setTag(tag === t ? null : t)}>
                  #{t} <span className="count">{count}</span>
                </button>
              ))}
            </div>
          )}
          <ul className="notes-list">
            {notes === null ? null : shown.length === 0 ? (
              <li className="notes-empty">{notes.length === 0 ? "No notes yet. Highlight something in a book, or make a New note." : "No notes match."}</li>
            ) : (
              shown.map((n) => (
                <li key={n.path}>
                  <button type="button" className={`note-item ${openPath === n.path ? "active" : ""}`} aria-current={openPath === n.path ? "true" : undefined} onClick={() => {
                      setShowGraph(false);
                      setOpenPath(n.path);
                    }}>
                    <span className="note-item-top">
                      <span className="note-item-title">{n.title}</span>
                      <span className={`kind kind-${n.kind}`}>{KIND_LABEL[n.kind]}</span>
                    </span>
                    {n.excerpt && n.excerpt !== n.title && n.kind !== "book" && n.kind !== "article" && <span className="note-item-excerpt">{n.excerpt}</span>}
                  </button>
                </li>
              ))
            )}
          </ul>
        </aside>

        {showGraph ? (
          <section className="note-pane graph-pane" aria-label="Graph">
            <div className="graph-toolbar">
              <button type="button" className="note-back" onClick={() => setShowGraph(false)} aria-label="Back to notes">
                ←
              </button>
              <h2 className="note-title">Graph</h2>
              <label className="graph-option">
                <input type="checkbox" checked={hideOrphans} onChange={(e) => setHideOrphans(e.target.checked)} /> Hide notes without links
              </label>
            </div>
            <p className="muted small graph-hint">
              {window.matchMedia("(pointer: coarse)").matches
                ? "Bigger dots have more links. Tap a note to open it."
                : "Bigger dots have more links. Follows the list's filters. Point at a note to see its links; click it to open it."}
            </p>
            <GraphView
              graph={graph}
              only={shownPaths}
              hideOrphans={hideOrphans}
              focus={openPath ?? undefined}
              label="Graph of notes"
              className="graph-full"
              onOpen={(p) => {
                setShowGraph(false);
                setOpenPath(p);
              }}
            />
          </section>
        ) : openPath && graph.byPath.has(openPath) ? (
          <NotePane
            key={openPath}
            vault={vault}
            path={openPath}
            graph={graph}
            onOpen={openNote}
            onOpenTarget={(t) => void openOrCreate(t)}
            onClose={() => setOpenPath(null)}
            onSaved={updated}
            onOpenDocument={onOpenDocument}
            onTag={(t) => {
              setTag(t);
              setFilter("all");
              setOpenPath(null);
            }}
            onDeleted={async () => {
              setOpenPath(null);
              await reload();
              onChanged();
            }}
            onRenamed={async (p) => {
              await reload();
              setOpenPath(p);
              onChanged();
            }}
          />
        ) : (
          <section className="note-pane note-pane-empty">
            <p>Choose a note on the left, or make a New note.</p>
          </section>
        )}
      </div>

      {creating && (
        <NewNoteDialog
          onCancel={() => setCreating(false)}
          onCreate={async (title) => {
            const path = await createNote(vault.fs, title);
            updated(path, await vault.fs.readText(path));
            setCreating(false);
            openNote(path);
          }}
        />
      )}
    </div>
  );
}

function NewNoteDialog({ onCancel, onCreate }: { onCancel: () => void; onCreate: (title: string) => Promise<void> }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal sync-dialog" role="dialog" aria-modal="true" aria-label="New note" onKeyDown={(e) => e.key === "Escape" && onCancel()}>
        <header>
          <h2>New note</h2>
          <button type="button" className="link" onClick={onCancel} aria-label="Close">
            ✕
          </button>
        </header>
        <form
          className="sync-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!title.trim() || busy) return;
            setBusy(true);
            await onCreate(title.trim()).finally(() => setBusy(false));
          }}
        >
          <label>
            Title
            <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Models are compression" />
          </label>
          <p className="muted small">The title is the note's file name: other notes link to it with [[its title]].</p>
          <button type="submit" className="primary" disabled={!title.trim() || busy}>
            Create
          </button>
        </form>
      </div>
    </div>,
    document.body,
  );
}

interface PaneProps {
  vault: Vault;
  path: string;
  graph: NoteGraph;
  onOpen: (path: string) => void;
  onOpenTarget: (target: string) => void;
  onClose: () => void;
  onSaved: (path: string, text: string) => void;
  onOpenDocument: (id: string, at?: string) => void;
  /** Show the notes with this #tag. */
  onTag: (tag: string) => void;
  /** The note was renamed (links elsewhere were updated too). */
  onRenamed: (newPath: string) => void;
  /** The note was deleted. */
  onDeleted: () => void;
}

function NotePane({ vault, path, graph, onOpen, onOpenTarget, onClose, onSaved, onOpenDocument, onRenamed, onTag, onDeleted }: PaneProps) {
  const info = graph.byPath.get(path)!;
  const [text, setText] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error">("saved");
  const [backlinks, setBacklinks] = useState<{ path: string; lines: string[] }[]>([]);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pending = useRef<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const canRename = info.kind === "note" || info.kind === "highlight";
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const remove = async () => {
    // Nothing typed may be saved after the file is gone (it would come back).
    clearTimeout(saveTimer.current);
    pending.current = null;
    try {
      await vault.withFile(path, () => deleteNote(vault.fs, graph, path));
      onDeleted();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    let live = true;
    void vault.fs.readText(path).then((t) => live && setText(t), () => live && setText(""));
    return () => {
      live = false;
    };
  }, [vault, path]);

  // Backlinks with the lines that link here.
  useEffect(() => {
    let live = true;
    void (async () => {
      const out: { path: string; lines: string[] }[] = [];
      for (const from of graph.backlinkPaths(path)) {
        const t = await vault.fs.readText(from).catch(() => "");
        out.push({ path: from, lines: backlinkContext(t, graph, path) });
      }
      if (live) setBacklinks(out);
    })();
    return () => {
      live = false;
    };
  }, [vault, graph, path]);

  const { head, body } = useMemo(() => splitNote(text ?? ""), [text]);
  const meta = useMemo(() => {
    const m: Record<string, string> = {};
    for (const line of head.split("\n")) {
      const kv = /^(\w+):\s*(.*)$/.exec(line.trim());
      if (kv) m[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, "");
    }
    return m;
  }, [head]);

  const save = useCallback(
    async (newBody: string) => {
      setSaveState("saving");
      try {
        const latest = await vault.withFile(path, async () => {
          // Keep the frontmatter as it is on disk now (sync or the reader may have changed it).
          const onDisk = await vault.fs.readText(path).catch(() => text ?? "");
          const next = splitNote(onDisk).head + newBody;
          await vault.fs.writeText(path, next);
          return next;
        });
        pending.current = null;
        setText(latest);
        setSaveState("saved");
        onSaved(path, latest);
      } catch {
        setSaveState("error");
      }
    },
    [vault, path, text, onSaved],
  );

  // Save what's typed a moment after typing stops, and when leaving the note.
  useEffect(
    () => () => {
      clearTimeout(saveTimer.current);
      if (pending.current !== null) void save(pending.current);
    },
    [save],
  );

  const onDraft = (value: string) => {
    setDraft(value);
    pending.current = value;
    setSaveState("saving");
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void save(value), 700);
  };

  // The title is in the toolbar already: don't repeat the note's own "# Title" under it.
  const html = useMemo(() => {
    const shown = body.replace(/^\s*#\s+(.+)\n?/, (m, h: string) => (h.trim() === info.title ? "" : m));
    return renderNote(withoutTagLines(shown), (t) => graph.resolve(t));
  }, [body, graph, info.title]);

  const onBodyClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    if (a.dataset.path) {
      e.preventDefault();
      onOpen(a.dataset.path);
    } else if (a.dataset.missing) {
      e.preventDefault();
      onOpenTarget(a.dataset.missing);
    } else if (a.getAttribute("href")?.startsWith("http")) {
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
    }
  };

  const documentId = info.kind === "highlight" ? info.documentId : info.kind === "book" || info.kind === "article" ? info.documentId : undefined;

  return (
    <section className="note-pane" aria-label={info.title}>
      <div className="note-toolbar">
        <button type="button" className="note-back" onClick={onClose} aria-label="Back to notes">
          ←
        </button>
        <span className={`kind kind-${info.kind}`}>{KIND_LABEL[info.kind]}</span>
        {renaming !== null ? (
          <form
            className="rename-form"
            onSubmit={async (e) => {
              e.preventDefault();
              clearTimeout(saveTimer.current);
              if (pending.current !== null) await save(pending.current);
              try {
                const r = await renameNote(vault.fs, graph, path, renaming);
                setRenaming(null);
                setRenameError(null);
                onRenamed(r.path);
              } catch (err) {
                setRenameError(err instanceof Error ? err.message : String(err));
              }
            }}
          >
            <input
              autoFocus
              aria-label="New name"
              value={renaming}
              onChange={(e) => setRenaming(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setRenaming(null);
                  setRenameError(null);
                }
              }}
            />
            <button type="submit" className="primary">
              Rename
            </button>
            <button type="button" onClick={() => (setRenaming(null), setRenameError(null))}>
              Cancel
            </button>
            {renameError && (
              <span role="alert" className="error small">
                {renameError}
              </span>
            )}
          </form>
        ) : (
          <h2 className="note-title">{info.title}</h2>
        )}
        <div className="note-toolbar-actions">
          {canRename && renaming === null && (
            <button type="button" onClick={() => setRenaming(info.name)} title="Rename this note; links to it follow">
              Rename
            </button>
          )}
          {editing && <span className={`save-state ${saveState}`}>{saveState === "saving" ? "Saving…" : saveState === "error" ? "Couldn’t save" : "Saved"}</span>}
          {documentId && (
            <button type="button" onClick={() => onOpenDocument(documentId, info.kind === "highlight" ? meta.location : undefined)}>
              {info.kind === "highlight" ? "Open in book" : "Open"}
            </button>
          )}
          <button
            type="button"
            className={editing ? "primary" : ""}
            onClick={() => {
              if (editing) {
                clearTimeout(saveTimer.current);
                if (pending.current !== null) void save(pending.current);
              } else setDraft(body);
              setEditing(!editing);
            }}
          >
            {editing ? "Done" : "Edit"}
          </button>
        </div>
      </div>

      {info.tags.length > 0 && (
        <div className="note-tags">
          {info.tags.map((t) => (
            <button key={t} type="button" className="tag" title={`Show notes tagged #${t}`} onClick={() => onTag(t)}>
              #{t}
            </button>
          ))}
        </div>
      )}

      {text === null ? null : editing ? (
        <LinkEditor value={draft} onChange={onDraft} notes={graph.notes.filter((n) => n.path !== path)} />
      ) : (
        // biome-ignore lint: links inside are handled by delegation
        <article className="note-body markdown" onClick={onBodyClick} dangerouslySetInnerHTML={{ __html: html || "<p class='muted'>Empty note. Click Edit to write.</p>" }} />
      )}

      <section className={`backlinks ${backlinks.length === 0 ? "backlinks-none" : ""}`} aria-label="Backlinks">
        <h3>
          Linked from <span className="count">{backlinks.length}</span>
        </h3>
        {backlinks.length === 0 ? (
          <p className="muted">No notes link here yet. Write [[{info.name}]] in another note to link it.</p>
        ) : (
          <ul>
            {backlinks.map((b) => (
              <li key={b.path}>
                <button type="button" className="link" onClick={() => onOpen(b.path)}>
                  {graph.byPath.get(b.path)?.title ?? b.path}
                </button>
                {b.lines.slice(0, 2).map((l) => (
                  <div key={l} className="backlink-line">
                    {l.replace(/!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_m, t: string, alias?: string) => alias ?? t)}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        )}
        {graph.unresolved(path).length > 0 && (
          <p className="unresolved">
            Not written yet:{" "}
            {graph.unresolved(path).map((t) => (
              <button key={t} type="button" className="link" onClick={() => onOpenTarget(t)}>
                {t}
              </button>
            ))}
          </p>
        )}
      </section>
      <LocalGraph graph={graph} path={path} onOpen={onOpen} />
      {canRename && (
        <div className="note-delete">
          {confirmDelete ? (
            <div role="alertdialog" aria-label="Delete this note?" className="note-delete-confirm">
              <p>
                Delete “{info.title}”?{" "}
                {info.kind === "highlight" ? "The highlight comes off the page in the book too. " : ""}
                {backlinks.length > 0
                  ? `${backlinks.length} ${backlinks.length === 1 ? "note links" : "notes link"} here; ${backlinks.length === 1 ? "its link" : "their links"} will show as not written yet.`
                  : ""}
              </p>
              <div className="actions">
                <button type="button" onClick={() => (setConfirmDelete(false), setDeleteError(null))}>
                  Cancel
                </button>
                <button type="button" className="danger-fill" onClick={() => void remove()}>
                  Delete
                </button>
              </div>
              {deleteError && (
                <p role="alert" className="error small">
                  {deleteError}
                </p>
              )}
            </div>
          ) : (
            <button type="button" className="link danger" onClick={() => setConfirmDelete(true)}>
              {info.kind === "highlight" ? "Delete highlight" : "Delete note"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** The note and the notes 1 (or 2) links away. */
function LocalGraph({ graph, path, onOpen }: { graph: NoteGraph; path: string; onOpen: (p: string) => void }) {
  const [depth, setDepth] = useState(1);
  const only = useMemo(() => graph.neighbourhood(path, depth), [graph, path, depth]);
  if (only.size <= 1) return null;
  return (
    <section className="local-graph" aria-label="Local graph">
      <div className="local-graph-head">
        <h3>Local graph</h3>
        <div className="notes-filters" role="radiogroup" aria-label="Links away">
          {[1, 2].map((d) => (
            <button key={d} type="button" role="radio" aria-checked={depth === d} className={depth === d ? "active" : ""} onClick={() => setDepth(d)}>
              {d === 1 ? "Direct" : "2 steps"}
            </button>
          ))}
        </div>
      </div>
      <GraphView graph={graph} only={only} focus={path} label="Local graph" className="graph-local" onOpen={(p) => p !== path && onOpen(p)} />
    </section>
  );
}

/** A Markdown editor that suggests note names after typing [[. */
function LinkEditor({ value, onChange, notes }: { value: string; onChange: (v: string) => void; notes: NoteInfo[] }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [query, setQuery] = useState<{ text: string; start: number } | null>(null);
  const [active, setActive] = useState(0);

  // Matches the title or the file name; the link uses the file name (what links resolve by).
  const suggestions = useMemo(() => {
    if (!query) return [];
    const q = query.text.toLowerCase().normalize("NFC");
    const words = (n: NoteInfo) => [n.title.toLowerCase(), n.name.toLowerCase()];
    const starts = notes.filter((n) => words(n).some((w) => w.startsWith(q)));
    const has = notes.filter((n) => !starts.includes(n) && words(n).some((w) => w.includes(q)));
    return [...starts, ...has].slice(0, 8);
  }, [query, notes]);

  const look = (el: HTMLTextAreaElement) => {
    const before = el.value.slice(0, el.selectionStart);
    const m = /\[\[([^\]\n|]*)$/.exec(before);
    setQuery(m ? { text: m[1] ?? "", start: el.selectionStart - (m[1]?.length ?? 0) } : null);
    setActive(0);
  };

  const pick = (name: string) => {
    const el = ref.current;
    if (!el || !query) return;
    const after = el.value.slice(el.selectionStart);
    const close = after.startsWith("]]") ? "" : "]]";
    const next = el.value.slice(0, query.start) + name + close + after;
    onChange(next);
    setQuery(null);
    // Placed when React has written the new text, before anything else is typed.
    caretAfter.current = query.start + name.length + 2;
  };
  const caretAfter = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && caretAfter.current !== null) {
      el.focus();
      el.setSelectionRange(caretAfter.current, caretAfter.current);
      caretAfter.current = null;
    }
  }, [value]);
  // Editing starts at the end of the note.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  return (
    <div className="link-editor">
      <textarea
        ref={ref}
        className="note-editor"
        aria-label="Note text"
        value={value}
        autoFocus
        spellCheck
        onChange={(e) => {
          onChange(e.target.value);
          look(e.target);
        }}
        onKeyUp={(e) => ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && look(e.currentTarget)}
        onClick={(e) => look(e.currentTarget)}
        onKeyDown={(e) => {
          if (!suggestions.length) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((a) => (a + 1) % suggestions.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => (a - 1 + suggestions.length) % suggestions.length);
          } else if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            pick(suggestions[active]!.name);
          } else if (e.key === "Escape") {
            e.preventDefault();
            setQuery(null);
          }
        }}
      />
      {suggestions.length > 0 && (
        <ul className="link-suggestions" role="listbox" aria-label="Link to a note">
          {suggestions.map((n, i) => (
            <li key={n.path} role="option" aria-selected={i === active}>
              <button
                type="button"
                className={i === active ? "active" : ""}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(n.name);
                }}
              >
                <span>{n.title}</span>
                {n.name !== n.title && <span className="muted small"> · {n.name}</span>}
                <span className={`kind kind-${n.kind}`}>{KIND_LABEL[n.kind]}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
