// Keeps the open vault in sync with your AppReader sync server (apps/server):
// syncs when the vault opens, soon after you change something, when another
// device changes something (the server's change stream), when the window
// gets focus, and every minute. See docs/SYNC.md.

import { ObservedFS, type Vault } from "@appreader/core";
import { SyncClient, SyncEngine, SyncTransportError, type AccountUser, type SyncResult } from "@appreader/core/sync";

/**
 * The last sync requests, newest last: `globalThis.appreaderSyncLog` in the
 * developer console (and printed by the phone tests when they fail).
 */
const SYNC_LOG: string[] = [];
(globalThis as { appreaderSyncLog?: string[] }).appreaderSyncLog = SYNC_LOG;
function syncLog(event: string) {
  const t = new Date();
  SYNC_LOG.push(`${t.toTimeString().slice(0, 8)}.${String(t.getMilliseconds()).padStart(3, "0")} ${event}`);
  if (SYNC_LOG.length > 200) SYNC_LOG.splice(0, SYNC_LOG.length - 200);
}
import { netFetch } from "../platform/net";

export interface SyncSettings {
  url: string;
  /** This device's own key from signing in (never the password). Kept on this device only. */
  token: string;
  deviceName: string;
  /** The account signed in (missing for devices added before accounts). */
  user?: AccountUser;
}

/** How to get this device's key: sign in, create an account with an invite, or reset a password. */
export type SignIn =
  | { mode: "login"; username: string; password: string }
  | { mode: "signup"; username: string; password: string; invite: string }
  | { mode: "reset"; username: string; password: string; code: string };

/** Someone on the server, as admins see them. */
export interface ServerUser extends AccountUser {
  disabled: boolean;
  claimed: boolean;
  devices: number;
  lastSeen: number | null;
}

export interface SyncStatus {
  connected: boolean;
  url?: string;
  deviceName?: string;
  user?: AccountUser;
  running: boolean;
  /** The last finished run. */
  last?: SyncResult & { at: number };
  /** Conflict copies made since you last cleared the list. */
  conflicts: string[];
}

const settingsKey = (vault: Vault) => `appreader.sync.${vault.id}`;
const lastKey = (vault: Vault) => `appreader.sync-last.${vault.id}`;

export function loadSyncSettings(vault: Vault): SyncSettings | null {
  try {
    const s = JSON.parse(localStorage.getItem(settingsKey(vault)) ?? "null") as Partial<SyncSettings> | null;
    if (s && typeof s.url === "string" && typeof s.token === "string") return { url: s.url, token: s.token, deviceName: s.deviceName ?? "", user: s.user };
  } catch {
    // Unreadable: not connected.
  }
  return null;
}

/** "http://nas:8080/" → "http://nas:8080"; adds http:// to a bare host. */
export function normalizeServerUrl(input: string): string {
  let url = input.trim().replace(/\/+$/, "");
  if (url && !/^https?:\/\//i.test(url)) url = `${/^(localhost|127\.|\[::1\])/.test(url) ? "http" : "https"}://${url}`;
  return url;
}

export function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Device";
  return "__TAURI_INTERNALS__" in window ? `${os} app` : `${os} browser`;
}

const AUTO_EVERY_MS = 60_000;
const AFTER_EDIT_MS = 2_000;

export class SyncService {
  private settings: SyncSettings | null;
  private engine: SyncEngine | null = null;
  private client: SyncClient | null = null;
  private listeners = new Set<(s: SyncStatus) => void>();
  private status: SyncStatus;
  private stops: (() => void)[] = [];
  private editTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private editedDuringRun = new Set<string>();
  private disposed = false;

  constructor(
    private readonly vault: Vault,
    /** Called with the files a sync changed here, so the app can show them. */
    private readonly onChanged: (paths: string[]) => void,
  ) {
    this.settings = loadSyncSettings(vault);
    let last: SyncStatus["last"];
    try {
      last = JSON.parse(localStorage.getItem(lastKey(vault)) ?? "null") ?? undefined;
    } catch {
      last = undefined;
    }
    this.status = { connected: !!this.settings, url: this.settings?.url, deviceName: this.settings?.deviceName, user: this.settings?.user, running: false, last, conflicts: [] };
    if (this.settings) this.start();
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  onStatus(fn: (s: SyncStatus) => void): () => void {
    this.listeners.add(fn);
    fn(this.status);
    return () => this.listeners.delete(fn);
  }

  private update(patch: Partial<SyncStatus>) {
    if ("running" in patch || "last" in patch)
      syncLog(`status: ${patch.running ? "running" : "idle"}${patch.last ? `, last ${patch.last.status}` : ""} (${this.listeners.size} watching${this.disposed ? ", closed" : ""})`);
    this.status = { ...this.status, ...patch };
    for (const fn of this.listeners) fn(this.status);
  }

  /**
   * Connects this vault to a server by signing in (or creating an account
   * with an invite code, or setting a new password with a reset code). Only
   * this device's own key is kept, never the password. Throws a readable error.
   */
  async connect(urlInput: string, how: SignIn, deviceName: string): Promise<void> {
    const url = normalizeServerUrl(urlInput);
    if (!url) throw new Error("Enter the server's address.");
    const username = how.username.trim();
    if (!username) throw new Error("Enter your username.");
    if (!how.password) throw new Error("Enter your password.");
    const name = deviceName.trim() || defaultDeviceName();
    const body =
      how.mode === "signup"
        ? { username, password: how.password, device: name, invite: how.invite.trim() }
        : how.mode === "reset"
          ? { username, password: how.password, device: name, code: how.code.trim() }
          : { username, password: how.password, device: name };
    const { token, user } = await SyncClient.account(url, how.mode, body, netFetch);
    const client = new SyncClient({ url, token, fetch: netFetch, onEvent: syncLog });
    await client.info();
    await client.changes(0, 1); // checks the key
    this.stop();
    // A different server or account than before: forget what we knew about the old one.
    if (this.settings?.url !== url || this.settings?.user?.id !== user.id) await this.makeEngine(client).reset();
    this.settings = { url, token, deviceName: name, user };
    localStorage.setItem(settingsKey(this.vault), JSON.stringify(this.settings));
    this.update({ connected: true, url, deviceName: name, user, conflicts: [] });
    this.start();
  }

  /** What the server says before signing in: whether it has accounts and needs its first one. */
  static async serverInfo(urlInput: string): Promise<{ accounts: boolean; needsSetup: boolean } | null> {
    const url = normalizeServerUrl(urlInput);
    if (!url) return null;
    try {
      const res = await netFetch(`${url}/api/info`, { signal: AbortSignal.timeout(8_000) });
      const body = (await res.json()) as { app?: string; accounts?: boolean; needsSetup?: boolean };
      return body.app === "appreader-sync" ? { accounts: !!body.accounts, needsSetup: !!body.needsSetup } : null;
    } catch {
      return null;
    }
  }

  /** A signed-in request to the server; throws the server's explanation. */
  private async account<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    if (!this.settings) throw new Error("Not connected to a sync server.");
    let res: Response;
    try {
      res = await netFetch(`${this.settings.url}${path}`, {
        method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
        headers: { Authorization: `Bearer ${this.settings.token}`, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    } catch {
      throw new Error(`Can't reach your sync server at ${new URL(this.settings.url).host}.`);
    }
    const out = (await res.json().catch(() => ({}))) as T & { message?: string };
    if (!res.ok) throw new Error(out.message ?? `The sync server answered ${res.status}.`);
    return out;
  }

  /** Admins: everyone on the server. */
  async listUsers(): Promise<ServerUser[]> {
    return (await this.account<{ users: ServerUser[] }>("/api/admin/users")).users;
  }

  /** Admins: a new invite code (shown once). */
  async createInvite(admin = false): Promise<{ code: string; expires: number }> {
    return this.account("/api/admin/invites", { body: { admin } });
  }

  /** Admins: a one-time code someone uses to set a new password. */
  async createResetCode(userId: string): Promise<{ code: string; expires: number }> {
    return this.account(`/api/admin/users/${encodeURIComponent(userId)}/reset`, { body: {} });
  }

  /** Admins: turn an account off (signing out its devices) or on again. */
  async setDisabled(userId: string, disabled: boolean): Promise<void> {
    await this.account(`/api/admin/users/${encodeURIComponent(userId)}/disable`, { body: { disabled } });
  }

  /** Your devices signed in to the server. */
  async listSessions(): Promise<{ id: string; name: string; lastSeen: number | null; current: boolean }[]> {
    return (await this.account<{ sessions: { id: string; name: string; lastSeen: number | null; current: boolean }[] }>("/api/me")).sessions;
  }

  async signOutDevice(id: string): Promise<void> {
    await this.account(`/api/me/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async changePassword(current: string, password: string): Promise<void> {
    await this.account("/api/me/password", { body: { current, password } });
  }

  /**
   * Has the server download and save a web page (read later), then syncs so
   * it arrives here. Throws the server's explanation if it can't.
   */
  async saveArticle(pageUrl: string, tags: string[] = []): Promise<{ title: string; notePath: string; duplicate: boolean }> {
    if (!this.settings) throw new Error("Not connected to a sync server.");
    let res: Response;
    try {
      res = await netFetch(`${this.settings.url}/api/articles`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.settings.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url: pageUrl, tags }),
      });
    } catch {
      throw new Error(`Can't reach your sync server at ${new URL(this.settings.url).host}.`);
    }
    const body = (await res.json().catch(() => ({}))) as { title?: string; notePath?: string; duplicate?: boolean; message?: string };
    if (!res.ok) throw new Error(body.message ?? `The sync server answered ${res.status}.`);
    await this.syncNow().catch(() => null);
    return { title: body.title ?? pageUrl, notePath: body.notePath ?? "", duplicate: !!body.duplicate };
  }

  /**
   * Signs out and stops syncing this vault. The files stay; the server keeps
   * its copy, and this device's key stops working there.
   */
  async disconnect(): Promise<void> {
    const client = this.client;
    this.stop();
    await client?.signOut();
    if (this.engine) await this.engine.reset();
    this.engine = null;
    this.client = null;
    this.settings = null;
    localStorage.removeItem(settingsKey(this.vault));
    localStorage.removeItem(lastKey(this.vault));
    this.update({ connected: false, url: undefined, deviceName: undefined, user: undefined, last: undefined, conflicts: [] });
  }

  /** Syncs now. `confirmDeletions` lets deletions that paused sync go ahead. */
  async syncNow(opts: { confirmDeletions?: boolean } = {}): Promise<SyncResult | null> {
    if (!this.engine || this.disposed) return null;
    this.running = true;
    this.update({ running: true });
    let result: SyncResult;
    syncLog("sync requested");
    try {
      result = await this.engine.sync(opts);
    } catch (e) {
      // Never leave the status on "Syncing…" if a run breaks unexpectedly.
      syncLog(`sync broke: ${e instanceof Error ? e.message : String(e)}`);
      result = { status: "failed", pulled: 0, pushed: 0, changed: [], conflicts: [], skipped: [], error: { kind: "protocol", message: e instanceof Error ? e.message : String(e) } };
    } finally {
      this.running = false;
    }
    syncLog(`sync ${result.status}${result.error ? `: ${result.error.message}` : ""}`);
    if (this.disposed) return result;
    const last = { ...result, at: Date.now() };
    try {
      localStorage.setItem(lastKey(this.vault), JSON.stringify({ ...last, changed: [] }));
    } catch {
      // Storage full: only the "last synced" line is lost.
    }
    this.update({ running: false, last, conflicts: [...this.status.conflicts, ...result.conflicts.filter((c) => !this.status.conflicts.includes(c))] });
    if (result.changed.length) this.onChanged(result.changed);
    // Edits made while it ran (not its own writes) need one more run.
    const ours = new Set(result.changed);
    const missed = [...this.editedDuringRun].some((p) => !ours.has(p));
    this.editedDuringRun.clear();
    if (missed && result.status === "done") this.soon(0);
    if (result.status === "failed" && result.error?.kind === "auth") this.stopWatching();
    return result;
  }

  /**
   * Gets back in step after a pause: forgets what this device last agreed
   * with the server and compares by content, so nothing is deleted on
   * either side (missing files come back, files only here are uploaded).
   */
  async keepEverything(): Promise<SyncResult | null> {
    if (!this.engine) return null;
    await this.engine.reset();
    return this.syncNow();
  }

  clearConflicts(): void {
    this.update({ conflicts: [] });
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.listeners.clear();
  }

  // ── Running ───────────────────────────────────────────────────────────

  private makeEngine(client: SyncClient): SyncEngine {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    const name = `appreader-sync-${this.vault.id}`;
    return new SyncEngine(this.vault.fs, client, {
      // One sync at a time, across browser tabs too (E7).
      lock: locks ? (fn) => locks.request(name, fn) as Promise<Awaited<ReturnType<typeof fn>>> : undefined,
      fileLock: (path, fn) => this.vault.withFile(path, fn),
      log: syncLog,
    });
  }

  private start() {
    if (!this.settings || this.disposed) return;
    this.client = new SyncClient({ url: this.settings.url, token: this.settings.token, fetch: netFetch, onEvent: syncLog });
    this.engine = this.makeEngine(this.client);
    void this.syncNow();

    const timer = setInterval(() => void this.syncNow(), AUTO_EVERY_MS);
    const onFocus = () => void this.syncNow();
    const onOnline = () => void this.syncNow();
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    this.stops.push(() => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    });
    if (this.vault.fs instanceof ObservedFS) {
      const off = this.vault.fs.onChange((path) => {
        if (this.running) this.editedDuringRun.add(path);
        else this.soon(AFTER_EDIT_MS);
      });
      this.stops.push(off);
    }
    this.watch();
  }

  private soon(ms: number) {
    clearTimeout(this.editTimer);
    this.editTimer = setTimeout(() => void this.syncNow(), ms);
  }

  private watchAbort: AbortController | null = null;

  /** Listens to the server's change stream; reconnects with growing pauses. */
  private watch() {
    const client = this.client;
    if (!client) return;
    const abort = new AbortController();
    this.watchAbort = abort;
    let seen = -1;
    let delay = 2_000;
    const loop = async () => {
      while (!abort.signal.aborted) {
        try {
          await client.watch((latest) => {
            delay = 2_000;
            // The first message just says where the server is.
            if (seen >= 0 && latest > seen) this.soon(300);
            seen = latest;
          }, abort.signal);
        } catch (e) {
          if (e instanceof SyncTransportError && e.kind === "auth") return;
        }
        if (abort.signal.aborted) return;
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 60_000);
        seen = -1;
        void this.syncNow(); // catch up on anything missed while disconnected
      }
    };
    void loop();
    this.stops.push(() => abort.abort());
  }

  private stopWatching() {
    this.watchAbort?.abort();
  }

  private stop() {
    clearTimeout(this.editTimer);
    for (const s of this.stops.splice(0)) s();
  }
}
