import { DOCUMENT_FORMATS, type Document, type Vault } from "@appreader/core";
import { type DragEvent, useCallback, useEffect, useRef, useState } from "react";

interface Props {
  vault: Vault;
  onSwitchVault: () => void;
}

const ACCEPT = DOCUMENT_FORMATS.map((f) => `.${f}`).join(",");

export function Library({ vault, onSwitchVault }: Props) {
  const [docs, setDocs] = useState<Document[] | null>(null);
  const [message, setMessage] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      setDocs(await vault.listDocuments());
    } catch (e) {
      setDocs([]);
      setMessage({ kind: "error", text: `Couldn’t read the vault: ${e instanceof Error ? e.message : e}` });
    }
  }, [vault]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function importFiles(files: Iterable<File>) {
    const errors: string[] = [];
    let added = 0;
    for (const file of files) {
      try {
        await vault.importDocument(file.name, new Uint8Array(await file.arrayBuffer()));
        added++;
      } catch (e) {
        errors.push(`${file.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
    await refresh();
    if (errors.length) setMessage({ kind: "error", text: errors.join("\n") });
    else if (added) setMessage({ kind: "info", text: `Added ${added} book${added === 1 ? "" : "s"}.` });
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
          <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
            Add books
          </button>
          <button type="button" onClick={onSwitchVault}>
            Switch vault
          </button>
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
                  onClick={() => setMessage({ kind: "info", text: `The reader arrives in the next milestone. “${doc.title}” is ready for it.` })}
                >
                  <div className={`cover ${doc.format}`}>
                    <span className="cover-title">{doc.title}</span>
                    <span className="format">{doc.format.toUpperCase()}</span>
                  </div>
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
