import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultDeviceName, type SyncService, type SyncStatus } from "./sync-service";

/** "just now", "5 min ago", "3 h ago", or a date. */
function ago(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(at).toLocaleDateString();
}

function useSyncStatus(service: SyncService): SyncStatus {
  const [status, setStatus] = useState(service.getStatus());
  useEffect(() => service.onStatus(setStatus), [service]);
  // Re-render now and then so "5 min ago" stays true.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  return status;
}

type Chip = { kind: "off" | "ok" | "busy" | "warn" | "error"; label: string };

function chipFor(s: SyncStatus): Chip {
  if (!s.connected) return { kind: "off", label: "Sync" };
  if (s.running) return { kind: "busy", label: "Syncing…" };
  const last = s.last;
  if (!last) return { kind: "busy", label: "Syncing…" };
  if (last.status === "paused") return { kind: "warn", label: "Sync paused" };
  if (last.status === "failed") return last.error?.kind === "offline" ? { kind: "warn", label: "Offline" } : { kind: "error", label: "Sync error" };
  if (s.conflicts.length) return { kind: "warn", label: `Synced · ${s.conflicts.length} conflict${s.conflicts.length === 1 ? "" : "s"}` };
  return { kind: "ok", label: "Synced" };
}

/** The sync status button (library and reader bars) and its dialog. */
export function SyncControl({ service }: { service: SyncService }) {
  const status = useSyncStatus(service);
  const [open, setOpen] = useState(false);
  const chip = chipFor(status);
  return (
    <>
      <button
        type="button"
        className={`sync-chip ${chip.kind}`}
        onClick={() => setOpen(true)}
        title={status.last ? `Last sync ${ago(status.last.at)}` : "Sync this vault with your other devices"}
        data-sync-state={chip.kind}
      >
        <span className="dot" aria-hidden="true" />
        {chip.label}
      </button>
      {open && <SyncDialog service={service} status={status} onClose={() => setOpen(false)} />}
    </>
  );
}

function SyncDialog({ service, status, onClose }: { service: SyncService; status: SyncStatus; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector<HTMLElement>("input, button.primary")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Rendered at page level: the top bar's blur would otherwise trap the
  // fixed-position dialog inside the bar.
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal sync-dialog" role="dialog" aria-modal="true" aria-label="Sync" ref={ref}>
        <header>
          <h2>Sync</h2>
          <button type="button" className="link" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        {status.connected ? <Connected service={service} status={status} /> : <ConnectForm service={service} />}
      </div>
    </div>,
    document.body,
  );
}

function ConnectForm({ service }: { service: SyncService }) {
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [name, setName] = useState(defaultDeviceName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="sync-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await service.connect(url, key, name);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="muted">
        Keep this vault the same on all your devices through your own AppReader sync server. Your books and notes stay a normal folder on every device and on
        the server.
      </p>
      <label>
        Server address
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://sync.example.com or http://192.168.1.10:8080" autoComplete="url" required />
      </label>
      <label>
        Admin key or device key
        <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="ar_admin_… (printed when the server first starts)" autoComplete="off" spellCheck={false} required />
      </label>
      <label>
        This device's name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <p className="muted small">With the admin key, this device gets its own key and the admin key isn't kept. A lost device's key can be revoked alone.</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Connecting…" : "Connect"}
        </button>
      </div>
    </form>
  );
}

function Connected({ service, status }: { service: SyncService; status: SyncStatus }) {
  const last = status.last;
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sync-connected">
      <p>
        Connected to <strong className="sync-url">{status.url}</strong> as <strong>{status.deviceName}</strong>.
      </p>
      <p className="sync-line" aria-live="polite">
        {status.running
          ? "Syncing…"
          : !last
            ? "Not synced yet."
            : last.status === "done"
              ? `Last synced ${ago(last.at)}.${last.pulled || last.pushed ? ` Received ${last.pulled}, sent ${last.pushed}.` : ""}`
              : last.status === "failed"
                ? `Last try ${ago(last.at)} failed: ${last.error?.message ?? "unknown error"}`
                : `Paused ${ago(last.at)}.`}
      </p>

      {last?.status === "paused" && last.pause && (
        <div className="sync-paused" role="alert">
          <p>
            {last.pause.reason === "local_deletions"
              ? `${last.pause.count} files are missing from this device's vault since the last sync. If you deleted them, delete them everywhere. If not (an unplugged drive, cleared browser storage), get them back.`
              : `Another device deleted ${last.pause.count} files. Delete them here too, or keep them (they're sent back to the server).`}
          </p>
          <ul className="sync-paths">
            {last.pause.paths.slice(0, 8).map((p) => (
              <li key={p}>{p}</li>
            ))}
            {last.pause.count > 8 && <li>… and {last.pause.count - 8} more</li>}
          </ul>
          <div className="actions">
            <button type="button" className="danger" disabled={busy} onClick={() => run(() => service.syncNow({ confirmDeletions: true }))}>
              Delete them everywhere
            </button>
            <button type="button" className="primary" disabled={busy} onClick={() => run(() => service.keepEverything())}>
              {last.pause.reason === "local_deletions" ? "Get them back" : "Keep them"}
            </button>
          </div>
        </div>
      )}

      {status.conflicts.length > 0 && (
        <div className="sync-conflicts">
          <p>
            These notes were changed on two devices in the same place, so both versions were kept. The other version is in the file named “(conflict …)”: copy
            what you need, then delete it.
          </p>
          <ul className="sync-paths">
            {status.conflicts.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          <button type="button" className="link" onClick={() => service.clearConflicts()}>
            Clear this list
          </button>
        </div>
      )}

      {last && last.skipped.length > 0 && (
        <details className="sync-skipped">
          <summary>{last.skipped.length} file(s) not synced</summary>
          <ul className="sync-paths">
            {last.skipped.map((s) => (
              <li key={s.path}>
                {s.path}: {s.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="actions">
        <button type="button" className="primary" disabled={busy || status.running} onClick={() => run(() => service.syncNow())}>
          Sync now
        </button>
        <button type="button" disabled={busy} onClick={() => run(() => service.disconnect())}>
          Disconnect
        </button>
      </div>
    </div>
  );
}
