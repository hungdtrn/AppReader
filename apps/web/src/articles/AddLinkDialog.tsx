import type { Vault } from "@appreader/core";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SyncService } from "../sync/sync-service";
import { type SavedLink, canSaveLinksHere, saveLink } from "./save-link";

/** Add link: paste a web address to save the page in Read later. */
export function AddLinkDialog({
  vault,
  sync,
  onClose,
  onSaved,
  initialUrl = "",
  initialError,
}: {
  vault: Vault;
  sync?: SyncService | null;
  onClose: () => void;
  onSaved: (s: SavedLink) => void;
  /** Filled in (a shared link that couldn't be saved), with why. */
  initialUrl?: string;
  initialError?: string;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const ref = useRef<HTMLDivElement>(null);
  const possible = canSaveLinksHere(sync);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("input")?.focus();
  }, []);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal sync-dialog add-link" role="dialog" aria-modal="true" aria-label="Add link" ref={ref}>
        <header>
          <h2>Add link</h2>
          <button type="button" className="link" onClick={onClose} aria-label="Close" disabled={busy}>
            ✕
          </button>
        </header>
        <form
          className="sync-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            try {
              const saved = await saveLink(
                vault,
                sync,
                url.trim(),
                tags.split(/[,\s]+/).filter(Boolean),
              );
              onSaved(saved);
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <p className="muted">Saves the page as a clean article to read later, with its pictures, so it reads offline. You can highlight it like a book.</p>
          <label>
            Web address
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" required autoComplete="url" spellCheck={false} />
          </label>
          <label>
            Tags <span className="muted small">(optional)</span>
            <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="maps, to-think-about" spellCheck={false} />
          </label>
          {!possible && (
            <p className="muted small">The browser version can't download other websites. Connect a sync server, or use the AppReader browser extension.</p>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <button type="button" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy || !url.trim()}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
