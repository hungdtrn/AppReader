// The server's copy of the vault: a plain folder of files, plus a small
// SQLite database of revisions. See docs/SYNC.md.
//
// Rules that keep it consistent:
// - Every change (upload, delete, a change found on disk) runs inside one
//   queue (`exclusive`), so there is one writer at a time and revisions are
//   handed out in order.
// - Uploads are saved to a temporary file outside the vault first (hashing as
//   they arrive), and only moved into place inside the queue, after the
//   compare-and-swap check. A file in the vault is never half-written.
// - The file is moved into place before its record is saved. If the server
//   stops between the two, the start-up scan sees a file whose size, time or
//   hash differs from its record and records it as a new revision (E4).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import * as fsp from "node:fs/promises";
import { join, dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { caseKey, isSyncablePath, normalizeSyncPath, syncPathProblem } from "@appreader/core/sync/paths";

export interface FileRecord {
  path: string;
  rev: number;
  hash: string;
  size: number;
  deleted: boolean;
}

export interface ChangesPage {
  serverId: string;
  /** The newest revision on the server. */
  latest: number;
  changes: FileRecord[];
  /** More changes after these: ask again with since = the last one's rev. */
  more: boolean;
}

export class SyncError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly current?: FileRecord | null,
  ) {
    super(message);
  }
}

export interface StoreOptions {
  dataDir: string;
  maxFileBytes?: number;
  /** For maintenance commands next to a running server: don't touch uploads in progress or scan. */
  maintenance?: boolean;
}

const DEFAULT_MAX_FILE = 512 * 1024 * 1024; // E23

interface Row {
  path: string;
  rev: number;
  hash: string;
  size: number;
  mtime: number;
  deleted: number;
}

const toRecord = (r: Row): FileRecord => ({ path: r.path, rev: r.rev, hash: r.hash, size: r.size, deleted: r.deleted === 1 });

export class Store {
  readonly vaultDir: string;
  readonly tmpDir: string;
  readonly maxFileBytes: number;
  readonly db: DatabaseSync;
  readonly serverId: string;
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(rev: number) => void>();

  private constructor(opts: StoreOptions, db: DatabaseSync) {
    this.vaultDir = join(opts.dataDir, "vault");
    this.tmpDir = join(opts.dataDir, "tmp");
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE;
    this.db = db;
    this.serverId = this.meta("server_id") ?? "";
  }

  static async open(opts: StoreOptions): Promise<Store> {
    await fsp.mkdir(join(opts.dataDir, "vault"), { recursive: true });
    // Leftovers of uploads interrupted by a stop are thrown away.
    if (!opts.maintenance) await fsp.rm(join(opts.dataDir, "tmp"), { recursive: true, force: true });
    await fsp.mkdir(join(opts.dataDir, "tmp"), { recursive: true });
    const db = new DatabaseSync(join(opts.dataDir, "sync.db"));
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY,
        lower TEXT NOT NULL,
        rev INTEGER NOT NULL,
        hash TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS files_rev ON files(rev);
      CREATE INDEX IF NOT EXISTS files_lower ON files(lower);
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created INTEGER NOT NULL,
        last_seen INTEGER
      );
    `);
    const init = db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)");
    init.run("server_id", randomUUID());
    init.run("rev", "0");
    const store = new Store(opts, db);
    if (!opts.maintenance) await store.scan(); // E4, E5
    return store;
  }

  close(): void {
    this.db.close();
  }

  // ── Records ────────────────────────────────────────────────────────────

  private meta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  latestRev(): number {
    return Number(this.meta("rev") ?? 0);
  }

  record(path: string): FileRecord | null {
    const row = this.db.prepare("SELECT * FROM files WHERE path = ?").get(path) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  private row(path: string): Row | undefined {
    return this.db.prepare("SELECT * FROM files WHERE path = ?").get(path) as Row | undefined;
  }

  changes(since: number, limit = 500): ChangesPage {
    const rows = this.db.prepare("SELECT * FROM files WHERE rev > ? ORDER BY rev LIMIT ?").all(since, limit + 1) as unknown as Row[];
    const more = rows.length > limit;
    return { serverId: this.serverId, latest: this.latestRev(), changes: rows.slice(0, limit).map(toRecord), more };
  }

  /** Saves a file's record with the next revision. Call inside `exclusive`. */
  private commit(path: string, fields: { hash: string; size: number; mtime: number; deleted: boolean }): FileRecord {
    let rev = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      rev = this.latestRev() + 1;
      this.db.prepare("UPDATE meta SET value = ? WHERE key = 'rev'").run(String(rev));
      this.db
        .prepare(
          `INSERT INTO files (path, lower, rev, hash, size, mtime, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET rev = excluded.rev, hash = excluded.hash, size = excluded.size, mtime = excluded.mtime, deleted = excluded.deleted`,
        )
        .run(path, caseKey(path), rev, fields.hash, fields.size, fields.mtime, fields.deleted ? 1 : 0);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    for (const l of this.listeners) l(rev);
    return { path, rev, hash: fields.hash, size: fields.size, deleted: fields.deleted };
  }

  /** Called with the new latest revision after every change. */
  onChange(listener: (rev: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Runs `fn` alone: one change at a time, in order. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  // ── Paths ──────────────────────────────────────────────────────────────

  /** Checks a path from a request and returns it normalised (E17, E18). */
  checkPath(raw: string): string {
    const path = normalizeSyncPath(raw);
    const problem = syncPathProblem(path);
    if (problem) throw new SyncError(400, "bad_path", `Can't sync “${raw}”: ${problem}.`);
    return path;
  }

  private abs(path: string): string {
    return join(this.vaultDir, ...path.split("/"));
  }

  /** Another live file whose name differs only in case (E16). */
  private caseTwin(path: string): FileRecord | null {
    const row = this.db.prepare("SELECT * FROM files WHERE lower = ? AND path != ? AND deleted = 0").get(caseKey(path), path) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  // ── Reading ────────────────────────────────────────────────────────────

  /**
   * Opens a live file for download. The record and the open file are taken
   * together, so they always match even if an upload replaces the file
   * while it is being sent (E21).
   */
  openFile(path: string): Promise<{ record: FileRecord; handle: fsp.FileHandle }> {
    return this.exclusive(async () => {
      const record = this.record(path);
      if (!record || record.deleted) throw new SyncError(404, "not_found", `No file “${path}”.`, record);
      const handle = await fsp.open(this.abs(path), "r");
      return { record, handle };
    });
  }

  // ── Writing ────────────────────────────────────────────────────────────

  /**
   * Saves an upload. `baseRev` is the revision the device last had (0 for a
   * file it never had). Accepted only if that is still current (E1), or if
   * the server already has exactly this content (a retry, E2).
   */
  async put(path: string, baseRev: number, expectedHash: string, body: Readable): Promise<FileRecord> {
    if (!/^[0-9a-f]{64}$/.test(expectedHash)) throw new SyncError(400, "bad_hash", "X-Content-Hash must be a SHA-256 hex digest.");
    const tmp = join(this.tmpDir, `${randomBytes(12).toString("hex")}.upload`);
    try {
      const { hash, size } = await this.receive(body, tmp);
      if (hash !== expectedHash) throw new SyncError(400, "hash_mismatch", "The upload doesn't match its hash (cut off on the way?). Nothing was changed."); // E3
      return await this.exclusive(async () => {
        const current = this.row(path);
        if (current && !current.deleted && current.hash === hash) return toRecord(current); // E2
        const currentRev = current?.rev ?? 0;
        // A file that was deleted (or never existed) may be created from base 0.
        const ok = baseRev === currentRev || (baseRev === 0 && (!current || current.deleted === 1));
        if (!ok) throw new SyncError(409, "conflict", `“${path}” changed on the server (revision ${currentRev}).`, current ? toRecord(current) : null);
        const twin = this.caseTwin(path);
        if (twin) throw new SyncError(409, "case_conflict", `“${twin.path}” already exists: names that differ only in case clash on Windows and macOS.`, twin);
        const dest = this.abs(path);
        await fsp.mkdir(dirname(dest), { recursive: true });
        await fsp.rename(tmp, dest);
        const st = await fsp.stat(dest);
        return this.commit(path, { hash, size, mtime: Math.floor(st.mtimeMs), deleted: false });
      });
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }

  /**
   * Writes a file made on the server itself (a page saved from the browser
   * extension). It gets a new revision like an upload; a device that edited
   * the same file meanwhile finds out on its next upload and merges (E1).
   */
  writeLocal(raw: string, data: Uint8Array): Promise<FileRecord> {
    const path = this.checkPath(raw);
    if (data.length > this.maxFileBytes) throw new SyncError(413, "too_large", `Files over ${Math.round(this.maxFileBytes / 1024 / 1024)} MB aren't synced.`);
    return this.exclusive(async () => {
      const twin = this.caseTwin(path);
      if (twin) throw new SyncError(409, "case_conflict", `“${twin.path}” already exists: names that differ only in case clash on Windows and macOS.`, twin);
      const hash = createHash("sha256").update(data).digest("hex");
      const current = this.row(path);
      if (current && !current.deleted && current.hash === hash) return toRecord(current);
      const tmp = join(this.tmpDir, `${randomBytes(12).toString("hex")}.local`);
      try {
        await fsp.writeFile(tmp, data, { flag: "wx" });
        const fh = await fsp.open(tmp, "r+");
        try {
          await fh.sync();
        } finally {
          await fh.close();
        }
        const dest = this.abs(path);
        await fsp.mkdir(dirname(dest), { recursive: true });
        await fsp.rename(tmp, dest);
        const st = await fsp.stat(dest);
        return this.commit(path, { hash, size: data.length, mtime: Math.floor(st.mtimeMs), deleted: false });
      } finally {
        await fsp.rm(tmp, { force: true });
      }
    });
  }

  /** Deletes a file made on the server itself (undoing a half-saved page). */
  async removeLocal(raw: string): Promise<void> {
    const path = this.checkPath(raw);
    const current = this.record(path);
    if (current && !current.deleted) await this.delete(path, current.rev);
  }

  /** Streams a body to `tmp`, hashing it and enforcing the size limit (E23). */
  private async receive(body: Readable, tmp: string): Promise<{ hash: string; size: number }> {
    const sha = createHash("sha256");
    let size = 0;
    const max = this.maxFileBytes;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > max) return done(new SyncError(413, "too_large", `Files over ${Math.round(max / 1024 / 1024)} MB aren't synced.`));
        sha.update(chunk);
        done(null, chunk);
      },
    });
    const out = createWriteStream(tmp, { flags: "wx" });
    await pipeline(body, meter, out);
    // Make sure it is on disk before it is moved into the vault.
    const fh = await fsp.open(tmp, "r+");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
    return { hash: sha.digest("hex"), size };
  }

  /** Deletes a file, leaving a tombstone. Same compare-and-swap as `put` (E1). */
  delete(path: string, baseRev: number): Promise<FileRecord> {
    return this.exclusive(async () => {
      const current = this.row(path);
      if (!current || current.deleted) {
        if (current) return toRecord(current); // E9: already deleted
        throw new SyncError(404, "not_found", `No file “${path}”.`, null);
      }
      if (baseRev !== current.rev) throw new SyncError(409, "conflict", `“${path}” changed on the server (revision ${current.rev}).`, toRecord(current));
      await fsp.rm(this.abs(path), { force: true });
      await this.pruneDirs(dirname(this.abs(path)));
      return this.commit(path, { hash: current.hash, size: 0, mtime: 0, deleted: true });
    });
  }

  /** Removes now-empty folders up to the vault root. */
  private async pruneDirs(dir: string): Promise<void> {
    while (dir.startsWith(this.vaultDir) && dir !== this.vaultDir) {
      try {
        await fsp.rmdir(dir);
      } catch {
        return; // not empty
      }
      dir = dirname(dir);
    }
  }

  // ── Scan: the folder on disk is the truth (E4, E5) ──────────────────────

  /**
   * Compares the folder with the records: files added or changed on disk get
   * a new revision; records whose file is gone become tombstones. Files are
   * re-hashed only when their size or time changed.
   */
  scan(): Promise<{ changed: number }> {
    return this.exclusive(async () => {
      const seen = new Set<string>();
      let changed = 0;
      for await (const path of this.walk("")) {
        seen.add(path);
        const abs = this.abs(path);
        let st;
        try {
          st = await fsp.stat(abs);
        } catch {
          continue; // removed while scanning
        }
        const mtime = Math.floor(st.mtimeMs);
        const row = this.row(path);
        if (row && !row.deleted && row.size === st.size && row.mtime === mtime) continue;
        const hash = await hashFile(abs);
        if (row && !row.deleted && row.hash === hash) {
          // Same content, new time: just remember the time.
          this.db.prepare("UPDATE files SET mtime = ?, size = ? WHERE path = ?").run(mtime, st.size, path);
          continue;
        }
        if (this.caseTwin(path)) continue; // two names differing only in case on a case-sensitive disk: keep the first
        this.commit(path, { hash, size: st.size, mtime, deleted: false });
        changed++;
      }
      const live = this.db.prepare("SELECT * FROM files WHERE deleted = 0").all() as unknown as Row[];
      for (const row of live) {
        if (seen.has(row.path)) continue;
        this.commit(row.path, { hash: row.hash, size: 0, mtime: 0, deleted: true });
        changed++;
      }
      return { changed };
    });
  }

  private async *walk(dir: string): AsyncGenerator<string> {
    let entries;
    try {
      entries = await fsp.readdir(dir ? this.abs(dir) : this.vaultDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = normalizeSyncPath(dir ? `${dir}/${e.name}` : e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".")) yield* this.walk(path);
      } else if (e.isFile() && isSyncablePath(path)) {
        yield path;
      }
    }
  }

  // ── Devices ────────────────────────────────────────────────────────────

  /** The admin key: created on first start and returned once (stored hashed). */
  ensureAdminKey(): string | null {
    if (this.meta("admin_hash")) return null;
    const key = `ar_admin_${randomBytes(24).toString("base64url")}`;
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('admin_hash', ?)").run(tokenHash(key));
    return key;
  }

  /** Replaces the admin key (e.g. if it was lost); returns the new one. */
  resetAdminKey(): string {
    this.db.prepare("DELETE FROM meta WHERE key = 'admin_hash'").run();
    return this.ensureAdminKey()!;
  }

  isAdmin(key: string): boolean {
    const stored = this.meta("admin_hash");
    return !!stored && stored === tokenHash(key);
  }

  addDevice(name: string): { id: string; name: string; token: string } {
    const id = randomUUID();
    const token = `ar_dev_${randomBytes(32).toString("base64url")}`;
    this.db.prepare("INSERT INTO devices (id, name, token_hash, created) VALUES (?, ?, ?, ?)").run(id, name.slice(0, 100) || "Device", tokenHash(token), Date.now());
    return { id, name, token };
  }

  listDevices(): { id: string; name: string; created: number; lastSeen: number | null }[] {
    return (this.db.prepare("SELECT id, name, created, last_seen FROM devices ORDER BY created").all() as { id: string; name: string; created: number; last_seen: number | null }[]).map(
      (d) => ({ id: d.id, name: d.name, created: d.created, lastSeen: d.last_seen }),
    );
  }

  revokeDevice(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM devices WHERE id = ?").run(id).changes) > 0;
  }

  /** The device a token belongs to, or null (E12). */
  device(token: string): { id: string; name: string } | null {
    const row = this.db.prepare("SELECT id, name FROM devices WHERE token_hash = ?").get(tokenHash(token)) as { id: string; name: string } | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now(), row.id);
    return row;
  }
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function hashFile(path: string): Promise<string> {
  const sha = createHash("sha256");
  await pipeline(createReadStream(path), sha);
  return sha.digest("hex");
}
