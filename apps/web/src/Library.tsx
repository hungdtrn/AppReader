import { DOCUMENT_FORMATS, type Document, type Vault } from "@appreader/core";
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AddLinkDialog } from "./articles/AddLinkDialog";
import { saveLink } from "./articles/save-link";
import { firstUrl } from "./platform/share";
import { isMobileApp } from "./platform/platform";
import { enrichDocument } from "./reader/metadata";
import { SyncControl } from "./sync/SyncControl";
import type { SyncService } from "./sync/sync-service";

interface Props {
  vault: Vault;
  onSwitchVault: () => void;
  onOpenNotes: () => void;
  onOpenDocument: (doc: Document) => void;
  /** Called after the library changed (books added or found), so search can index them. */
  onChanged?: () => void;
  sync?: SyncService | null;
  /** Changes when sync brought changes from another device. */
  synced?: number;
  /** Text shared from another app (a link to save in Read later). */
  shared?: string[];
  /** The first `n` shared texts were taken. */
  onSharedTaken?: (n: number) => void;
}

const ACCEPT = DOCUMENT_FORMATS.map((f) => `.${f}`).join(",");

type View = "all" | "books" | "later" | "archive";
const VIEWS: { id: View; label: string }[] = [
  { id: "all", label: "All" },
  { id: "books", label: "Books" },
  { id: "later", label: "Read later" },
  { id: "archive", label: "Archive" },
];
const VIEW_KEY = "appreader.library.view";
const isArticle = (d: Document) => d.format === "html";

function inView(d: Document, view: View): boolean {
  if (view === "books") return !isArticle(d);
  if (view === "later") return isArticle(d) && d.status !== "archived";
  if (view === "archive") return isArticle(d) && d.status === "archived";
  return true;
}

export function Library({ vault, onSwitchVault, onOpenNotes, onOpenDocument, onChanged, sync, synced, shared = [], onSharedTaken }: Props) {
  const [docs, setDocs] = useState<Document[] | null>(null);
  const [message, setMessage] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  // Links shared from other apps: saved to Read later straight away, one at a time.
  const savingShared = useRef(false);
  const [sharedDone, setSharedDone] = useState(0);
  useEffect(() => {
    // Wait for the sync service (made just after the library first shows):
    // with a server, the server downloads the page.
    if (!shared.length || savingShared.current || !sync) return;
    const text = shared[0] ?? "";
    savingShared.current = true;
    onSharedTaken?.(1);
    void (async () => {
      const url = firstUrl(text);
      try {
        if (!url) {
          setMessage({ kind: "error", text: "Nothing to save: share a web page's link to AppReader to read it later." });
          return;
        }
        setView("later");
        setMessage({ kind: "info", text: `Saving ${url} to Read later…` });
        const saved = await saveLink(vault, sync, url);
        await refresh();
        setMessage({ kind: "info", text: saved.duplicate ? `Already saved: “${saved.title}”.` : `Saved “${saved.title}” to Read later.` });
      } catch (e) {
        setMessage(null);
        setAddingLink({ url: url ?? "", error: e instanceof Error ? e.message : String(e) });
      } finally {
        savingShared.current = false;
        setSharedDone((n) => n + 1); // look again: more may have come meanwhile
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared, sharedDone, sync]);
  const [dragging, setDragging] = useState(false);
  const [addingLink, setAddingLink] = useState<false | { url?: string; error?: string }>(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [view, setViewState] = useState<View>(() => (VIEWS.some((v) => v.id === localStorage.getItem(VIEW_KEY)) ? (localStorage.getItem(VIEW_KEY) as View) : "all"));
  const setView = (v: View) => {
    setViewState(v);
    localStorage.setItem(VIEW_KEY, v);
  };
  const fileInput = useRef<HTMLInputElement>(null);

  const shown = useMemo(() => {
    const list = (docs ?? []).filter((d) => inView(d, view));
    // Saved pages: newest first.
    if (view === "later" || view === "archive") list.sort((a, b) => (b.saved ?? b.added).localeCompare(a.saved ?? a.added));
    return list;
  }, [docs, view]);
  const counts = useMemo(() => Object.fromEntries(VIEWS.map((v) => [v.id, (docs ?? []).filter((d) => inView(d, v.id)).length])) as Record<View, number>, [docs]);

  async function setArchived(doc: Document, archived: boolean) {
    try {
      await vault.updateDocument(doc, { status: archived ? "archived" : "unread" });
      setDocs(await vault.listDocuments());
      setMessage({ kind: "info", text: archived ? `Archived “${doc.title}”.` : `Moved “${doc.title}” back to Read later.` });
    } catch (e) {
      setMessage({ kind: "error", text: `Couldn’t change “${doc.title}”: ${e instanceof Error ? e.message : e}` });
    }
  }

  // One scan at a time: two at once could both adopt the same hand-copied book.
  const scanning = useRef<Promise<void>>(Promise.resolve());
  const refresh = useCallback(() => {
    scanning.current = scanning.current.then(scan, scan);
    return scanning.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault, onChanged]);

  const scanFailed = useRef(false);
  const scan = async () => {
    scanFailed.current = false;
    try {
      const { documents, adopted } = await vault.scanLibrary();
      setDocs(documents);
      // Books copied into documents/ by hand: read their title, author and cover.
      if (adopted.length) {
        for (const doc of adopted) await enrichDocument(vault, doc);
        setDocs(await vault.listDocuments());
      }
      onChanged?.();
    } catch (e) {
      setDocs([]);
      scanFailed.current = true;
      setMessage({ kind: "error", text: `Couldn’t read the vault: ${e instanceof Error ? e.message : e}` });
    }
  };

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Books and notes that arrived from another device.
  useEffect(() => {
    if (synced) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [synced]);

  async function importFiles(files: Iterable<File>) {
    const errors: string[] = [];
    let added = 0;
    const list = [...files];
    // In the same queue as scans: a scan in the middle of an import could adopt the new file.
    const work = async () => {
      for (const file of list) {
        try {
          const doc = await vault.importDocument(file.name, new Uint8Array(await file.arrayBuffer()));
          await enrichDocument(vault, doc);
          added++;
        } catch (e) {
          errors.push(`${file.name}: ${e instanceof Error ? e.message : e}`);
        }
      }
    };
    scanning.current = scanning.current.then(work, work);
    await scanning.current;
    await refresh();
    if (errors.length) setMessage({ kind: "error", text: errors.join("\n") });
    // Don't hide a failure to read the vault behind "Added".
    else if (added && !scanFailed.current) setMessage({ kind: "info", text: `Added ${added} book${added === 1 ? "" : "s"}.` });
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    void importFiles(e.dataTransfer.files);
  }

  return (
    <div
      className={`library${dragging ? " dragging" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <header className="topbar">
        <div className="brand">
          <img src="/icon.svg" alt="" />
          <span>AppReader</span>
        </div>
        <div className="vault-name" title="Current vault">
          {vault.name}
        </div>
        <div className="topbar-actions">
          {sync && <SyncControl service={sync} />}
          <button type="button" onClick={onOpenNotes}>
            Notes
          </button>
          {/* On a phone these go under ⋯ so the header fits. */}
          <button type="button" className="more-toggle" aria-label="More" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)}>
            ⋯
          </button>
          <div className={`topbar-more${moreOpen ? " open" : ""}`} onClick={() => setMoreOpen(false)}>
            <button type="button" onClick={() => setAddingLink({})}>
              Add link
            </button>
            <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
              Add books
            </button>
            {!isMobileApp && (
              <button type="button" onClick={onSwitchVault}>
                Switch vault
              </button>
            )}
          </div>
        </div>
        <input
          ref={fileInput}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) void importFiles(Array.from(e.target.files));
            e.target.value = "";
          }}
        />
      </header>

      {message && (
        <div className={`banner ${message.kind}`} role={message.kind === "error" ? "alert" : "status"}>
          <span>{message.text}</span>
          <button type="button" className="link" onClick={() => setMessage(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      <main className="shelf">
        {docs === null ? null : docs.length === 0 ? (
          <div className="empty">
            <h2>Your library is empty</h2>
            <p>Add EPUB or PDF books, or drop them anywhere on this window. Save web pages to read later with Add link.</p>
            <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
              Add books
            </button>
          </div>
        ) : (
          <>
            <nav className="shelf-views" aria-label="Show">
              {VIEWS.map((v) => (
                <button key={v.id} type="button" className={view === v.id ? "on" : ""} aria-pressed={view === v.id} onClick={() => setView(v.id)}>
                  {v.label} <span className="count">{counts[v.id]}</span>
                </button>
              ))}
            </nav>
            {shown.length === 0 ? (
              <p className="empty-view">
                {view === "later"
                  ? "Nothing to read later. Save pages with Add link or the AppReader browser extension."
                  : view === "archive"
                    ? "Pages you archive after reading are kept here."
                    : "No books yet."}
              </p>
            ) : (
              <ul className="grid">
                {shown.map((doc) => (
                  <li key={doc.id} className={isArticle(doc) ? "article-item" : undefined}>
                    <button type="button" className="book" onClick={() => onOpenDocument(doc)}>
                      <Cover vault={vault} doc={doc} />
                      <div className="meta">
                        <span className="title" title={doc.title}>
                          {doc.title}
                        </span>
                        {isArticle(doc) ? (
                          <span className="author">{[doc.site, doc.minutes ? `${doc.minutes} min` : ""].filter(Boolean).join(" · ")}</span>
                        ) : (
                          doc.author && <span className="author">{doc.author}</span>
                        )}
                        <div className={`progress${doc.progress > 0 ? "" : " unread"}`} aria-label={`${Math.round(doc.progress * 100)}% read`}>
                          <div style={{ width: `${Math.round(doc.progress * 100)}%` }} />
                        </div>
                      </div>
                    </button>
                    {isArticle(doc) && (
                      <button type="button" className="link archive-toggle" onClick={() => void setArchived(doc, doc.status !== "archived")}>
                        {doc.status === "archived" ? "Read later" : "Archive"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </main>

      {addingLink && (
        <AddLinkDialog
          vault={vault}
          sync={sync}
          initialUrl={addingLink.url}
          initialError={addingLink.error}
          onClose={() => setAddingLink(false)}
          onSaved={async (saved) => {
            setAddingLink(false);
            await refresh();
            setView("later");
            setMessage({ kind: "info", text: saved.duplicate ? `Already saved: “${saved.title}”.` : `Saved “${saved.title}”.` });
          }}
        />
      )}

      {dragging && <div className="drop-overlay">Drop books to add them</div>}
    </div>
  );
}

/** The book's own cover image if it has one, otherwise a generated cover. */
function Cover({ vault, doc }: { vault: Vault; doc: Document }) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    vault
      .readCover(doc)
      .then((bytes) => {
        if (!bytes || cancelled) return;
        objectUrl = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
        setUrl(objectUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [vault, doc]);

  if (url) {
    return (
      <div className="cover image">
        <img src={url} alt="" />
      </div>
    );
  }
  return (
    <div className={`cover ${doc.format}`}>
      <span className="cover-title">{doc.title}</span>
      <span className="format">{doc.format === "html" ? (doc.site ?? "Web") : doc.format.toUpperCase()}</span>
    </div>
  );
}
