// HTTP API of the sync server. See docs/SYNC.md.
//
//   GET    /api/info                     server id and latest revision (no key needed)
//   GET    /api/changes?since=N&limit=M  files changed after revision N
//   GET    /api/files/<path>             download (headers: X-Rev, X-Content-Hash)
//   PUT    /api/files/<path>             upload (X-Base-Rev, X-Content-Hash)
//   DELETE /api/files/<path>             delete (X-Base-Rev)
//   GET    /api/events                   a stream of "rev: N" lines when something changes
//   GET/POST /api/devices, DELETE /api/devices/<id>   admin key only
//   POST   /api/articles                 save a web page ({ url, html?, title?, tags? })
//   GET    /api/articles?url=…           is this page saved?
//
// Device requests carry "Authorization: Bearer <device token>".

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { decodeSyncPath } from "@appreader/core/sync/paths";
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
  "Access-Control-Expose-Headers": "X-Rev, X-Content-Hash, X-Server-Id",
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

export function createSyncServer(store: Store, opts: ServerOptions = {}): Server & { stopBackground: () => void } {
  const log = opts.log ?? (() => {});
  const streams = new Set<ServerResponse>();
  const articles = new ArticleService(store, opts.articles);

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
      return send(res, 200, { app: "appreader-sync", version: 1, serverId: store.serverId, latest: store.latestRev() });
    }

    // Devices: admin key only.
    if (path === "/api/devices" || path.startsWith("/api/devices/")) {
      const key = bearer(req);
      if (!key || !store.isAdmin(key)) return send(res, 401, { error: "unauthorized", message: "This needs the server's admin key." });
      if (path === "/api/devices" && req.method === "GET") return send(res, 200, { devices: store.listDevices() });
      if (path === "/api/devices" && req.method === "POST") {
        const body = await readJson(req);
        const name = typeof body.name === "string" ? body.name : "Device";
        const device = store.addDevice(name);
        log(`device added: ${device.name} (${device.id})`);
        return send(res, 201, device);
      }
      const id = path.slice("/api/devices/".length);
      if (req.method === "DELETE" && id) {
        const ok = store.revokeDevice(decodeURIComponent(id));
        if (ok) log(`device revoked: ${id}`);
        return ok ? send(res, 200, { revoked: true }) : send(res, 404, { error: "not_found", message: "No such device." });
      }
      return send(res, 405, { error: "method_not_allowed" });
    }

    // Everything else: a device token (E12).
    const token = bearer(req);
    const device = token ? store.device(token) : null;
    if (!device) return send(res, 401, { error: "unauthorized", message: "Unknown or revoked device key." });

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
          const found = await articles.find(url.searchParams.get("url") ?? "");
          return send(res, 200, found ? { saved: true, id: found.id, title: found.title, notePath: found.notePath, source: found.source } : { saved: false });
        }
        if (req.method === "POST") {
          const length = Number(req.headers["content-length"] ?? NaN);
          if (Number.isFinite(length) && length > articles.maxPageBytes) throw new SyncError(413, "too_large", "That page is too large to save.");
          const body = await readJson(req, articles.maxPageBytes);
          if (typeof body.url !== "string") return send(res, 400, { error: "bad_url", message: "Send the page's url." });
          const saved = await articles.save({
            url: body.url,
            html: typeof body.html === "string" && body.html ? body.html : undefined,
            title: typeof body.title === "string" ? body.title : undefined,
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
          });
          if (!saved.duplicate) log(`article saved by ${device.name}: ${saved.source}`);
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
        return send(res, e.status, { error: e.code, message: e.message, current: recordJson(e.current) });
      }
      log(`error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      send(res, 500, { error: "internal", message: "Server error." });
    });
  }) as Server & { stopBackground: () => void };

  // Changes made directly in the folder (E5), and keep-alives for event streams.
  const scanTimer = setInterval(() => {
    store.scan().then(
      ({ changed }) => changed && log(`scan: ${changed} change(s) found on disk`),
      (e) => log(`scan failed: ${e}`),
    );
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
