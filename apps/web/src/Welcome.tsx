import type { Vault } from "@appreader/core";
import { useState } from "react";
import { canPickFolder, hasBrowserStorage, isDesktop, openBrowserStorageVault, pickVault } from "./platform/platform";

interface Props {
  onOpen: (vault: Vault) => void;
  /** Set when a previously used folder needs a click to re-grant access. */
  reopen?: { name: string; reopen: () => Promise<Vault | null> };
}

export function Welcome({ onOpen, reopen }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function attempt(fn: () => Promise<Vault | null>) {
    setError(null);
    setBusy(true);
    try {
      const vault = await fn();
      if (vault) onOpen(vault);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const canOpenFolder = isDesktop || canPickFolder;

  return (
    <main className="welcome">
      <img src="/icon.svg" alt="" className="welcome-logo" />
      <h1>AppReader</h1>
      <p className="tagline">Read, highlight, and let your knowledge connect itself.</p>

      <div className="welcome-actions">
        {reopen && (
          <button type="button" className="primary" disabled={busy} onClick={() => attempt(reopen.reopen)}>
            Reopen “{reopen.name}”
          </button>
        )}
        {canOpenFolder && (
          <button type="button" className={reopen ? "" : "primary"} disabled={busy} onClick={() => attempt(pickVault)}>
            Open vault folder…
          </button>
        )}
        {!isDesktop && hasBrowserStorage && (
          <button type="button" className="link" disabled={busy} onClick={() => attempt(openBrowserStorageVault)}>
            Try it in browser storage
          </button>
        )}
      </div>

      <p className="hint">
        {canOpenFolder
          ? "A vault is a normal folder: your books, and your notes as Markdown files. Pick an empty folder or an existing Obsidian vault."
          : "This browser can’t open folders on your disk. Use Chrome or Edge, or the desktop app, to keep your notes in a real folder."}
      </p>
      {!isDesktop && hasBrowserStorage && (
        <p className="hint small">Browser storage keeps the vault inside this browser only: handy for trying the app.</p>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </main>
  );
}
