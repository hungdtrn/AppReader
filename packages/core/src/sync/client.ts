// HTTP client for the AppReader sync server (apps/server). See docs/SYNC.md.

import { encodeSyncPath, sha256Hex } from "./paths";

export interface RemoteRecord {
  path: string;
  rev: number;
  hash: string;
  size: number;
  deleted: boolean;
}

export interface ServerInfo {
  serverId: string;
  latest: number;
}

export interface ChangesPage extends ServerInfo {
  changes: RemoteRecord[];
  more: boolean;
}

export interface Download {
  data: Uint8Array;
  rev: number;
  hash: string;
}

export type WriteResult =
  | { ok: true; record: RemoteRecord }
  /** Someone else changed the file first (409): `current` is what the server has now. */
  | { ok: false; reason: "conflict"; current: RemoteRecord | null }
  /** The server won't take this file: a name clashing in case (E16), too large (E23), a bad name (E18). */
  | { ok: false; reason: "refused"; code: string; message: string };

export type SyncFailure = "offline" | "auth" | "server" | "protocol";

/** A failure that stops the whole run. Nothing is treated as deleted. */
export class SyncTransportError extends Error {
  constructor(
    readonly kind: SyncFailure,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface SyncClientOptions {
  /** Server address, e.g. https://sync.example.com */
  url: string;
  /** This device's key from the server. */
  token: string;
  fetch?: typeof fetch;
}

export class SyncClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: SyncClientOptions) {
    this.base = opts.url.replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? ((...a) => fetch(...a));
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        ...init,
        cache: "no-store",
        headers: { Authorization: `Bearer ${this.opts.token}`, ...(init.headers as Record<string, string>) },
      });
    } catch (e) {
      throw unreachable(this.base, e);
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new SyncTransportError("auth", "The sync server doesn't accept this device's key. Add the device again.", res.status);
    }
    if (res.status >= 500) {
      await res.body?.cancel();
      throw new SyncTransportError("server", `The sync server had an error (${res.status}).`, res.status);
    }
    return res;
  }

  private async json<T>(res: Response): Promise<T> {
    try {
      return (await res.json()) as T;
    } catch {
      throw new SyncTransportError("protocol", "The sync server sent an answer that couldn't be read.", res.status);
    }
  }

  async info(): Promise<ServerInfo> {
    const res = await this.request("/api/info");
    const body = await this.json<{ app?: string; serverId?: string; latest?: number }>(res);
    if (!res.ok || body.app !== "appreader-sync" || typeof body.serverId !== "string" || typeof body.latest !== "number") {
      throw new SyncTransportError("protocol", "That address isn't an AppReader sync server.", res.status);
    }
    return { serverId: body.serverId, latest: body.latest };
  }

  /** Adds a device with the server's admin key; returns this device's own key. */
  static async addDevice(url: string, adminKey: string, name: string, doFetch: typeof fetch = (...a) => fetch(...a)): Promise<{ id: string; token: string }> {
    let res: Response;
    try {
      res = await doFetch(`${url.replace(/\/+$/, "")}/api/devices`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
    } catch (e) {
      throw unreachable(url, e);
    }
    if (res.status === 401) throw new SyncTransportError("auth", "The server doesn't accept that admin key.", 401);
    const body = (await res.json().catch(() => ({}))) as { id?: string; token?: string };
    if (!res.ok || !body.token || !body.id) throw new SyncTransportError("protocol", "That address isn't an AppReader sync server.", res.status);
    return { id: body.id, token: body.token };
  }

  /**
   * Listens for "something changed" from the server and calls `onLatest`
   * with the newest revision, until `signal` aborts or the connection drops
   * (then it resolves, or rejects on an error; reconnecting is up to you).
   */
  async watch(onLatest: (latest: number) => void, signal: AbortSignal): Promise<void> {
    const res = await this.request("/api/events", { signal });
    if (!res.ok || !res.body) throw new SyncTransportError("protocol", "The sync server's change stream isn't available.", res.status);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const event = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          for (const line of event.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
              const latest = (JSON.parse(line.slice(5)) as { latest?: unknown }).latest;
              if (typeof latest === "number") onLatest(latest);
            } catch {
              // Not ours: ignore.
            }
          }
        }
      }
    } catch (e) {
      if (signal.aborted) return;
      throw new SyncTransportError("offline", `Lost the sync server's change stream (${e instanceof Error ? e.message : String(e)}).`);
    } finally {
      reader.releaseLock();
    }
  }

  async changes(since: number, limit = 500): Promise<ChangesPage> {
    const res = await this.request(`/api/changes?since=${since}&limit=${limit}`);
    const body = await this.json<ChangesPage>(res);
    if (!res.ok || !Array.isArray(body.changes)) throw new SyncTransportError("protocol", "Bad change list from the sync server.", res.status);
    return body;
  }

  /** Downloads a file; null if it's gone. The content is checked against its hash. */
  async get(path: string): Promise<Download | null> {
    const res = await this.request(`/api/files/${encodeSyncPath(path)}`);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) throw new SyncTransportError("protocol", `Download of ${path} failed (${res.status}).`, res.status);
    const rev = Number(res.headers.get("X-Rev"));
    const hash = res.headers.get("X-Content-Hash") ?? "";
    let data: Uint8Array;
    try {
      data = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      throw new SyncTransportError("offline", `Download of ${path} was cut off (${e instanceof Error ? e.message : String(e)}).`);
    }
    if (!Number.isInteger(rev) || (await sha256Hex(data)) !== hash) {
      throw new SyncTransportError("offline", `Download of ${path} was incomplete.`);
    }
    return { data, rev, hash };
  }

  async put(path: string, baseRev: number, data: Uint8Array, hash: string): Promise<WriteResult> {
    const res = await this.request(`/api/files/${encodeSyncPath(path)}`, {
      method: "PUT",
      headers: { "X-Base-Rev": String(baseRev), "X-Content-Hash": hash, "Content-Type": "application/octet-stream" },
      body: data as BodyInit,
    });
    return this.writeResult(res, path);
  }

  async delete(path: string, baseRev: number): Promise<WriteResult> {
    const res = await this.request(`/api/files/${encodeSyncPath(path)}`, { method: "DELETE", headers: { "X-Base-Rev": String(baseRev) } });
    if (res.status === 404) {
      await res.body?.cancel();
      return { ok: false, reason: "conflict", current: null };
    }
    return this.writeResult(res, path);
  }

  private async writeResult(res: Response, path: string): Promise<WriteResult> {
    const body = await this.json<RemoteRecord & { error?: string; message?: string; current?: RemoteRecord | null }>(res);
    if (res.ok) return { ok: true, record: body };
    if (res.status === 409 && body.error === "conflict") return { ok: false, reason: "conflict", current: body.current ?? null };
    if (res.status === 409 || res.status === 413 || res.status === 400) {
      return { ok: false, reason: "refused", code: body.error ?? String(res.status), message: body.message ?? `The server refused ${path}.` };
    }
    throw new SyncTransportError("protocol", `Upload of ${path} failed (${res.status}).`, res.status);
  }
}

/** "Can't reach…" with what to check, instead of the browser's bare "Failed to fetch". */
function unreachable(url: string, e: unknown): SyncTransportError {
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  const why = e instanceof Error ? e.message : String(e);
  return new SyncTransportError(
    "offline",
    `Can't reach the sync server at ${host} (${why}). Check that it's running and that this device is on the same network; opening ${url.replace(/\/+$/, "")}/api/info in a browser on this device should show "appreader-sync".`,
  );
}
