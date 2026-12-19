// HTTP client for the AppReader sync server (apps/server). See docs/SYNC.md.

import { encodeSyncPath, sha256Hex } from "./paths";

export interface RemoteRecord {
  path: string;
  rev: number;
  hash: string;
  size: number;
  deleted: boolean;
}

export interface AccountUser {
  id: string;
  username: string;
  admin: boolean;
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
  /**
   * Time limits, so a connection that died without anyone noticing (Wi-Fi
   * dropped, the phone slept, a router forgot it) fails instead of leaving
   * sync stuck forever. Tests shorten them.
   */
  timeouts?: Partial<SyncTimeouts>;
  /** Called as requests start and end, for a short diagnostic log. */
  onEvent?: (event: string) => void;
}

export interface SyncTimeouts {
  /** Every request, before any data counts. */
  baseMs: number;
  /** The slowest transfer speed allowed for uploads and downloads, in bytes a second. */
  minBytesPerSecond: number;
  /** The change stream: how long with nothing at all (the server says "keep-alive" every 25 s). */
  streamIdleMs: number;
}

const DEFAULT_TIMEOUTS: SyncTimeouts = { baseMs: 30_000, minBytesPerSecond: 32 * 1024, streamIdleMs: 70_000 };

export class SyncClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly limits: SyncTimeouts;

  constructor(private readonly opts: SyncClientOptions) {
    this.base = opts.url.replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? ((...a) => fetch(...a));
    this.limits = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
  }

  /** The time limit for a request moving `bytes` of data. */
  private limitFor(bytes = 0): number {
    return this.limits.baseMs + Math.ceil((bytes / this.limits.minBytesPerSecond) * 1000);
  }

  /**
   * Sends a request and hands the answer to `use`. The whole exchange,
   * reading the answer included, must finish within `limitMs`, or it's
   * cancelled and fails as "offline".
   */
  private async call<T>(path: string, init: RequestInit, limitMs: number, use: (res: Response) => Promise<T>): Promise<T> {
    const deadline = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      deadline.abort();
    }, limitMs);
    // Racing the deadline too: some fetch versions don't end a request when
    // it's cancelled, and a sync must never wait forever.
    let giveUp: (e: unknown) => void = () => {};
    const gaveUp = new Promise<never>((_, reject) => (giveUp = reject));
    deadline.signal.addEventListener("abort", () => giveUp(new Error("time limit")));
    const what = `${init.method ?? "GET"} ${path.split("?")[0]}`;
    this.opts.onEvent?.(`${what} …`);
    try {
      const work = (async () => use(await this.request(path, { ...init, signal: deadline.signal })))();
      work.catch(() => {}); // after giving up, a late failure is expected
      const out = await Promise.race([work, gaveUp]);
      this.opts.onEvent?.(`${what} ok`);
      return out;
    } catch (e) {
      this.opts.onEvent?.(`${what} ${timedOut ? "timed out" : `failed: ${e instanceof Error ? e.message : String(e)}`}`);
      if (timedOut) {
        throw new SyncTransportError("offline", `The sync server at ${hostOf(this.base)} stopped answering (no reply in ${Math.round(limitMs / 1000)} s).`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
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
      throw new SyncTransportError("auth", "This device was signed out of the sync server. Sign in again.", res.status);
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
    return this.call("/api/info", {}, this.limitFor(), async (res) => {
      const body = await this.json<{ app?: string; serverId?: string; latest?: number }>(res);
      if (!res.ok || body.app !== "appreader-sync" || typeof body.serverId !== "string" || typeof body.latest !== "number") {
        throw new SyncTransportError("protocol", "That address isn't an AppReader sync server.", res.status);
      }
      return { serverId: body.serverId, latest: body.latest };
    });
  }

  /**
   * Signs in to an account, creates one with an invite code, or sets a new
   * password with a reset code. Returns this device's own key and the user.
   * Throws a SyncTransportError whose message is the server's explanation.
   */
  static async account(
    url: string,
    action: "login" | "signup" | "reset",
    body: { username: string; password: string; device: string; invite?: string; code?: string },
    doFetch: typeof fetch = (...a) => fetch(...a),
    limitMs = DEFAULT_TIMEOUTS.baseMs,
  ): Promise<{ token: string; user: AccountUser }> {
    const base = url.replace(/\/+$/, "");
    let res: Response;
    try {
      res = await doFetch(`${base}/api/auth/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(limitMs),
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "TimeoutError") {
        throw new SyncTransportError("offline", `The sync server at ${hostOf(url)} didn't answer in ${Math.round(limitMs / 1000)} s.`);
      }
      throw unreachable(url, e);
    }
    const answer = (await res.json().catch(() => ({}))) as { token?: string; user?: AccountUser; message?: string };
    if (res.status === 404) throw new SyncTransportError("protocol", "That sync server has no accounts yet: update it to the latest version.", 404);
    if (res.status >= 500) throw new SyncTransportError("server", `The sync server had an error (${res.status}).`, res.status);
    if (!res.ok) throw new SyncTransportError("auth", answer.message ?? `The sync server refused (${res.status}).`, res.status);
    if (!answer.token || !answer.user) throw new SyncTransportError("protocol", "That address isn't an AppReader sync server.", res.status);
    return { token: answer.token, user: answer.user };
  }

  /** Signs this device out (its key stops working). Best effort. */
  async signOut(): Promise<void> {
    await this.call("/api/auth/logout", { method: "POST" }, this.limitFor(), async (res) => {
      await res.body?.cancel();
    }).catch(() => {});
  }

  /**
   * Listens for "something changed" from the server and calls `onLatest`
   * with the newest revision, until `signal` aborts or the connection drops
   * (then it resolves, or rejects on an error; reconnecting is up to you).
   */
  async watch(onLatest: (latest: number) => void, signal: AbortSignal): Promise<void> {
    // The stream is cancelled if nothing arrives for a while: the server
    // sends keep-alives, so silence means the connection quietly died.
    const stream = new AbortController();
    let idle = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        idle = true;
        stream.abort();
      }, this.limits.streamIdleMs);
    };
    const onAbort = () => stream.abort();
    signal.addEventListener("abort", onAbort);
    if (signal.aborted) stream.abort();
    arm();
    let reader: ReadableStreamDefaultReader<string> | undefined;
    try {
      const res = await this.request("/api/events", { signal: stream.signal });
      if (!res.ok || !res.body) throw new SyncTransportError("protocol", "The sync server's change stream isn't available.", res.status);
      reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      // Some fetch versions don't end a read when the request is cancelled.
      const r = reader;
      stream.signal.addEventListener("abort", () => void r.cancel().catch(() => {}));
      await this.readEvents(r, onLatest, arm);
      if (idle && !signal.aborted) throw new SyncTransportError("offline", "The sync server's change stream went quiet.");
    } catch (e) {
      if (signal.aborted) return;
      if (idle) throw new SyncTransportError("offline", "The sync server's change stream went quiet.");
      if (e instanceof SyncTransportError) throw e;
      throw new SyncTransportError("offline", `Lost the sync server's change stream (${e instanceof Error ? e.message : String(e)}).`);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      try {
        reader?.releaseLock();
      } catch {
        // already released
      }
    }
  }

  private async readEvents(reader: ReadableStreamDefaultReader<string>, onLatest: (latest: number) => void, alive: () => void): Promise<void> {
    let buffer = "";
    {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        alive();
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
    }
  }

  async changes(since: number, limit = 500): Promise<ChangesPage> {
    return this.call(`/api/changes?since=${since}&limit=${limit}`, {}, this.limitFor(limit * 300), async (res) => {
      const body = await this.json<ChangesPage>(res);
      if (!res.ok || !Array.isArray(body.changes)) throw new SyncTransportError("protocol", "Bad change list from the sync server.", res.status);
      return body;
    });
  }

  /** Downloads a file; null if it's gone. The content is checked against its hash. */
  async get(path: string, size = 0): Promise<Download | null> {
    return this.call(`/api/files/${encodeSyncPath(path)}`, {}, this.limitFor(size), (res) => this.readDownload(res, path));
  }

  private async readDownload(res: Response, path: string): Promise<Download | null> {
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
    const init: RequestInit = {
      method: "PUT",
      headers: { "X-Base-Rev": String(baseRev), "X-Content-Hash": hash, "Content-Type": "application/octet-stream" },
      body: data as BodyInit,
    };
    return this.call(`/api/files/${encodeSyncPath(path)}`, init, this.limitFor(data.byteLength), (res) => this.writeResult(res, path));
  }

  async delete(path: string, baseRev: number): Promise<WriteResult> {
    return this.call(`/api/files/${encodeSyncPath(path)}`, { method: "DELETE", headers: { "X-Base-Rev": String(baseRev) } }, this.limitFor(), async (res) => {
      if (res.status === 404) {
        await res.body?.cancel();
        return { ok: false, reason: "conflict", current: null } as WriteResult;
      }
      return this.writeResult(res, path);
    });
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
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function unreachable(url: string, e: unknown): SyncTransportError {
  const host = hostOf(url);
  const why = e instanceof Error ? e.message : String(e);
  return new SyncTransportError(
    "offline",
    `Can't reach the sync server at ${host} (${why}). Check that it's running and that this device is on the same network; opening ${url.replace(/\/+$/, "")}/api/info in a browser on this device should show "appreader-sync".`,
  );
}
