// Time limits in the sync client: a connection that dies without anyone
// noticing (Wi-Fi dropped, a phone slept, a router forgot it) must fail,
// not leave sync stuck on "Syncing…" forever. The phone test caught that:
// after its server came back, a request on a dead connection never ended.
import * as fsp from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryFS } from "@appreader/core";
import { SyncClient, SyncEngine, SyncTransportError, sha256Hex } from "@appreader/core/sync";
import { createSyncServer } from "./server";
import { Store } from "./store";

let dataDir: string;
let store: Store;
let server: ReturnType<typeof createSyncServer>;
let url: string;
const closers: (() => Promise<void>)[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "appreader-timeouts-"));
  store = await Store.open({ dataDir });
  server = createSyncServer(store, { scanIntervalMs: 3_600_000, heartbeatMs: 100 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  server.stopBackground();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

/** Takes connections and never answers: what a dead connection looks like from the app. */
async function blackHole(): Promise<string> {
  const sockets = new Set<Socket>();
  const s: TcpServer = createTcpServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.resume();
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  closers.push(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise((r) => s.close(r));
  });
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/** Answers with headers, then (after `sendBytes`) goes silent. */
async function stallAfterHeaders(headers: Record<string, string>, sendBytes = ""): Promise<string> {
  const s: HttpServer = createHttpServer((req, res) => {
    req.resume();
    res.writeHead(200, headers);
    if (sendBytes) res.write(sendBytes);
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  closers.push(async () => {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  });
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const quick = { baseMs: 400, minBytesPerSecond: 1024 * 1024, streamIdleMs: 500 };

async function failsOffline(p: Promise<unknown>, withinMs: number) {
  const t0 = Date.now();
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  const took = Date.now() - t0;
  expect(e).toBeInstanceOf(SyncTransportError);
  expect((e as SyncTransportError).kind).toBe("offline");
  expect(took).toBeLessThan(withinMs);
  return e as SyncTransportError;
}

describe("sync time limits", () => {
  it("T1 a server that never answers: the request fails as offline, in time", async () => {
    const client = new SyncClient({ url: await blackHole(), token: "x", timeouts: quick });
    const e = await failsOffline(client.info(), 3_000);
    expect(e.message).toMatch(/stopped answering/);
  });

  it("T2 a download that stalls halfway fails instead of hanging", async () => {
    const hole = await stallAfterHeaders({ "Content-Type": "application/octet-stream", "X-Rev": "1", "X-Content-Hash": "abc", "Content-Length": "1000" }, "partial");
    const client = new SyncClient({ url: hole, token: "x", timeouts: quick });
    await failsOffline(client.get("notes/a.md", 1000), 3_000);
  });

  it("T3 a change list that stalls halfway fails", async () => {
    const hole = await stallAfterHeaders({ "Content-Type": "application/json" }, '{"changes":[');
    const client = new SyncClient({ url: hole, token: "x", timeouts: quick });
    await failsOffline(client.changes(0), 3_000);
  });

  it("T4 an upload that gets no reply fails", async () => {
    const client = new SyncClient({ url: await blackHole(), token: "x", timeouts: quick });
    const data = new TextEncoder().encode("hello");
    await failsOffline(client.put("notes/a.md", 0, data, await sha256Hex(data)), 3_000);
  });

  it("T5 signing in to a server that never answers fails", async () => {
    await failsOffline(SyncClient.account(await blackHole(), "login", { username: "me", password: "x", device: "Phone" }, undefined, 400), 3_000);
  });

  it("T6 the limit grows with the amount of data, so big files on slow links aren't cut off", async () => {
    // 1 MB at no less than 1 MB/s: 1 s on top of the base limit. A server
    // that takes 1 s (longer than the base) to accept it still succeeds.
    const { token } = store.addDevice("Slow");
    const slow: typeof fetch = async (input, init) => {
      await new Promise((r) => setTimeout(r, 700));
      return fetch(input, init);
    };
    const client = new SyncClient({ url, token, fetch: slow, timeouts: quick });
    const data = new Uint8Array(1024 * 1024).fill(65);
    const r = await client.put("documents/big.bin", 0, data, await sha256Hex(data));
    expect(r.ok).toBe(true);
  });

  it("T7 the change stream: kept open while the server sends keep-alives, closed when it goes quiet", async () => {
    const { token } = store.addDevice("Watcher");
    const live = new SyncClient({ url, token, timeouts: quick });
    const abort = new AbortController();
    let ended: unknown = "still open";
    const watching = live.watch(() => {}, abort.signal).then(
      () => (ended = "ended"),
      (e) => (ended = e),
    );
    // Keep-alives every 100 ms: well past the 500 ms quiet limit, still open.
    await new Promise((r) => setTimeout(r, 1_500));
    expect(ended).toBe("still open");
    abort.abort();
    await watching;
    expect(ended).toBe("ended");

    const quiet = new SyncClient({ url: await stallAfterHeaders({ "Content-Type": "text/event-stream" }, ": hello\n\n"), token: "x", timeouts: quick });
    const e = await failsOffline(quiet.watch(() => {}, new AbortController().signal), 3_000);
    expect(e.message).toMatch(/went quiet/);
  });

  it("T9 a network layer that ignores cancelling (never answers, never fails) still can't hang a request", async () => {
    const deaf: typeof fetch = () => new Promise<Response>(() => {});
    const client = new SyncClient({ url, token: "x", fetch: deaf, timeouts: quick });
    const events: string[] = [];
    const logged = new SyncClient({ url, token: "x", fetch: deaf, timeouts: quick, onEvent: (e) => events.push(e) });
    await failsOffline(client.info(), 3_000);
    await failsOffline(logged.changes(0), 3_000);
    expect(events).toEqual(["GET /api/changes …", "GET /api/changes timed out"]);
  });

  it("T8 a stuck sync ends, and the next one works once the server answers again", async () => {
    // The phone case: requests go to a dead connection for a while, then the
    // server is reachable again. The run must end with "offline", and the
    // next run must sync.
    const { token } = store.addDevice("Phone");
    const hole = await blackHole();
    let dead = true;
    const viaNetwork: typeof fetch = (input, init) => {
      const target = String(input).replace(url, dead ? hole : url);
      return fetch(target, init);
    };
    const fs = new MemoryFS();
    await fs.mkdir("notes");
    await fs.writeText("notes/hello.md", "# Hello\n");
    const engine = new SyncEngine(fs, new SyncClient({ url, token, fetch: viaNetwork, timeouts: quick }));
    const t0 = Date.now();
    const first = await engine.sync();
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(first.status).toBe("failed");
    dead = false;
    const second = await engine.sync();
    expect(second.status).toBe("done");
    expect(new TextDecoder().decode(await fsp.readFile(join(dataDir, "vault", "notes/hello.md")))).toBe("# Hello\n");
  });
});
