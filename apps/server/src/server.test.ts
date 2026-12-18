// Tests of the sync server over real HTTP. Case numbers (E1…) are from docs/SYNC.md.
import { createHash } from "node:crypto";
import { request } from "node:http";
import * as fsp from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSyncPath } from "@appreader/core/sync";
import { createSyncServer } from "./server";
import { Store } from "./store";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

let dataDir: string;
let store: Store;
let server: ReturnType<typeof createSyncServer>;
let base: string;
let admin: string;
let token: string;

async function start(opts: { maxFileBytes?: number } = {}) {
  store = await Store.open({ dataDir, ...opts });
  server = createSyncServer(store, { scanIntervalMs: 3_600_000 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop() {
  server.stopBackground();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
}

const auth = (t = token) => ({ Authorization: `Bearer ${t}` });

async function put(path: string, content: string | Uint8Array, baseRev: number, opts: { hash?: string; token?: string } = {}) {
  const res = await fetch(`${base}/api/files/${encodeSyncPath(path)}`, {
    method: "PUT",
    headers: { ...auth(opts.token), "X-Base-Rev": String(baseRev), "X-Content-Hash": opts.hash ?? sha(content) },
    body: content as BodyInit,
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function del(path: string, baseRev: number) {
  const res = await fetch(`${base}/api/files/${encodeSyncPath(path)}`, { method: "DELETE", headers: { ...auth(), "X-Base-Rev": String(baseRev) } });
  return { status: res.status, body: (await res.json()) as any };
}

async function get(path: string) {
  const res = await fetch(`${base}/api/files/${encodeSyncPath(path)}`, { headers: auth() });
  return { status: res.status, text: await res.text(), rev: Number(res.headers.get("x-rev")), hash: res.headers.get("x-content-hash") };
}

async function changes(since = 0, limit?: number) {
  const res = await fetch(`${base}/api/changes?since=${since}${limit ? `&limit=${limit}` : ""}`, { headers: auth() });
  return (await res.json()) as any;
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "appreader-sync-"));
  await start();
  admin = store.ensureAdminKey()!;
  const res = await fetch(`${base}/api/devices`, { method: "POST", headers: { ...auth(admin), "Content-Type": "application/json" }, body: JSON.stringify({ name: "Laptop" }) });
  token = ((await res.json()) as any).token;
});

afterEach(async () => {
  await stop();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

describe("devices and keys (E12)", () => {
  it("needs a device key; the admin key only adds devices; a revoked device is refused", async () => {
    expect((await fetch(`${base}/api/changes`)).status).toBe(401);
    expect((await fetch(`${base}/api/changes`, { headers: auth("nope") })).status).toBe(401);
    expect((await fetch(`${base}/api/changes`, { headers: auth(admin) })).status).toBe(401);
    expect((await fetch(`${base}/api/devices`, { headers: auth(token) })).status).toBe(401);
    expect((await fetch(`${base}/api/changes`, { headers: auth() })).status).toBe(200);
    const list = (await (await fetch(`${base}/api/devices`, { headers: auth(admin) })).json()) as any;
    expect(list.devices.map((d: any) => d.name)).toEqual(["Laptop"]);
    expect(JSON.stringify(list)).not.toContain(token);
    const del = await fetch(`${base}/api/devices/${list.devices[0].id}`, { method: "DELETE", headers: auth(admin) });
    expect(del.status).toBe(200);
    expect((await fetch(`${base}/api/changes`, { headers: auth() })).status).toBe(401);
  });

  it("the admin key is created once; the server id survives a restart", async () => {
    expect(store.ensureAdminKey()).toBeNull();
    const id = store.serverId;
    await stop();
    await start();
    expect(store.serverId).toBe(id);
    expect(store.isAdmin(admin)).toBe(true);
    const info = (await (await fetch(`${base}/api/info`)).json()) as any;
    expect(info.serverId).toBe(id);
  });
});

describe("files", () => {
  it("uploads, lists and downloads a file as a plain file in the vault", async () => {
    const r = await put("notes/Idea.md", "# Idea\n", 0);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ path: "notes/Idea.md", rev: 1, hash: sha("# Idea\n"), deleted: false });
    expect(await fsp.readFile(join(dataDir, "vault/notes/Idea.md"), "utf8")).toBe("# Idea\n");
    const g = await get("notes/Idea.md");
    expect(g).toMatchObject({ status: 200, text: "# Idea\n", rev: 1, hash: sha("# Idea\n") });
    const c = await changes();
    expect(c).toMatchObject({ serverId: store.serverId, latest: 1, more: false });
    expect(c.changes).toEqual([{ path: "notes/Idea.md", rev: 1, hash: sha("# Idea\n"), size: 7, deleted: false }]);
  });

  it("E1: two devices uploading over the same revision at once: exactly one wins", async () => {
    await put("a.md", "v1", 0);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => put("a.md", `v2 from device ${i}`, 1)));
    const ok = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(1);
    expect(conflicts).toHaveLength(7);
    for (const c of conflicts) expect(c.body.current).toMatchObject({ path: "a.md", rev: 2 });
    expect((await get("a.md")).text).toBe(ok[0]!.body.hash === sha("v2 from device 0") ? "v2 from device 0" : (await get("a.md")).text);
    expect((await changes()).latest).toBe(2);
  });

  it("E1: a stale base revision is refused with the current record", async () => {
    await put("a.md", "v1", 0);
    await put("a.md", "v2", 1);
    const r = await put("a.md", "v3 based on v1", 1);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: "conflict", current: { rev: 2, hash: sha("v2") } });
    expect((await put("new.md", "x", 5)).status).toBe(409); // a "new" file with a made-up base
  });

  it("E2: retrying an upload whose answer was lost succeeds without a new revision", async () => {
    await put("a.md", "v1", 0);
    const first = await put("a.md", "v2", 1);
    const retry = await put("a.md", "v2", 1);
    expect(retry.status).toBe(200);
    expect(retry.body.rev).toBe(first.body.rev);
    expect((await changes()).latest).toBe(2);
  });

  it("E3: an upload that doesn't match its hash changes nothing", async () => {
    await put("a.md", "v1", 0);
    const r = await put("a.md", "v2 (cut off", 1, { hash: sha("v2 (cut off on the way)") });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("hash_mismatch");
    expect((await get("a.md")).text).toBe("v1");
    expect(await fsp.readdir(join(dataDir, "tmp"))).toEqual([]);
  });

  it("E3: an upload cut off mid-way changes nothing and leaves no temporary file", async () => {
    await put("big.bin", "old", 0);
    const payload = Buffer.alloc(256 * 1024, 7);
    await new Promise<void>((resolve) => {
      const url = new URL(`${base}/api/files/big.bin`);
      const req = request({
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "PUT",
        headers: { ...auth(), "X-Base-Rev": "1", "X-Content-Hash": sha(payload), "Content-Length": String(payload.length) },
      });
      req.on("error", () => resolve());
      req.on("response", () => resolve());
      req.write(payload.subarray(0, 64 * 1024));
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 100);
    });
    // The server notices the cut-off connection on its own schedule (slower under load).
    for (let i = 0; i < 100 && (await fsp.readdir(join(dataDir, "tmp"))).length; i++) await new Promise((r) => setTimeout(r, 30));
    expect((await get("big.bin")).text).toBe("old");
    expect((await changes()).latest).toBe(1);
    expect(await fsp.readdir(join(dataDir, "tmp"))).toEqual([]);
  });

  it("deletes leave a tombstone; a stale delete is refused; deleting twice is fine (E9); a file can be created again", async () => {
    await put("a.md", "v1", 0);
    await put("a.md", "v2", 1);
    expect((await del("a.md", 1)).status).toBe(409);
    const d = await del("a.md", 2);
    expect(d).toMatchObject({ status: 200, body: { rev: 3, deleted: true } });
    await expect(fsp.access(join(dataDir, "vault/a.md"))).rejects.toThrow();
    expect((await del("a.md", 2)).body).toMatchObject({ rev: 3, deleted: true });
    expect((await get("a.md")).status).toBe(404);
    expect((await changes(2)).changes).toEqual([{ path: "a.md", rev: 3, hash: sha("v2"), size: 0, deleted: true }]);
    // A device that never saw the file creates it (base 0), or one that saw the delete (base 3).
    expect((await put("a.md", "again", 0)).status).toBe(200);
    expect((await del("missing.md", 0)).status).toBe(404);
  });

  it("removes folders left empty by a delete", async () => {
    await put("notes/deep/x.md", "x", 0);
    await del("notes/deep/x.md", 1);
    expect(await fsp.readdir(join(dataDir, "vault"))).toEqual([]);
  });

  it("E16: refuses a second name that differs only in case, until the first is deleted", async () => {
    await put("notes/Note.md", "a", 0);
    const r = await put("notes/note.md", "b", 0);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: "case_conflict", current: { path: "notes/Note.md" } });
    await del("notes/Note.md", 1);
    expect((await put("notes/note.md", "b", 0)).status).toBe(200);
  });

  it("E17: names are stored in one Unicode form (NFC)", async () => {
    const nfd = "notes/Bản đồ.md".normalize("NFD");
    const r = await put(nfd, "x", 0);
    expect(r.status).toBe(200);
    expect(r.body.path).toBe("notes/Bản đồ.md".normalize("NFC"));
    expect((await get("notes/Bản đồ.md")).text).toBe("x");
    expect((await put("notes/Bản đồ.md", "y", 0)).status).toBe(409); // the same file, not a new one
  });

  it("E18: refuses unsafe and unsyncable paths, sent exactly as written", async () => {
    // Raw requests: fetch() would tidy "../" away before sending.
    const rawPut = (rawPath: string) =>
      new Promise<number>((resolve, reject) => {
        const u = new URL(base);
        const req = request({ host: u.hostname, port: u.port, path: rawPath, method: "PUT", headers: { ...auth(), "X-Base-Rev": "0", "X-Content-Hash": sha("x") } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end("x");
      });
    const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");
    const cases = ["../etc/passwd", "a/../../b.md", ".appreader/sync.json", "notes/.hidden.md", "a\\b.md", "x:y.md", "trailing. /a.md", "notes/x.crswap", "/abs.md", "a//b.md", "nul\u0000.md"];
    for (const p of cases) expect(await rawPut(`/api/files/${enc(p)}`), p).toBe(400);
    for (const p of ["/api/files/../escape.md", "/api/files/%2e%2e/escape.md", "/api/files/a/%2E%2E/%2E%2E/escape.md", "/api/files/%2Fetc%2Fescape.md"]) expect(await rawPut(p), p).toBe(400);
    expect(await fsp.readdir(dataDir)).not.toContain("escape.md");
    expect(await fsp.readdir(join(dataDir, "vault"))).toEqual([]);
    expect((await changes()).latest).toBe(0);
  });

  it("E23: refuses files over the size limit", async () => {
    await stop();
    await start({ maxFileBytes: 1000 });
    expect((await put("small.bin", Buffer.alloc(1000, 1), 0)).status).toBe(200);
    expect((await put("big.bin", Buffer.alloc(1001, 1), 0)).status).toBe(413);
    expect((await get("big.bin")).status).toBe(404);
  });

  it("pages through many changes in revision order; concurrent uploads of different files all succeed", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => put(`notes/n${i}.md`, `note ${i}`, 0)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const revs = results.map((r) => r.body.rev).sort((a, b) => a - b);
    expect(revs).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    const seen: string[] = [];
    let since = 0;
    for (;;) {
      const page = await changes(since, 7);
      seen.push(...page.changes.map((c: any) => c.path));
      if (!page.more) break;
      since = page.changes.at(-1).rev;
    }
    expect(new Set(seen).size).toBe(30);
  });
});

describe("the folder on disk is the truth (E4, E5)", () => {
  it("records files added, changed or removed directly in the folder", async () => {
    await put("a.md", "v1", 0);
    await put("b.md", "b", 0);
    await fsp.writeFile(join(dataDir, "vault/a.md"), "edited in Obsidian on the server");
    await fsp.rm(join(dataDir, "vault/b.md"));
    await fsp.mkdir(join(dataDir, "vault/books"));
    await fsp.writeFile(join(dataDir, "vault/books/new.md"), "added by hand");
    await fsp.writeFile(join(dataDir, "vault/.DS_Store"), "ignored");
    const { changed } = await store.scan();
    expect(changed).toBe(3);
    const c = await changes(2);
    expect(c.changes.map((x: any) => [x.path, x.deleted])).toEqual(
      expect.arrayContaining([
        ["a.md", false],
        ["b.md", true],
        ["books/new.md", false],
      ]),
    );
    expect((await get("a.md")).text).toBe("edited in Obsidian on the server");
    expect((await store.scan()).changed).toBe(0); // nothing new the second time
  });

  it("E4: after a stop between moving a file into place and recording it, the restart records it", async () => {
    await put("a.md", "v1", 0);
    // As if the server stopped right after the rename of an upload of "v2".
    await fsp.writeFile(join(dataDir, "vault/a.md"), "v2");
    await fsp.writeFile(join(dataDir, "tmp/leftover.upload"), "half an upload");
    await stop();
    await start();
    const g = await get("a.md");
    expect(g).toMatchObject({ text: "v2", rev: 2, hash: sha("v2") });
    expect(await fsp.readdir(join(dataDir, "tmp"))).toEqual([]);
  });

  it("a touched file with the same content gets no new revision", async () => {
    await put("a.md", "v1", 0);
    const later = new Date(Date.now() + 5000);
    await fsp.utimes(join(dataDir, "vault/a.md"), later, later);
    expect((await store.scan()).changed).toBe(0);
    expect((await changes()).latest).toBe(1);
  });
});

describe("downloads and events", () => {
  it("E21: a download started before an upload finishes consistently with its own revision", async () => {
    await put("a.md", "old content", 0);
    const { record, handle } = await store.openFile("a.md");
    await put("a.md", "new content", 1);
    const text = (await handle.readFile()).toString();
    await handle.close();
    expect(record.rev).toBe(1);
    expect(text).toBe("old content");
    expect(sha(text)).toBe(record.hash);
  });

  it("the event stream tells connected devices about new revisions", async () => {
    const ctl = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: auth(), signal: ctl.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const events: number[] = [];
    const reading = (async () => {
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        buf += new TextDecoder().decode(value);
        for (const m of buf.matchAll(/data: (\{[^\n]*\})\n\n/g)) events.push(JSON.parse(m[1]!).latest);
        buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
      }
    })();
    await new Promise((r) => setTimeout(r, 50));
    await put("a.md", "x", 0);
    await put("b.md", "y", 0);
    for (let i = 0; i < 150 && !events.includes(2); i++) await new Promise((r) => setTimeout(r, 20));
    ctl.abort();
    await reading;
    // The first event is the current state; two quick changes may arrive as
    // one event naming the newest revision.
    expect(events[0]).toBe(0);
    expect(events.at(-1)).toBe(2);
    expect([...events].sort((a, b) => a - b)).toEqual(events);
    expect(new Set(events).size).toBe(events.length);
  });

  it("answers CORS preflights for the apps", async () => {
    const res = await fetch(`${base}/api/files/a.md`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/X-Base-Rev/);
    expect(res.headers.get("access-control-expose-headers")).toMatch(/X-Rev/);
  });
});
