import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultDeviceName, SyncService, type ServerUser, type SignIn, type SyncStatus } from "./sync-service";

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
    // On a touch screen the keyboard would cover the form; wait for a tap.
    if (!matchMedia("(pointer: coarse)").matches) ref.current?.querySelector<HTMLElement>("input, button.primary")?.focus();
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

type Mode = SignIn["mode"];

function ConnectForm({ service }: { service: SyncService }) {
  const [mode, setMode] = useState<Mode>("login");
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState(defaultDeviceName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const switchTo = (m: Mode) => {
    setMode(m);
    setError(null);
  };
  // Ask the server whether it still needs its first account.
  const checkServer = async () => {
    if (!url.trim()) return;
    const info = await SyncService.serverInfo(url);
    if (!info) return setHint(null);
    if (!info.accounts) return setHint("This sync server is from before accounts: update it to the latest version.");
    if (info.needsSetup) {
      setMode("signup");
      setHint("This server has no account yet. Create the first one with the setup code the server printed when it started (or, if you used it before accounts, your old admin key).");
    } else setHint(null);
  };
  return (
    <form
      className="sync-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const how: SignIn = mode === "signup" ? { mode, username, password, invite: code } : mode === "reset" ? { mode, username, password, code } : { mode, username, password };
          await service.connect(url, how, name);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="muted">Sync this vault across your devices through an AppReader server.</p>
      {mode === "reset" ? (
        <div className="sync-reset-head">
          <strong>Reset password</strong>
          <button type="button" className="link" onClick={() => switchTo("login")}>
            ← Back to sign in
          </button>
        </div>
      ) : (
        <div className="segmented sync-modes" role="tablist" aria-label="Account">
          {(["login", "signup"] as Mode[]).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? "active" : ""} onClick={() => switchTo(m)}>
              {m === "login" ? "Sign in" : "Create account"}
            </button>
          ))}
        </div>
      )}
      <label>
        Server address
        <input value={url} onChange={(e) => setUrl(e.target.value)} onBlur={() => void checkServer()} placeholder="https://sync.example.com" autoComplete="url" inputMode="url" required />
        <span className="muted small">On your home network, an address like http://192.168.1.10:8080 works too.</span>
      </label>
      {hint && <p className="muted small sync-hint">{hint}</p>}
      {mode !== "login" && (
        <label>
          {mode === "signup" ? "Invite code" : "Reset code"}
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={mode === "signup" ? "From the person who runs the server" : "From the server's admin"}
            autoComplete="off"
            spellCheck={false}
            required
          />
        </label>
      )}
      <label>
        Username
        <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} required />
      </label>
      <label>
        {mode === "login" ? "Password" : "New password"}
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete={mode === "login" ? "current-password" : "new-password"}
          minLength={mode === "login" ? undefined : 8}
          required
        />
      </label>
      {mode === "login" && (
        <button type="button" className="link sync-forgot" onClick={() => switchTo("reset")}>
          Forgot password?
        </button>
      )}
      <label>
        This device's name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <p className="muted small">
        {mode === "signup"
          ? "Accounts are by invitation: ask the person who runs the server for a code. Your vault on the server is yours alone."
          : mode === "reset"
            ? "Ask the server's admin for a reset code. Setting a new password signs out your other devices."
            : "Only this device's own key is kept here, never your password. You can sign a lost device out from any other."}
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Connecting…" : mode === "signup" ? "Create account" : mode === "reset" ? "Set password and sign in" : "Sign in"}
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
        {status.user ? (
          <>
            Signed in as <strong className="sync-user">{status.user.username}</strong> on <strong className="sync-url">{status.url}</strong>
            {status.deviceName ? <> ({status.deviceName})</> : null}.
          </>
        ) : (
          <>
            Connected to <strong className="sync-url">{status.url}</strong> as <strong>{status.deviceName}</strong>.
          </>
        )}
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
          {status.user ? "Sign out" : "Disconnect"}
        </button>
      </div>

      {status.user && <AccountSection service={service} />}
      {status.user?.admin && <PeopleSection service={service} />}
    </div>
  );
}

/** A code shown once, with a Copy button. */
function OneTimeCode({ label, code, note }: { label: string; code: string; note: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="sync-code" role="status">
      <span className="muted small">{label}</span>
      <code>{code}</code>
      <button
        type="button"
        className="link"
        onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => setCopied(true), () => {});
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <span className="muted small">{note}</span>
    </div>
  );
}

function AccountSection({ service }: { service: SyncService }) {
  const [sessions, setSessions] = useState<{ id: string; name: string; lastSeen: number | null; current: boolean }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pw, setPw] = useState({ current: "", next: "" });
  const [pwDone, setPwDone] = useState(false);
  const load = () => service.listSessions().then(setSessions, (e) => setError(e instanceof Error ? e.message : String(e)));
  return (
    <details className="sync-section" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && sessions === null && void load()}>
      <summary>Your devices and password</summary>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {sessions && (
        <ul className="sync-people" aria-label="Your devices">
          {sessions.map((s) => (
            <li key={s.id}>
              <span>
                {s.name}
                {s.current ? " (this device)" : ""}
                <span className="muted small"> · {s.lastSeen ? `seen ${ago(s.lastSeen)}` : "not seen yet"}</span>
              </span>
              {!s.current && (
                <button type="button" className="link danger" onClick={() => service.signOutDevice(s.id).then(load, (e) => setError(String(e?.message ?? e)))}>
                  Sign out
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <form
        className="sync-form sync-password"
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            await service.changePassword(pw.current, pw.next);
            setPw({ current: "", next: "" });
            setPwDone(true);
            void load();
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }}
      >
        <label>
          Current password
          <input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required />
        </label>
        <label>
          New password
          <input type="password" autoComplete="new-password" minLength={8} value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required />
        </label>
        {pwDone && <p className="muted small">Password changed. Your other devices were signed out.</p>}
        <div className="actions">
          <button type="submit">Change password</button>
        </div>
      </form>
    </details>
  );
}

function PeopleSection({ service }: { service: SyncService }) {
  const [users, setUsers] = useState<ServerUser[] | null>(null);
  const [code, setCode] = useState<{ label: string; code: string; note: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const load = () => service.listUsers().then(setUsers, fail);
  const until = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return (
    <details className="sync-section" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && users === null && void load()}>
      <summary>People on this server</summary>
      <p className="muted small">Each person has their own vault. Invite someone with a code; it works once, for 7 days.</p>
      <div className="actions">
        <button
          type="button"
          className="primary"
          onClick={() => service.createInvite().then((i) => setCode({ label: "Invite code", code: i.code, note: `Works once, until ${until(i.expires)}. Shown only now.` }), fail)}
        >
          Invite someone
        </button>
      </div>
      {code && <OneTimeCode {...code} />}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {users && (
        <ul className="sync-people" aria-label="People">
          {users.map((u) => (
            <li key={u.id} className={u.disabled ? "off" : ""}>
              <span>
                {u.username}
                {u.admin ? " (admin)" : ""}
                {u.disabled ? " (off)" : ""}
                <span className="muted small">
                  {" "}
                  · {u.devices} device{u.devices === 1 ? "" : "s"}
                  {u.lastSeen ? ` · seen ${ago(u.lastSeen)}` : ""}
                </span>
              </span>
              <span className="sync-people-actions">
                <button
                  type="button"
                  className="link"
                  onClick={() =>
                    service
                      .createResetCode(u.id)
                      .then((r) => setCode({ label: `Reset code for ${u.username}`, code: r.code, note: `They enter it under Forgot password, until ${until(r.expires)}.` }), fail)
                  }
                >
                  Reset password
                </button>
                {u.id !== service.getStatus().user?.id && (
                  <button type="button" className={`link${u.disabled ? "" : " danger"}`} onClick={() => service.setDisabled(u.id, !u.disabled).then(load, fail)}>
                    {u.disabled ? "Turn on" : "Turn off"}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
