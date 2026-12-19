// The device side of sync: compares the vault with the server and with what
// both last agreed on, then pulls, merges and pushes. See docs/SYNC.md; the
// E-numbers below are the edge cases listed there.

import type { VaultFS } from "../fs";
import { basename, dirname, joinPath } from "../paths";
import { SyncClient, SyncTransportError, type RemoteRecord, type SyncFailure } from "./client";
import { isMergeable, mergeMarkdown } from "./merge";
import { normalizeSyncPath, sha256Hex, syncPathProblem } from "./paths";

/** What both sides last agreed on for one file. `hash` null: deleted on the server at `rev`. */
interface Base {
  rev: number;
  hash: string | null;
  /** The server went back in time (restored from a backup, E14): this revision no longer means anything there. */
  restored?: boolean;
}

interface LocalFile {
  size: number;
  mtime: number;
  hash: string;
}

interface SyncState {
  version: 1;
  serverId?: string;
  /** The last server revision fully applied here. */
  cursor: number;
  bases: Record<string, Base>;
  /** Hash cache: a file is re-hashed only when its size or modified time changes. */
  local: Record<string, LocalFile>;
}

export interface SyncResult {
  status: "done" | "paused" | "failed";
  /** Files changed here from the server (downloaded, merged or deleted). */
  pulled: number;
  /** Files sent to the server (uploads and deletions). */
  pushed: number;
  /** Files written or deleted here by this run (to refresh what the app shows). */
  changed: string[];
  /** Conflict copies made: the other version of each is next to it. */
  conflicts: string[];
  /** Files that didn't sync, and why (names the server refuses, files too large). */
  skipped: { path: string; message: string }[];
  /** Set when status is "paused": many deletions wait for confirmation (E13, E15). */
  pause?: { reason: "local_deletions" | "remote_deletions"; count: number; paths: string[] };
  /** Set when status is "failed". */
  error?: { kind: SyncFailure; message: string };
}

export interface SyncEngineOptions {
  /**
   * Runs one sync at a time across everything sharing the vault (E7).
   * In browsers: `(fn) => navigator.locks.request("appreader-sync", fn)`,
   * which also covers other tabs. Default: this engine only.
   */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Clock, for conflict copy names. */
  now?: () => Date;
  /** Deletions above this count (or half the files) pause for confirmation. Default 200. */
  massDeleteLimit?: number;
  /**
   * Runs a change to one file after the app's own pending changes to it
   * (e.g. `(path, fn) => vault.withFile(path, fn)`), so sync never writes in
   * the middle of the app saving the same note (E6).
   */
  fileLock?: <T>(path: string, fn: () => Promise<T>) => Promise<T>;
  /** Steps of each run, for diagnosing a sync that stops part way. */
  log?: (event: string) => void;
}

const STATE_DIR = ".appreader/sync";
const STATE_FILE = `${STATE_DIR}/state.json`;
const BASE_DIR = `${STATE_DIR}/base`;
/** Fewer deletions than this never pause, whatever the share. */
const MIN_PAUSE = 3;
/** Save the state after this many changes, so an interrupted run resumes close to where it stopped. */
const SAVE_EVERY = 25;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Names skipped without a word: hidden files and editors' temporary files. */
function quietlyIgnored(problem: string): boolean {
  return problem.includes("not synced");
}

function freshState(): SyncState {
  return { version: 1, cursor: 0, bases: {}, local: {} };
}

/** "notes/Idea.md" → "notes/Idea (conflict 2026-12-18 1530).md" (plus " 2" etc. if taken). */
export function conflictCopyName(path: string, when: Date, n = 1): string {
  const dir = dirname(path);
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const p = (v: number) => String(v).padStart(2, "0");
  const stamp = `${when.getFullYear()}-${p(when.getMonth() + 1)}-${p(when.getDate())} ${p(when.getHours())}${p(when.getMinutes())}`;
  return joinPath(dir, `${stem} (conflict ${stamp}${n > 1 ? ` ${n}` : ""})${ext}`);
}

class Paused extends Error {
  constructor(readonly pause: NonNullable<SyncResult["pause"]>) {
    super("paused");
  }
}

export class SyncEngine {
  private running: Promise<SyncResult> | null = null;
  private again = false;
  private confirmNext = false;
  private readonly lock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly now: () => Date;
  private readonly massLimit: number;
  private readonly fileLock: <T>(path: string, fn: () => Promise<T>) => Promise<T>;
  private readonly log: (event: string) => void;

  constructor(
    private readonly fs: VaultFS,
    private readonly client: SyncClient,
    opts: SyncEngineOptions = {},
  ) {
    const fileLock = opts.fileLock ?? ((_p, fn) => fn());
    const log = opts.log;
    this.fileLock = log
      ? (path, fn) => {
          log(`waiting for ${path}`);
          return fileLock(path, () => {
            log(`writing ${path}`);
            return fn();
          });
        }
      : fileLock;
    this.lock = opts.lock ?? ((fn) => fn());
    this.now = opts.now ?? (() => new Date());
    this.massLimit = opts.massDeleteLimit ?? 200;
    this.log = opts.log ?? (() => {});
  }

  /**
   * Syncs now. If a sync is already running, it runs once more right after
   * (so nothing changed during the current run is missed) and this returns
   * that result (E7). `confirmDeletions` lets paused deletions go ahead.
   */
  sync(opts: { confirmDeletions?: boolean } = {}): Promise<SyncResult> {
    if (opts.confirmDeletions) this.confirmNext = true;
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let result: SyncResult;
      let rounds = 0;
      do {
        this.again = false;
        const confirm = this.confirmNext;
        this.confirmNext = false;
        this.log("waiting for the sync lock");
        result = await this.lock(() => new Run(this.fs, this.client, this.now, this.massLimit, confirm, () => (this.again = true), this.fileLock, this.log).execute());
        rounds++;
      } while (this.again && result.status === "done" && rounds < 5);
      return result;
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Forgets everything this device knew about the server (keeps the vault). The next sync compares by content. */
  async reset(): Promise<void> {
    await this.lock(async () => {
      await this.fs.remove(STATE_DIR).catch(() => {});
    });
  }
}

/** One sync run. */
class Run {
  private state: SyncState = freshState();
  private local = new Map<string, LocalFile>();
  private unsaved = 0;
  private result: SyncResult = { status: "done", pulled: 0, pushed: 0, changed: [], conflicts: [], skipped: [] };

  constructor(
    private readonly fs: VaultFS,
    private readonly client: SyncClient,
    private readonly now: () => Date,
    private readonly massLimit: number,
    private readonly confirmDeletions: boolean,
    private readonly runAgain: () => void,
    private readonly fileLock: <T>(path: string, fn: () => Promise<T>) => Promise<T>,
    private readonly log: (event: string) => void = () => {},
  ) {}

  async execute(): Promise<SyncResult> {
    let loaded = false;
    try {
      this.log("loading sync state");
      this.state = await this.loadState();
      loaded = true;
      await this.run();
    } catch (e) {
      if (e instanceof Paused) {
        this.result.status = "paused";
        this.result.pause = e.pause;
      } else if (e instanceof SyncTransportError) {
        // E11, E12: stop; what's done is saved, nothing is treated as deleted.
        this.result.status = "failed";
        this.result.error = { kind: e.kind, message: e.message };
      } else {
        this.result.status = "failed";
        this.result.error = { kind: "protocol", message: e instanceof Error ? e.message : String(e) };
      }
    } finally {
      if (loaded) await this.saveState().catch(() => {});
    }
    return this.result;
  }

  private async run(): Promise<void> {
    const info = await this.client.info();
    // E14: a reset or restored server (new id, or behind what we've seen).
    // E22 lands here too (no saved state). Start over and compare by content.
    if (this.state.serverId !== info.serverId) {
      if (this.state.serverId !== undefined) await this.fs.remove(BASE_DIR).catch(() => {});
      this.state = { ...freshState(), serverId: info.serverId, local: this.state.local };
    } else {
      // The same server, but behind what this device has seen: restored from
      // a backup. What we agreed on since is still known here, so keep it and
      // send it back rather than taking the older copies.
      const seen = Math.max(this.state.cursor, ...Object.values(this.state.bases).map((b) => b.rev));
      if (seen > info.latest) {
        this.state.cursor = 0;
        for (const b of Object.values(this.state.bases)) b.restored = true;
      }
    }

    this.log("scanning the vault");
    await this.scan();
    this.log(`scanned ${this.local.size} files`);

    // E13: the vault looks emptied (unplugged drive, cleared storage).
    const gone = Object.entries(this.state.bases)
      .filter(([p, b]) => b.hash !== null && !this.local.has(p))
      .map(([p]) => p);
    const known = Object.values(this.state.bases).filter((b) => b.hash !== null).length;
    if (!this.confirmDeletions && this.tooMany(gone.length, known)) throw new Paused({ reason: "local_deletions", count: gone.length, paths: gone.slice(0, 50) });

    // Pull: every change since the cursor; the newest record per file wins.
    const remote = new Map<string, RemoteRecord>();
    let since = this.state.cursor;
    for (;;) {
      const page = await this.client.changes(since);
      if (page.serverId !== info.serverId) throw new SyncTransportError("server", "The sync server changed during sync. Try again.");
      for (const c of page.changes) {
        const path = normalizeSyncPath(c.path);
        remote.set(path, { ...c, path });
        since = Math.max(since, c.rev);
      }
      if (!page.more || page.changes.length === 0) break;
    }

    // E15: many deletions from elsewhere.
    const doomed = [...remote.values()]
      .filter((r) => r.deleted && this.local.has(r.path))
      .filter((r) => {
        const b = this.state.bases[r.path];
        return b && b.rev < r.rev && b.hash === this.local.get(r.path)!.hash;
      })
      .map((r) => r.path);
    if (!this.confirmDeletions && this.tooMany(doomed.length, this.local.size)) throw new Paused({ reason: "remote_deletions", count: doomed.length, paths: doomed.slice(0, 50) });

    this.log(`applying ${remote.size} changes`);
    for (const r of [...remote.values()].sort((a, b) => a.rev - b.rev)) {
      if (syncPathProblem(r.path)) continue;
      this.log(`apply ${r.path}`);
      await this.reconcile(r.path, r);
      await this.changed();
    }
    // Restored server without these files: upload them again as new.
    for (const [path, base] of Object.entries(this.state.bases)) if (base.restored) await this.dropBase(path);
    this.state.cursor = Math.max(this.state.cursor, since);
    this.log("saving sync state");
    await this.saveState();
    this.log("sending local changes");

    // Push: deletions first, so a rename that only changes case can land (E16, E19).
    for (const [path, base] of Object.entries(this.state.bases)) {
      if (base.hash !== null && !this.local.has(path)) {
        await this.pushDelete(path);
        await this.changed();
      }
    }
    for (const path of [...this.local.keys()].sort()) {
      const base = this.state.bases[path];
      if (!base || base.hash !== this.local.get(path)!.hash) {
        await this.pushPut(path);
        await this.changed();
      }
    }
  }

  private tooMany(count: number, of: number): boolean {
    return count >= MIN_PAUSE && (count > of / 2 || count > this.massLimit);
  }

  // ── Comparing with the server ─────────────────────────────────────────

  /** Brings one file in line with a server record (from the change list or a 409). */
  private async reconcile(path: string, r: RemoteRecord): Promise<void> {
    if (this.state.bases[path]?.restored) {
      const agreed = this.state.bases[path]!.hash;
      const loc = this.local.get(path);
      if (r.deleted) {
        if (loc && loc.hash === agreed) {
          this.state.bases[path] = { rev: r.rev, hash: null }; // upload it again
          return;
        }
        if (!loc) {
          await this.dropBase(path);
          return;
        }
      } else if (loc ? loc.hash === agreed : agreed !== null) {
        // This device has the version agreed after the backup (or deleted the
        // file since): the server's copy is older. Send ours.
        this.state.bases[path] = { rev: r.rev, hash: r.hash };
        return;
      }
      // Changed here since: merge with the server's copy as usual.
      this.state.bases[path] = { rev: 0, hash: agreed };
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const base = this.state.bases[path];
      if (base && base.rev >= r.rev) return; // already have it (e.g. our own upload)
      const loc = this.local.get(path);

      if (r.deleted) {
        if (!loc) {
          // E9: gone on both sides.
          await this.dropBase(path);
          return;
        }
        if (base && base.hash === loc.hash) {
          // Only the server changed: delete here, unless it was just edited (E6).
          const removed = await this.fileLock(path, async () => {
            if (!(await this.stillIs(path, loc.hash))) return false;
            await this.fs.remove(path);
            return true;
          });
          if (!removed) continue;
          this.local.delete(path);
          this.result.changed.push(path);
          await this.dropBase(path);
          this.result.pulled++;
          return;
        }
        // E8: edited here, deleted there: the edit wins and is uploaded later.
        this.state.bases[path] = { rev: r.rev, hash: null };
        return;
      }

      if (loc && loc.hash === r.hash) {
        // E10: same content on both sides.
        await this.setBase(path, r.rev, r.hash, isMergeable(path) ? await this.fs.readText(path) : null);
        return;
      }
      if (base && base.hash === r.hash) {
        // Only this device changed (or deleted it): keep that, upload later.
        base.rev = r.rev;
        return;
      }

      const down = await this.client.get(path, r.size);
      if (!down) {
        // Deleted since the change list was made (E21): the next round sees it.
        this.runAgain();
        return;
      }
      if (loc && down.hash === loc.hash) {
        await this.setBase(path, down.rev, down.hash, isMergeable(path) ? dec.decode(down.data) : null);
        return;
      }

      if (!loc) {
        // New on the server, or changed there after we deleted it here (E8: the edit wins).
        if (!(await this.replace(path, null, down.data))) continue;
        await this.setBase(path, down.rev, down.hash, isMergeable(path) ? dec.decode(down.data) : null);
        this.result.pulled++;
        return;
      }

      if (base && base.hash === loc.hash) {
        // Only the server changed.
        if (!(await this.replace(path, loc.hash, down.data))) continue;
        await this.setBase(path, down.rev, down.hash, isMergeable(path) ? dec.decode(down.data) : null);
        this.result.pulled++;
        return;
      }

      // Both changed (or no common version: E10, E14, E22): merge, or keep both.
      const oursBytes = await this.fs.readBinary(path);
      if ((await sha256Hex(oursBytes)) !== loc.hash) {
        await this.refresh(path);
        continue;
      }
      const theirs = isMergeable(path) ? dec.decode(down.data) : null;
      if (theirs !== null) {
        const baseText = base && base.hash !== null ? await this.readBaseText(path) : null;
        const merged = mergeMarkdown(baseText, dec.decode(oursBytes), theirs);
        if (merged.clean) {
          if (!(await this.replace(path, loc.hash, enc.encode(merged.text)))) continue;
          await this.setBase(path, down.rev, down.hash, theirs);
          this.result.pulled++;
          return;
        }
      }
      // Keep this device's version as a conflict copy; the server's keeps the name.
      if (!(await this.stillIs(path, loc.hash))) continue;
      const copy = await this.freeName(path);
      await this.write(copy, oursBytes);
      this.result.changed.push(copy);
      if (!(await this.replace(path, loc.hash, down.data))) continue;
      await this.setBase(path, down.rev, down.hash, theirs);
      this.result.conflicts.push(copy);
      this.result.pulled++;
      return;
    }
    // The file kept changing under us: leave it for the next round.
    this.runAgain();
  }

  private async pushPut(path: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const loc = this.local.get(path);
      if (!loc) return;
      const base = this.state.bases[path];
      if (base && base.hash === loc.hash) return;
      let data: Uint8Array;
      try {
        data = await this.fs.readBinary(path);
      } catch {
        await this.refresh(path);
        continue;
      }
      const hash = await sha256Hex(data);
      if (hash !== loc.hash) {
        // Edited since the scan: send the newest.
        await this.refresh(path);
        continue;
      }
      const res = await this.client.put(path, base?.rev ?? 0, data, hash);
      if (res.ok) {
        await this.setBase(path, res.record.rev, hash, isMergeable(path) ? dec.decode(data) : null);
        this.result.pushed++;
        return;
      }
      if (res.reason === "refused") {
        this.result.skipped.push({ path, message: res.message });
        return;
      }
      // E1: another device got there first. Merge with what it sent, try again.
      if (res.current) await this.reconcile(path, res.current);
      else delete this.state.bases[path];
    }
    this.runAgain();
  }

  private async pushDelete(path: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const base = this.state.bases[path];
      if (!base || base.hash === null || this.local.has(path)) return;
      const res = await this.client.delete(path, base.rev);
      if (res.ok) {
        await this.dropBase(path);
        this.result.pushed++;
        return;
      }
      if (res.reason === "refused") {
        this.result.skipped.push({ path, message: res.message });
        return;
      }
      if (!res.current || res.current.deleted) {
        await this.dropBase(path);
        return;
      }
      // Changed on the server since: the edit wins (E8), it comes back here.
      await this.reconcile(path, res.current);
    }
    this.runAgain();
  }

  // ── The vault ─────────────────────────────────────────────────────────

  private async scan(): Promise<void> {
    const cache = this.state.local;
    const next: Record<string, LocalFile> = {};
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await this.fs.list(dir)) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.kind === "directory") {
          if (!entry.name.startsWith(".")) await walk(path);
          continue;
        }
        const problem = syncPathProblem(path);
        if (problem) {
          if (!quietlyIgnored(problem)) this.result.skipped.push({ path, message: `Not synced: ${problem}.` });
          continue;
        }
        const st = await this.fs.stat(path);
        const cached = cache[path];
        let file: LocalFile;
        if (cached && cached.size === st.size && cached.mtime === st.mtime && st.mtime !== 0) file = cached;
        else file = { size: st.size, mtime: st.mtime, hash: await sha256Hex(await this.fs.readBinary(path)) };
        next[path] = file;
        this.local.set(path, file);
      }
    };
    await walk("");
    this.state.local = next;
  }

  /** Re-reads a file's current hash (null if it's gone). */
  private async refresh(path: string): Promise<string | null> {
    if (!(await this.fs.exists(path))) {
      this.local.delete(path);
      delete this.state.local[path];
      return null;
    }
    const data = await this.fs.readBinary(path);
    const st = await this.fs.stat(path);
    const file = { size: st.size, mtime: st.mtime, hash: await sha256Hex(data) };
    this.local.set(path, file);
    this.state.local[path] = file;
    return file.hash;
  }

  /** True if the file is still as we last saw it (E6). */
  private async stillIs(path: string, hash: string | null): Promise<boolean> {
    return (await this.refresh(path)) === hash;
  }

  /** Writes a file only if it is still what we decided on (E6). */
  private async replace(path: string, expected: string | null, data: Uint8Array): Promise<boolean> {
    const done = await this.fileLock(path, async () => {
      if (!(await this.stillIs(path, expected))) return false;
      await this.write(path, data);
      return true;
    });
    if (done) this.result.changed.push(path);
    return done;
  }

  private async write(path: string, data: Uint8Array): Promise<void> {
    const dir = dirname(path);
    if (dir) await this.fs.mkdir(dir);
    await this.fs.writeBinary(path, data);
    const st = await this.fs.stat(path);
    const file = { size: st.size, mtime: st.mtime, hash: await sha256Hex(data) };
    this.local.set(path, file);
    this.state.local[path] = file;
  }

  private async freeName(path: string): Promise<string> {
    const when = this.now();
    for (let n = 1; ; n++) {
      const name = conflictCopyName(path, when, n);
      if (!this.local.has(name) && !this.state.bases[name] && !(await this.fs.exists(name))) return name;
    }
  }

  // ── Saved state ───────────────────────────────────────────────────────

  private async setBase(path: string, rev: number, hash: string, text: string | null): Promise<void> {
    this.state.bases[path] = { rev, hash };
    if (text !== null) {
      const at = `${BASE_DIR}/${path}`;
      await this.fs.mkdir(dirname(at));
      await this.fs.writeText(at, text);
    }
  }

  private async dropBase(path: string): Promise<void> {
    delete this.state.bases[path];
    if (isMergeable(path)) await this.fs.remove(`${BASE_DIR}/${path}`).catch(() => {});
  }

  private async readBaseText(path: string): Promise<string | null> {
    try {
      return await this.fs.readText(`${BASE_DIR}/${path}`);
    } catch {
      return null;
    }
  }

  private async loadState(): Promise<SyncState> {
    try {
      const s = JSON.parse(await this.fs.readText(STATE_FILE)) as SyncState;
      if (s.version === 1 && typeof s.cursor === "number" && s.bases && s.local) return s;
    } catch {
      // Missing or unreadable (E22): start over, comparing by content.
    }
    return freshState();
  }

  private async saveState(): Promise<void> {
    await this.fs.mkdir(STATE_DIR);
    await this.fs.writeText(STATE_FILE, JSON.stringify(this.state));
    this.unsaved = 0;
  }

  private async changed(): Promise<void> {
    if (++this.unsaved >= SAVE_EVERY) await this.saveState();
  }
}
