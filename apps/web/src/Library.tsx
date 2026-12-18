import { DOCUMENT_FORMATS, type Document, type Vault } from "@appreader/core";
import { type DragEvent, useCallback, useEffect, useRef, useState } from "react";
import { isMobileApp } from "./platform/platform";
import { enrichDocument } from "./reader/metadata";
import { SyncControl } from "./sync/SyncControl";
import type { SyncService } from "./sync/sync-service";

interface Props {
  vault: Vault;
  onSwitchVault: () => void;
  onOpenDocument: (doc: Document) => void;
  /** Called after the library changed (books added or found), so search can index them. */
  onChanged?: () => void;
  sync?: SyncService | null;
  /** Changes when sync brought changes from another device. */
  synced?: number;
}

const ACCEPT = DOCUMENT_FORMATS.map((f) => `.${f}`).join(",");

export function Library({ vault, onSwitchVault, onOpenDocument, onChanged, sync, synced }: Props) {
  const [docs, setDocs] = useState<Document[] | null>(null);
  const [message, setMessage] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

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
          <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
            Add books
          </button>
          {!isMobileApp && (
            <button type="button" onClick={onSwitchVault}>
              Switch vault
            </button>
          )}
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
            <p>Add EPUB or PDF books, or drop them anywhere on this window.</p>
            <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
              Add books
            </button>
          </div>
        ) : (
          <ul className="grid">
            {docs.map((doc) => (
              <li key={doc.id}>
                <button
                  type="button"
                  className="book"
                  onClick={() => onOpenDocument(doc)}
                >
                  <Cover vault={vault} doc={doc} />
                  <div className="meta">
                    <span className="title">{doc.title}</span>
                    {doc.author && <span className="author">{doc.author}</span>}
                    <div className="progress" aria-label={`${Math.round(doc.progress * 100)}% read`}>
                      <div style={{ width: `${Math.round(doc.progress * 100)}%` }} />
                    </div>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>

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
      <span className="format">{doc.format.toUpperCase()}</span>
    </div>
  );
}
