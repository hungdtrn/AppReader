// HTTP API of the sync server. See docs/SYNC.md.
//
//   GET    /api/info                     server id and latest revision (no key needed)
//   GET    /api/changes?since=N&limit=M  files changed after revision N
//   GET    /api/files/<path>             download (headers: X-Rev, X-Content-Hash)
//   PUT    /api/files/<path>             upload (X-Base-Rev, X-Content-Hash)
//   DELETE /api/files/<path>             delete (X-Base-Rev)
//   GET    /api/events                   a stream of "rev: N" lines when something changes
//   POST   /api/articles                 save a web page ({ url, html?, title?, tags? })
//   GET    /api/articles?url=…           is this page saved?
//
// Accounts (invite-only; see accounts.ts):
//   POST   /api/auth/signup              { invite, username, password, device } → { token, user }
//   POST   /api/auth/login               { username, password, device } → { token, user }
//   POST   /api/auth/reset               { username, code, password, device } → { token, user }
//   POST   /api/auth/logout              signs this device out
//   GET    /api/me                       you and your signed-in devices
//   DELETE /api/me/sessions/<id>         sign one of your devices out
//   POST   /api/me/password              { current, password } (other devices are signed out)
//   GET    /api/admin/users              admins only, like everything under /api/admin
//   POST   /api/admin/invites            { admin?, days? } → { id, code, expires }
//   GET    /api/admin/invites, DELETE /api/admin/invites/<id>
//   POST   /api/admin/users/<id>/reset   → { code, expires }: a one-time password reset code
//   POST   /api/admin/users/<id>/disable { disabled }
//
// Requests carry "Authorization: Bearer <key>", the key this device got when
// it signed in. Each key reaches only its own user's vault.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { decodeSyncPath } from "@appreader/core/sync/paths";
import { Accounts, type User } from "./accounts";
import { type ArticleOptions, ArticleService, articleErrorStatus } from "./articles";
import { type FileRecord, type Store, SyncError } from "./store";

export interface ServerOptions {
  /** How often the vault folder is checked for changes made directly on disk (E5). */
  scanIntervalMs?: number;
  /** Keep-alive comments on /api/events. */
  heartbeatMs?: number;
  log?: (line: string) => void;
  /** Saving web pages (read later). */
  articles?: ArticleOptions;
}

const CORS: Record<string, string> = {
  // Requests carry a bearer token, never cookies, so any origin may call
  // (the web app, the desktop app's tauri:// origin, the phone app).
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Base-Rev, X-Content-Hash",
  "Access-Control-Expose-Headers": "X-Rev, X-Content-Hash, X-Server-Id, Retry-After",
  "Access-Control-Max-Age": "600",
};

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(text);
}

const recordJson = (r: FileRecord | null | undefined) => (r ? { path: r.path, rev: r.rev, hash: r.hash, size: r.size, deleted: r.deleted } : null);

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m?.[1] ?? null;
}

function intHeader(req: IncomingMessage, name: string): number {
  const v = req.headers[name];
  const n = typeof v === "string" ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 0) throw new SyncError(400, "bad_header", `${name} must be a revision number (0 for a new file).`);
  return n;
}

async function readJson(req: IncomingMessage, max = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new SyncError(413, "too_large", "Request too large.");
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  try {
    return body ? (JSON.parse(body) as Record<string, unknown>) : {};
  } catch {
    throw new SyncError(400, "bad_json", "Invalid JSON.");
  }
}

/** Who made a request, and the vault it reaches. */
interface Caller {
  store: Store;
  name: string;
  user?: User;
  sessionId?: string;
}

const clientAddress = (req: IncomingMessage) => req.socket.remoteAddress ?? "";

const publicUser = (u: User) => ({ id: u.id, username: u.username, admin: u.admin });

/**
 * The sync server. With `Accounts`, people sign in and each reaches only
 * their own vault. With a single `Store` (tests), device keys made with
 * `store.addDevice` reach that one vault.
 */
export function createSyncServer(source: Store | Accounts, opts: ServerOptions = {}): Server & { stopBackground: () => void } {
  const log = opts.log ?? (() => {});
  const streams = new Set<ServerResponse>();
  const accounts = source instanceof Accounts ? source : null;
  const single = source instanceof Accounts ? null : source;
  const articleServices = new WeakMap<Store, ArticleService>();
  const articlesFor = (store: Store) => {
    let a = articleServices.get(store);
    if (!a) articleServices.set(store, (a = new ArticleService(store, opts.articles)));
    return a;
  };

  const identify = async (req: IncomingMessage): Promise<Caller | null> => {
    const token = bearer(req);
    if (!token) return null;
    if (single) {
      const device = single.device(token);
      return device ? { store: single, name: device.name } : null;
    }
    const who = accounts!.identify(token);
    if (!who) return null;
    return { store: await accounts!.store(who.user.id), name: `${who.user.username}/${who.session.name}`, user: who.user, sessionId: who.session.id };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // The path exactly as sent: URL parsing would quietly resolve "../",
    // and file paths must be checked as written (E18).
    const rawPath = (req.url ?? "/").split("?")[0] ?? "/";
    const path = rawPath.startsWith("/api/files/") ? rawPath : url.pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS).end();
      return;
    }
    if (path === "/api/info" && req.method === "GET") {
      // With this device's key: its vault's id and revision (sync needs them).
      const caller = await identify(req);
      const base = caller
        ? { serverId: caller.store.serverId, latest: caller.store.latestRev() }
        : { serverId: accounts ? accounts.serverId : single!.serverId, latest: accounts ? 0 : single!.latestRev() };
      return send(res, 200, {
        app: "appreader-sync",
        version: accounts ? 2 : 1,
        ...base,
        accounts: !!accounts,
        ...(accounts ? { needsSetup: accounts.needsSetup() } : {}),
        ...(caller?.user ? { user: publicUser(caller.user) } : {}),
      });
    }

    if (path === "/api/devices" || path.startsWith("/api/devices/")) {
      return send(res, 410, { error: "accounts", message: "This sync server now uses accounts. Update AppReader, then sign in." });
    }

    if (accounts && req.method === "POST" && (path === "/api/auth/signup" || path === "/api/auth/login" || path === "/api/auth/reset")) {
      const body = await readJson(req);
      const address = clientAddress(req);
      const done =
        path === "/api/auth/signup"
          ? await accounts.signUp({ invite: body.invite, username: body.username, password: body.password, device: body.device }, address)
          : path === "/api/auth/login"
            ? await accounts.signIn({ username: body.username, password: body.password, device: body.device }, address)
            : await accounts.resetPassword({ username: body.username, code: body.code, password: body.password, device: body.device }, address);
      log(`${path.slice("/api/auth/".length)}: ${done.user.username}`);
      return send(res, path === "/api/auth/signup" ? 201 : 200, { token: done.token, user: publicUser(done.user) });
    }

    // Everything else: a signed-in device (E12).
    const caller = await identify(req);
    if (!caller) return send(res, 401, { error: "unauthorized", message: accounts ? "Signed out: sign in again." : "Unknown or revoked device key." });
    const store = caller.store;

    if (accounts && caller.user && caller.sessionId) {
      const user = caller.user;
      if (path === "/api/auth/logout" && req.method === "POST") {
        accounts.endSession(user.id, caller.sessionId);
        return send(res, 200, { signedOut: true });
      }
      if (path === "/api/me" && req.method === "GET") {
        return send(res, 200, { user: publicUser(user), sessions: accounts.sessions(user.id).map((x) => ({ ...x, current: x.id === caller.sessionId })) });
      }
      if (path.startsWith("/api/me/sessions/") && req.method === "DELETE") {
        const ok = accounts.endSession(user.id, decodeURIComponent(path.slice("/api/me/sessions/".length)));
        return ok ? send(res, 200, { signedOut: true }) : send(res, 404, { error: "not_found", message: "No such device." });
      }
      if (path === "/api/me/password" && req.method === "POST") {
        const body = await readJson(req);
        await accounts.changePassword(user.id, caller.sessionId, body.current, body.password);
        return send(res, 200, { changed: true });
      }
      if (path.startsWith("/api/admin/")) {
        if (!user.admin) return send(res, 403, { error: "forbidden", message: "Only the server's admins can do that." });
        const rest = path.slice("/api/admin/".length);
        if (rest === "users" && req.method === "GET") {
          return send(res, 200, { users: accounts.listUsers().map((u) => ({ ...publicUser(u), disabled: u.disabled, claimed: u.claimed, created: u.created, devices: u.devices, lastSeen: u.lastSeen })) });
        }
        if (rest === "invites" && req.method === "GET") return send(res, 200, { invites: accounts.listInvites() });
        if (rest === "invites" && req.method === "POST") {
          const body = await readJson(req);
          const invite = accounts.createInvite(user.id, { admin: body.admin === true, days: typeof body.days === "number" ? body.days : undefined });
          log(`invite made by ${user.username}${invite.admin ? " (admin)" : ""}`);
          return send(res, 201, invite);
        }
        if (rest.startsWith("invites/") && req.method === "DELETE") {
          const ok = accounts.cancelInvite(decodeURIComponent(rest.slice("invites/".length)));
          return ok ? send(res, 200, { cancelled: true }) : send(res, 404, { error: "not_found", message: "No such invite." });
        }
        const m = /^users\/([^/]+)\/(reset|disable)$/.exec(rest);
        if (m && req.method === "POST") {
          const id = decodeURIComponent(m[1]!);
          if (m[2] === "reset") {
            const reset = accounts.createResetCode(id);
            return reset ? send(res, 201, reset) : send(res, 404, { error: "not_found", message: "No such user." });
          }
          const body = await readJson(req);
          if (id === user.id) return send(res, 400, { error: "self", message: "You can't turn off your own account." });
          const ok = accounts.setDisabled(id, body.disabled !== false);
          return ok ? send(res, 200, { disabled: body.disabled !== false }) : send(res, 404, { error: "not_found", message: "No such user." });
        }
        return send(res, 404, { error: "not_found", message: "Unknown endpoint." });
      }
    }

    if (path === "/api/changes" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? "500"), 1), 1000);
      if (!Number.isInteger(since) || since < 0) return send(res, 400, { error: "bad_since", message: "since must be a revision number." });
      return send(res, 200, store.changes(since, limit));
    }

    if (path === "/api/events" && req.method === "GET") {
      res.writeHead(200, { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Server-Id": store.serverId });
      res.write(`data: ${JSON.stringify({ latest: store.latestRev() })}\n\n`);
      streams.add(res);
      const off = store.onChange((rev) => res.write(`data: ${JSON.stringify({ latest: rev })}\n\n`));
      req.on("close", () => {
        off();
        streams.delete(res);
      });
      return;
    }

    if (path === "/api/articles") {
      try {
        if (req.method === "GET") {
          const found = await articlesFor(store).find(url.searchParams.get("url") ?? "");
          return send(res, 200, found ? { saved: true, id: found.id, title: found.title, notePath: found.notePath, source: found.source } : { saved: false });
        }
        if (req.method === "POST") {
          const length = Number(req.headers["content-length"] ?? NaN);
          const articles = articlesFor(store);
          if (Number.isFinite(length) && length > articles.maxPageBytes) throw new SyncError(413, "too_large", "That page is too large to save.");
          const body = await readJson(req, articles.maxPageBytes);
          if (typeof body.url !== "string") return send(res, 400, { error: "bad_url", message: "Send the page's url." });
          const saved = await articles.save({
            url: body.url,
            html: typeof body.html === "string" && body.html ? body.html : undefined,
            title: typeof body.title === "string" ? body.title : undefined,
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
          });
          if (!saved.duplicate) log(`article saved by ${caller.name}: ${saved.source}`);
          return send(res, saved.duplicate ? 200 : 201, { id: saved.id, title: saved.title, source: saved.source, notePath: saved.notePath, duplicate: saved.duplicate });
        }
      } catch (e) {
        const err = articleErrorStatus(e);
        if (!err) throw e;
        if (!req.complete) req.resume();
        return send(res, err.status, { error: err.code, message: err.message });
      }
      return send(res, 405, { error: "method_not_allowed" });
    }

    if (path.startsWith("/api/files/")) {
      let filePath: string;
      try {
        filePath = store.checkPath(decodeSyncPath(path.slice("/api/files/".length)));
      } catch (e) {
        if (e instanceof URIError) throw new SyncError(400, "bad_path", "Badly encoded path.");
        throw e;
      }
      if (req.method === "GET") {
        const { record, handle } = await store.openFile(filePath);
        try {
          res.writeHead(200, {
            ...CORS,
            "Content-Type": "application/octet-stream",
            "Content-Length": String(record.size),
            "Cache-Control": "no-store",
            "X-Rev": String(record.rev),
            "X-Content-Hash": record.hash,
            "X-Server-Id": store.serverId,
          });
          await pipeline(handle.createReadStream({ autoClose: false }), res);
        } finally {
          await handle.close();
        }
        return;
      }
      if (req.method === "PUT") {
        const baseRev = intHeader(req, "x-base-rev");
        const hash = String(req.headers["x-content-hash"] ?? "").toLowerCase();
        const length = Number(req.headers["content-length"] ?? NaN);
        if (Number.isFinite(length) && length > store.maxFileBytes) throw new SyncError(413, "too_large", `Files over ${Math.round(store.maxFileBytes / 1024 / 1024)} MB aren't synced.`);
        const record = await store.put(filePath, baseRev, hash, req);
        return send(res, 200, recordJson(record), { "X-Rev": String(record.rev) });
      }
      if (req.method === "DELETE") {
        const baseRev = intHeader(req, "x-base-rev");
        const record = await store.delete(filePath, baseRev);
        return send(res, 200, recordJson(record), { "X-Rev": String(record.rev) });
      }
      return send(res, 405, { error: "method_not_allowed" });
    }
    return send(res, 404, { error: "not_found", message: "Unknown endpoint." });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof SyncError) {
        // Drain an unread upload so the client sees the answer, not a reset.
        if (!req.complete) req.resume();
        const retry = (e as SyncError & { retryAfter?: number }).retryAfter;
        return send(res, e.status, { error: e.code, message: e.message, current: recordJson(e.current) }, retry ? { "Retry-After": String(retry) } : {});
      }
      log(`error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      send(res, 500, { error: "internal", message: "Server error." });
    });
  }) as Server & { stopBackground: () => void };

  // Changes made directly in the folder (E5), and keep-alives for event streams.
  const scanTimer = setInterval(() => {
    void (async () => {
      for (const store of accounts ? await accounts.openStores() : [single!]) {
        await store.scan().then(
          ({ changed }) => changed && log(`scan: ${changed} change(s) found on disk`),
          (e) => log(`scan failed: ${e}`),
        );
      }
    })();
  }, opts.scanIntervalMs ?? 60_000);
  const beat = setInterval(() => {
    for (const s of streams) s.write(": keep-alive\n\n");
  }, opts.heartbeatMs ?? 25_000);
  server.stopBackground = () => {
    clearInterval(scanTimer);
    clearInterval(beat);
    for (const s of streams) s.end();
    streams.clear();
  };
  server.on("close", () => server.stopBackground());
  return server;
}
