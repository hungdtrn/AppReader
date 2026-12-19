// Accounts on the sync server: invite-only users, each with their own vault.
//
//   DATA_DIR/accounts.db         users, sign-ins (one per device), invites, reset codes
//   DATA_DIR/users/<id>/         that user's vault, revisions and uploads (a Store)
//
// Rules:
// - Nobody signs up without an invite code. The first code (the setup code)
//   is printed when the server starts with no admin; it makes an admin.
// - Each device that signs in gets its own key; only a hash of it is stored.
//   Signing out, changing your password or being disabled removes keys.
// - Passwords are hashed with scrypt (a slow hash), compared in constant time.
// - A user's requests only ever reach that user's Store.
// - A server from before accounts (one vault, an admin key, device keys)
//   becomes the first user's: the vault moves to users/<id>/ unchanged, its
//   device keys keep working, and the old admin key is the code that claims it.

import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, SyncError } from "./store";

export interface AccountsOptions {
  dataDir: string;
  maxFileBytes?: number;
  /** For maintenance commands next to a running server. */
  maintenance?: boolean;
  /** scrypt cost (tests lower it). */
  scryptN?: number;
  now?: () => number;
}

export interface User {
  id: string;
  username: string;
  admin: boolean;
  disabled: boolean;
  created: number;
  /** False for an account moved over from before accounts, until it is claimed. */
  claimed: boolean;
}

export interface Session {
  id: string;
  name: string;
  created: number;
  lastSeen: number | null;
}

export interface Invite {
  id: string;
  admin: boolean;
  created: number;
  expires: number | null;
  /** Set when the code claims an account moved over from before accounts. */
  claims: string | null;
}

export interface SignedIn {
  token: string;
  user: User;
}

const MIN_PASSWORD = 8;
const MAX_PASSWORD = 1024;
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;
const DAY = 24 * 60 * 60 * 1000;
/** How often a key's "last seen" time is written (not on every request). */
const SEEN_EVERY = 60_000;

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const newToken = (kind: string) => `ar_${kind}_${randomBytes(32).toString("base64url")}`;
const newCode = () => {
  // Easy to read aloud and type: groups of letters and digits, no 0/O or 1/l.
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(16);
  let s = "";
  for (let i = 0; i < 16; i++) s += alphabet[bytes[i]! % alphabet.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}`;
};
/** Codes are compared without dashes, spaces or case. */
const codeHash = (code: string) => tokenHash(code.toLowerCase().replace(/[\s-]/g, ""));

function scrypt(password: string, salt: Buffer, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize("NFC"), salt, 64, { N: n, r: 8, p: 1, maxmem: 256 * n * 8 }, (e, key) => (e ? reject(e) : resolve(key))),
  );
}

async function hashPassword(password: string, n: number): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, n);
  return `scrypt$${n}$${salt.toString("base64")}$${key.toString("base64")}`;
}

async function checkPassword(password: string, stored: string | null, n: number): Promise<boolean> {
  const parts = stored?.split("$");
  if (!parts || parts.length !== 4 || parts[0] !== "scrypt") {
    // Same work for an unknown user, so timing doesn't tell names apart.
    await scrypt(password, Buffer.alloc(16), n);
    return false;
  }
  const key = await scrypt(password, Buffer.from(parts[2]!, "base64"), Number(parts[1]));
  const want = Buffer.from(parts[3]!, "base64");
  return key.length === want.length && timingSafeEqual(key, want);
}

function passwordProblem(password: unknown): string | null {
  if (typeof password !== "string" || password.length < MIN_PASSWORD) return `Use a password of at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return "That password is too long.";
  return null;
}

interface UserRow {
  id: string;
  username: string;
  pw_hash: string | null;
  admin: number;
  disabled: number;
  created: number;
}
const toUser = (r: UserRow): User => ({ id: r.id, username: r.username, admin: r.admin === 1, disabled: r.disabled === 1, created: r.created, claimed: r.pw_hash !== null });

/** Failed sign-ins, to slow down password guessing. */
class Throttle {
  private fails = new Map<string, number[]>();
  constructor(
    private limit: number,
    private windowMs: number,
    private now: () => number,
  ) {}
  /** Milliseconds to wait before trying again, or 0. */
  wait(key: string): number {
    const list = this.recent(key);
    return list.length >= this.limit ? list[0]! + this.windowMs - this.now() : 0;
  }
  fail(key: string) {
    const list = this.recent(key);
    list.push(this.now());
    this.fails.set(key, list);
  }
  clear(key: string) {
    this.fails.delete(key);
  }
  private recent(key: string): number[] {
    const cut = this.now() - this.windowMs;
    const list = (this.fails.get(key) ?? []).filter((t) => t > cut);
    if (list.length) this.fails.set(key, list);
    else this.fails.delete(key);
    return list;
  }
}

export class Accounts {
  readonly db: DatabaseSync;
  /** Identifies this server (not any user's vault). */
  readonly serverId: string;
  private stores = new Map<string, Promise<Store>>();
  private seen = new Map<string, number>();
  private readonly n: number;
  private readonly now: () => number;
  /** Per account: 5 wrong passwords in 15 minutes. Per address: 20. */
  private perName: Throttle;
  private perAddress: Throttle;

  private constructor(
    readonly opts: AccountsOptions,
    db: DatabaseSync,
  ) {
    this.db = db;
    this.n = opts.scryptN ?? 32768;
    this.now = opts.now ?? Date.now;
    this.perName = new Throttle(5, 15 * 60_000, this.now);
    this.perAddress = new Throttle(20, 15 * 60_000, this.now);
    this.serverId = (db.prepare("SELECT value FROM meta WHERE key = 'server_id'").get() as { value: string }).value;
  }

  static async open(opts: AccountsOptions): Promise<Accounts> {
    await fsp.mkdir(join(opts.dataDir, "users"), { recursive: true });
    const db = new DatabaseSync(join(opts.dataDir, "accounts.db"));
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        pw_hash TEXT,
        admin INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created INTEGER NOT NULL,
        last_seen INTEGER
      );
      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        admin INTEGER NOT NULL DEFAULT 0,
        claims TEXT REFERENCES users(id) ON DELETE CASCADE,
        created_by TEXT,
        created INTEGER NOT NULL,
        expires INTEGER
      );
      CREATE TABLE IF NOT EXISTS resets (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
    `);
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('server_id', ?)").run(randomUUID());
    const accounts = new Accounts(opts, db);
    if (!opts.maintenance) await accounts.moveSingleVault();
    return accounts;
  }

  close(): Promise<void> {
    return (async () => {
      for (const s of this.stores.values()) (await s.catch(() => null))?.close();
      this.stores.clear();
      this.db.close();
    })();
  }

  // ── A server from before accounts ─────────────────────────────────────

  /**
   * Moves the single vault of a server from before accounts to the first
   * user (unclaimed, named "owner"). Its device keys keep working, and its
   * admin key becomes the code that claims the account. Safe to run again:
   * it only acts while the old files are at the top of DATA_DIR.
   */
  private async moveSingleVault(): Promise<void> {
    const dir = this.opts.dataDir;
    const oldDb = join(dir, "sync.db");
    const has = async (p: string) => fsp.stat(p).then(() => true, () => false);
    if (!(await has(oldDb))) return;
    const id = `u_${randomBytes(8).toString("hex")}`;
    const old = new DatabaseSync(oldDb);
    const devices = old.prepare("SELECT id, name, token_hash, created, last_seen FROM devices").all() as { id: string; name: string; token_hash: string; created: number; last_seen: number | null }[];
    const admin = (old.prepare("SELECT value FROM meta WHERE key = 'admin_hash'").get() as { value: string } | undefined)?.value;
    old.close();
    const userDir = join(dir, "users", id);
    await fsp.mkdir(userDir, { recursive: true });
    for (const name of ["vault", "sync.db", "sync.db-wal", "sync.db-shm"]) {
      if (await has(join(dir, name))) await fsp.rename(join(dir, name), join(userDir, name));
    }
    await fsp.rm(join(dir, "tmp"), { recursive: true, force: true });
    const now = this.now();
    this.db.exec("BEGIN");
    try {
      let username = "owner";
      for (let i = 2; this.db.prepare("SELECT 1 FROM users WHERE username = ?").get(username); i++) username = `owner${i}`;
      this.db.prepare("INSERT INTO users (id, username, pw_hash, admin, created) VALUES (?, ?, NULL, 1, ?)").run(id, username, now);
      const add = this.db.prepare("INSERT OR IGNORE INTO sessions (id, user_id, name, token_hash, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)");
      for (const d of devices) add.run(d.id, id, d.name, d.token_hash, d.created, d.last_seen);
      if (admin) this.db.prepare("INSERT OR IGNORE INTO invites (id, code_hash, admin, claims, created, expires) VALUES (?, ?, 1, ?, ?, NULL)").run(`i_${randomBytes(8).toString("hex")}`, admin, id, now);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ── Setup ─────────────────────────────────────────────────────────────

  /** True until someone can administer the server. */
  needsSetup(): boolean {
    return !this.db.prepare("SELECT 1 FROM users WHERE admin = 1 AND disabled = 0 AND pw_hash IS NOT NULL").get();
  }

  /**
   * While nobody administers the server: a new setup code (an invite that
   * makes an admin), replacing earlier ones. Null once there is an admin.
   */
  setupCode(): string | null {
    if (!this.needsSetup()) return null;
    const claims = (this.db.prepare("SELECT id FROM users WHERE admin = 1 AND pw_hash IS NULL ORDER BY created LIMIT 1").get() as { id: string } | undefined)?.id ?? null;
    this.db.prepare("DELETE FROM invites WHERE admin = 1 AND created_by IS NULL").run();
    const code = newCode();
    this.db.prepare("INSERT INTO invites (id, code_hash, admin, claims, created, expires) VALUES (?, ?, 1, ?, ?, NULL)").run(`i_${randomBytes(8).toString("hex")}`, codeHash(code), claims, this.now());
    return code;
  }

  /** Whether a setup code is waiting to be used (printed earlier). */
  hasSetupCode(): boolean {
    return !!this.db.prepare("SELECT 1 FROM invites WHERE admin = 1 AND created_by IS NULL").get();
  }

  // ── Signing up and in ─────────────────────────────────────────────────

  async signUp(input: { invite: unknown; username: unknown; password: unknown; device: unknown }, address = ""): Promise<SignedIn> {
    const code = typeof input.invite === "string" ? input.invite.trim() : "";
    if (!code) throw new SyncError(400, "bad_invite", "Enter your invite code.");
    const wait = this.perAddress.wait(`invite|${address}`);
    if (wait > 0) throw tooMany(wait);
    // The old admin key of a server from before accounts is stored as-is.
    const invite = (this.db.prepare("SELECT id, admin, claims, expires FROM invites WHERE code_hash = ? OR code_hash = ?").get(codeHash(code), tokenHash(code)) as
      | { id: string; admin: number; claims: string | null; expires: number | null }
      | undefined);
    if (!invite || (invite.expires !== null && invite.expires < this.now())) {
      this.perAddress.fail(`invite|${address}`);
      throw new SyncError(403, "bad_invite", "That invite code isn't valid (or was already used). Ask for a new one.");
    }
    const username = typeof input.username === "string" ? input.username.trim() : "";
    if (!USERNAME.test(username)) throw new SyncError(400, "bad_username", "Use 3–32 letters, digits, dots, dashes or underscores for your username.");
    const problem = passwordProblem(input.password);
    if (problem) throw new SyncError(400, "bad_password", problem);
    const pw = await hashPassword(input.password as string, this.n);
    // Everything after the slow hash happens at once, so two people can't use one code.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT 1 FROM invites WHERE id = ?").get(invite.id)) throw new SyncError(403, "bad_invite", "That invite code was just used. Ask for a new one.");
      const taken = this.db.prepare("SELECT id FROM users WHERE username = ?").get(username) as { id: string } | undefined;
      if (taken && taken.id !== invite.claims) throw new SyncError(409, "username_taken", "That username is taken. Pick another.");
      let id: string;
      if (invite.claims) {
        id = invite.claims;
        this.db.prepare("UPDATE users SET username = ?, pw_hash = ?, admin = 1 WHERE id = ?").run(username, pw, id);
      } else {
        id = `u_${randomBytes(8).toString("hex")}`;
        this.db.prepare("INSERT INTO users (id, username, pw_hash, admin, created) VALUES (?, ?, ?, ?, ?)").run(id, username, pw, invite.admin, this.now());
      }
      this.db.prepare("DELETE FROM invites WHERE id = ?").run(invite.id);
      const token = this.addSession(id, input.device);
      this.db.exec("COMMIT");
      this.perAddress.clear(`invite|${address}`);
      return { token, user: this.user(id)! };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async signIn(input: { username: unknown; password: unknown; device: unknown }, address = ""): Promise<SignedIn> {
    const username = typeof input.username === "string" ? input.username.trim() : "";
    const password = typeof input.password === "string" ? input.password : "";
    if (!username || !password) throw new SyncError(400, "bad_request", "Enter your username and password.");
    const nameKey = username.toLowerCase();
    const wait = Math.max(this.perName.wait(nameKey), this.perAddress.wait(address));
    if (wait > 0) throw tooMany(wait);
    const row = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
    const ok = password.length <= MAX_PASSWORD && (await checkPassword(password, row?.pw_hash ?? null, this.n));
    if (!ok || !row) {
      this.perName.fail(nameKey);
      this.perAddress.fail(address);
      throw new SyncError(401, "bad_login", "Wrong username or password.");
    }
    if (row.disabled) throw new SyncError(403, "disabled", "This account is turned off. Ask the person who runs the server.");
    this.perName.clear(nameKey);
    return { token: this.addSession(row.id, input.device), user: toUser(row) };
  }

  /** Sets a new password with a reset code from an admin; signs out every device. */
  async resetPassword(input: { username: unknown; code: unknown; password: unknown; device: unknown }, address = ""): Promise<SignedIn> {
    const username = typeof input.username === "string" ? input.username.trim() : "";
    const code = typeof input.code === "string" ? input.code : "";
    const wait = Math.max(this.perName.wait(`reset|${username.toLowerCase()}`), this.perAddress.wait(address));
    if (wait > 0) throw tooMany(wait);
    const row = this.db.prepare("SELECT u.id, u.disabled, r.code_hash, r.expires FROM users u JOIN resets r ON r.user_id = u.id WHERE u.username = ?").get(username) as
      | { id: string; disabled: number; code_hash: string; expires: number }
      | undefined;
    if (!row || row.expires < this.now() || !safeEqual(row.code_hash, codeHash(code))) {
      this.perName.fail(`reset|${username.toLowerCase()}`);
      this.perAddress.fail(address);
      throw new SyncError(403, "bad_code", "That reset code isn't valid for this username (or it expired). Ask for a new one.");
    }
    if (row.disabled) throw new SyncError(403, "disabled", "This account is turned off. Ask the person who runs the server.");
    const problem = passwordProblem(input.password);
    if (problem) throw new SyncError(400, "bad_password", problem);
    const pw = await hashPassword(input.password as string, this.n);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE users SET pw_hash = ? WHERE id = ?").run(pw, row.id);
      this.db.prepare("DELETE FROM resets WHERE user_id = ?").run(row.id);
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(row.id);
      const token = this.addSession(row.id, input.device);
      this.db.exec("COMMIT");
      return { token, user: this.user(row.id)! };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private addSession(userId: string, device: unknown): string {
    const name = (typeof device === "string" ? device.trim() : "").slice(0, 100) || "Device";
    const token = newToken("s");
    this.db.prepare("INSERT INTO sessions (id, user_id, name, token_hash, created) VALUES (?, ?, ?, ?, ?)").run(`s_${randomBytes(8).toString("hex")}`, userId, name, tokenHash(token), this.now());
    return token;
  }

  // ── Requests ──────────────────────────────────────────────────────────

  /** Who a key belongs to, or null if it's unknown, signed out or the account is off. */
  identify(token: string): { user: User; session: Session } | null {
    const row = this.db
      .prepare("SELECT s.id AS sid, s.name, s.created AS screated, s.last_seen, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?")
      .get(tokenHash(token)) as (UserRow & { sid: string; name: string; screated: number; last_seen: number | null }) | undefined;
    if (!row || row.disabled) return null;
    const now = this.now();
    if (now - (this.seen.get(row.sid) ?? 0) > SEEN_EVERY) {
      this.seen.set(row.sid, now);
      this.db.prepare("UPDATE sessions SET last_seen = ? WHERE id = ?").run(now, row.sid);
    }
    return { user: toUser(row), session: { id: row.sid, name: row.name, created: row.screated, lastSeen: now } };
  }

  /** A user's vault (opened once, then kept open). */
  store(userId: string): Promise<Store> {
    let s = this.stores.get(userId);
    if (!s) {
      s = Store.open({ dataDir: join(this.opts.dataDir, "users", userId), maxFileBytes: this.opts.maxFileBytes, maintenance: this.opts.maintenance });
      s.catch(() => this.stores.delete(userId));
      this.stores.set(userId, s);
    }
    return s;
  }

  /** Vaults opened so far (for the scan for changes made on disk). */
  async openStores(): Promise<Store[]> {
    const out: Store[] = [];
    for (const s of this.stores.values()) {
      const store = await s.catch(() => null);
      if (store) out.push(store);
    }
    return out;
  }

  user(id: string): User | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    return row ? toUser(row) : null;
  }

  findUser(username: string): User | null {
    const row = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
    return row ? toUser(row) : null;
  }

  sessions(userId: string): Session[] {
    return (this.db.prepare("SELECT id, name, created, last_seen FROM sessions WHERE user_id = ? ORDER BY created").all(userId) as { id: string; name: string; created: number; last_seen: number | null }[]).map(
      (r) => ({ id: r.id, name: r.name, created: r.created, lastSeen: r.last_seen }),
    );
  }

  /** Signs a device out. Only the user's own devices. */
  endSession(userId: string, sessionId: string): boolean {
    return Number(this.db.prepare("DELETE FROM sessions WHERE id = ? AND user_id = ?").run(sessionId, userId).changes) > 0;
  }

  /** Changes your password; every other device is signed out. */
  async changePassword(userId: string, keepSession: string, current: unknown, next: unknown): Promise<void> {
    const row = this.db.prepare("SELECT pw_hash FROM users WHERE id = ?").get(userId) as { pw_hash: string | null } | undefined;
    if (!row || typeof current !== "string" || !(await checkPassword(current, row.pw_hash, this.n))) throw new SyncError(403, "bad_password", "Your current password isn't right.");
    const problem = passwordProblem(next);
    if (problem) throw new SyncError(400, "bad_password", problem);
    const pw = await hashPassword(next as string, this.n);
    this.db.prepare("UPDATE users SET pw_hash = ? WHERE id = ?").run(pw, userId);
    this.db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(userId, keepSession);
  }

  // ── Admin ─────────────────────────────────────────────────────────────

  listUsers(): (User & { devices: number; lastSeen: number | null })[] {
    const rows = this.db
      .prepare("SELECT u.*, COUNT(s.id) AS devices, MAX(s.last_seen) AS seen FROM users u LEFT JOIN sessions s ON s.user_id = u.id GROUP BY u.id ORDER BY u.created")
      .all() as unknown as (UserRow & { devices: number; seen: number | null })[];
    return rows.map((r) => ({ ...toUser(r), devices: r.devices, lastSeen: r.seen }));
  }

  /** A new invite code (shown once). Expires after `days` (default 7). */
  createInvite(by: string | null, opts: { admin?: boolean; days?: number } = {}): Invite & { code: string } {
    const days = Math.min(Math.max(Number(opts.days ?? 7) || 7, 1), 90);
    const code = newCode();
    const invite: Invite = { id: `i_${randomBytes(8).toString("hex")}`, admin: !!opts.admin, created: this.now(), expires: this.now() + days * DAY, claims: null };
    this.db.prepare("INSERT INTO invites (id, code_hash, admin, claims, created_by, created, expires) VALUES (?, ?, ?, NULL, ?, ?, ?)").run(invite.id, codeHash(code), invite.admin ? 1 : 0, by ?? "cli", invite.created, invite.expires);
    return { ...invite, code };
  }

  /** Invites not used yet and not expired. */
  listInvites(): Invite[] {
    return (this.db.prepare("SELECT id, admin, claims, created, expires FROM invites WHERE expires IS NULL OR expires > ? ORDER BY created").all(this.now()) as {
      id: string;
      admin: number;
      claims: string | null;
      created: number;
      expires: number | null;
    }[]).map((r) => ({ id: r.id, admin: r.admin === 1, claims: r.claims, created: r.created, expires: r.expires }));
  }

  cancelInvite(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM invites WHERE id = ?").run(id).changes) > 0;
  }

  /** A one-time code the user enters with a new password (valid 24 hours). */
  createResetCode(userId: string): { code: string; expires: number } | null {
    if (!this.user(userId)) return null;
    const code = newCode();
    const expires = this.now() + DAY;
    this.db.prepare("INSERT OR REPLACE INTO resets (user_id, code_hash, expires) VALUES (?, ?, ?)").run(userId, codeHash(code), expires);
    return { code, expires };
  }

  /** Turns an account off (signing out its devices) or back on. */
  setDisabled(userId: string, disabled: boolean): boolean {
    const changed = Number(this.db.prepare("UPDATE users SET disabled = ? WHERE id = ?").run(disabled ? 1 : 0, userId).changes) > 0;
    if (changed && disabled) this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    return changed;
  }

  setAdmin(userId: string, admin: boolean): boolean {
    return Number(this.db.prepare("UPDATE users SET admin = ? WHERE id = ?").run(admin ? 1 : 0, userId).changes) > 0;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function tooMany(waitMs: number): SyncError {
  const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
  const err = new SyncError(429, "too_many_attempts", `Too many tries. Wait ${minutes} minute${minutes === 1 ? "" : "s"} and try again.`);
  (err as SyncError & { retryAfter?: number }).retryAfter = Math.ceil(waitMs / 1000);
  return err;
}
