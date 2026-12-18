// Sync engine tests: several simulated devices (in-memory vaults) syncing
// through the real server over HTTP. Case numbers (E1…) are from docs/SYNC.md.
import * as fsp from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryFS } from "@appreader/core";
import { SyncClient, SyncEngine, type SyncResult } from "@appreader/core/sync";
import { createSyncServer } from "./server";
import { Store } from "./store";

let dataDir: string;
let store: Store;
let server: ReturnType<typeof createSyncServer>;
let url: string;

async function start(dir = dataDir) {
  store = await Store.open({ dataDir: dir });
  server = createSyncServer(store, { scanIntervalMs: 3_600_000 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop() {
  server.stopBackground();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "appreader-sync-"));
  await start();
});

afterEach(async () => {
  await stop();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

type FetchHook = (input: string, init: RequestInit | undefined, next: () => Promise<Response>) => Promise<Response>;

class Device {
  fs = new MemoryFS();
  engine: SyncEngine;
  token: string;
  requests: { method: string; url: string }[] = [];
  hook: FetchHook | null = null;

  constructor(
    readonly name: string,
    token?: string,
  ) {
    this.token = token ?? store.addDevice(name).token;
    this.engine = this.makeEngine();
  }

  makeEngine(opts: ConstructorParameters<typeof SyncEngine>[2] = {}) {
    const doFetch = (async (input: string, init?: RequestInit) => {
      this.requests.push({ method: init?.method ?? "GET", url: input });
      const next = () => fetch(input.replace(/^http:\/\/[^/]+/, url), init);
      return this.hook ? this.hook(input, init, next) : next();
    }) as typeof fetch;
    const client = new SyncClient({ url, token: this.token, fetch: doFetch });
    this.engine = new SyncEngine(this.fs, client, { now: () => new Date(2026, 11, 18, 9, 5), ...opts });
    return this.engine;
  }

  async write(path: string, text: string) {
    const dir = path.split("/").slice(0, -1).join("/");
    if (dir) await this.fs.mkdir(dir);
    await this.fs.writeText(path, text);
  }

  read(path: string) {
    return this.fs.readText(path);
  }

  async sync(opts?: { confirmDeletions?: boolean }): Promise<SyncResult> {
    return this.engine.sync(opts);
  }

  /** Everything synced, as path → text. */
  async files(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const walk = async (dir: string) => {
      for (const e of await this.fs.list(dir)) {
        const p = dir ? `${dir}/${e.name}` : e.name;
        if (e.name.startsWith(".")) continue;
        if (e.kind === "directory") await walk(p);
        else out[p] = await this.fs.readText(p);
      }
    };
    await walk("");
    return out;
  }
}

async function serverFiles(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const root = join(dataDir, "vault");
  const walk = async (dir: string) => {
    for (const e of await fsp.readdir(join(root, dir), { withFileTypes: true })) {
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(p);
      else out[p] = await fsp.readFile(join(root, p), "utf8");
    }
  };
  await walk("");
  return out;
}

const ok = (r: SyncResult) => {
  expect(r.error).toBeUndefined();
  expect(r.status).toBe("done");
  return r;
};

/** Syncs every device a few rounds, until nothing changes. */
async function settle(...devices: Device[]) {
  for (let round = 0; round < 4; round++) for (const d of devices) ok(await d.sync());
}

describe("basic sync", () => {
  it("a note written on one device appears on another, and edits and deletes follow", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("notes/Idea.md", "first\n");
    expect(ok(await a.sync()).pushed).toBe(1);
    expect(ok(await b.sync()).pulled).toBe(1);
    expect(await b.read("notes/Idea.md")).toBe("first\n");

    await b.write("notes/Idea.md", "first\nsecond\n");
    await b.sync();
    await a.sync();
    expect(await a.read("notes/Idea.md")).toBe("first\nsecond\n");

    await a.fs.remove("notes/Idea.md");
    ok(await a.sync());
    ok(await b.sync());
    expect(await b.fs.exists("notes/Idea.md")).toBe(false);
    expect(await serverFiles()).toEqual({});
  });

  it("a second run with no changes sends nothing", async () => {
    const a = new Device("A");
    await a.write("notes/x.md", "x");
    await a.sync();
    a.requests = [];
    const r = ok(await a.sync());
    expect(r.pushed + r.pulled).toBe(0);
    expect(a.requests.map((q) => q.method)).toEqual(["GET", "GET"]); // info + changes
  });

  it("binary files (books) sync byte for byte", async () => {
    const a = new Device("A");
    const b = new Device("B");
    const bytes = new Uint8Array(300_000).map((_, i) => (i * 7) % 256);
    await a.fs.mkdir("documents");
    await a.fs.writeBinary("documents/Book.epub", bytes);
    await a.sync();
    await b.sync();
    expect(await b.fs.readBinary("documents/Book.epub")).toEqual(bytes);
  });

  it("doesn't sync .appreader/, hidden files or temporary files, and reports names it can't sync", async () => {
    const a = new Device("A");
    await a.write(".appreader/vault.json", "{}");
    await a.write(".obsidian/app.json", "{}");
    await a.write("notes/.DS_Store", "x");
    await a.write("notes/draft.md.tmp", "x");
    await a.write("notes/bad:name.md", "x");
    await a.write("notes/ok.md", "ok");
    const r = ok(await a.sync());
    expect(await serverFiles()).toEqual({ "notes/ok.md": "ok" });
    expect(r.skipped.map((s) => s.path)).toEqual(["notes/bad:name.md"]);
  });
});

describe("conflicts and merging", () => {
  it("E1: both devices edit different lines of the same note at the same time: merged", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("n.md", "one\ntwo\nthree\n");
    await a.sync();
    await b.sync();
    await a.write("n.md", "ONE\ntwo\nthree\n");
    await b.write("n.md", "one\ntwo\nTHREE\n");
    const [ra, rb] = await Promise.all([a.sync(), b.sync()]);
    ok(ra);
    ok(rb);
    await settle(a, b);
    expect(await a.read("n.md")).toBe("ONE\ntwo\nTHREE\n");
    expect(await b.read("n.md")).toBe("ONE\ntwo\nTHREE\n");
    expect(Object.keys(await a.files())).toEqual(["n.md"]);
  });

  it("same line changed on both: the server's version keeps the name, the other becomes a conflict copy", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("n.md", "line\n");
    await settle(a, b);
    await a.write("n.md", "from A\n");
    await b.write("n.md", "from B\n");
    ok(await a.sync());
    const r = ok(await b.sync());
    expect(r.conflicts).toEqual(["n (conflict 2026-12-18 0905).md"]);
    await settle(a, b);
    const files = await a.files();
    expect(files).toEqual({ "n.md": "from A\n", "n (conflict 2026-12-18 0905).md": "from B\n" });
    expect(await b.files()).toEqual(files);
  });

  it("a book edited on both sides becomes a conflict copy with its extension", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.fs.mkdir("documents");
    await a.fs.writeBinary("documents/B.pdf", new Uint8Array([1]));
    await settle(a, b);
    await a.fs.writeBinary("documents/B.pdf", new Uint8Array([2]));
    await b.fs.writeBinary("documents/B.pdf", new Uint8Array([3]));
    await settle(a, b);
    expect(await b.fs.readBinary("documents/B.pdf")).toEqual(new Uint8Array([2]));
    expect(await b.fs.readBinary("documents/B (conflict 2026-12-18 0905).pdf")).toEqual(new Uint8Array([3]));
  });

  it("E20: reading position saved on two devices: the latest read wins, no conflict copy", async () => {
    const a = new Device("A");
    const b = new Device("B");
    const note = (pos: string, at: string) => `---\ntitle: Book\nposition: ${pos}\nprogress: 0.2\nread_at: ${at}\n---\n\n# Book\n`;
    await a.write("books/Book.md", note("p1", "2026-12-01T00:00:00.000Z"));
    await settle(a, b);
    await a.write("books/Book.md", note("pA", "2026-12-02T00:00:00.000Z"));
    await b.write("books/Book.md", note("pB", "2026-12-03T00:00:00.000Z"));
    await settle(a, b);
    expect(await a.read("books/Book.md")).toBe(note("pB", "2026-12-03T00:00:00.000Z"));
    expect(Object.keys(await a.files())).toEqual(["books/Book.md"]);
  });

  it("E8: edited here, deleted on the other device: the edit wins (both orders)", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("n.md", "v1");
    await settle(a, b);
    // Deleted on A first, then B syncs its edit.
    await a.fs.remove("n.md");
    await b.write("n.md", "v2 from B");
    ok(await a.sync());
    ok(await b.sync());
    await settle(a, b);
    expect(await a.read("n.md")).toBe("v2 from B");
    // Now B's edit reaches the server first, then A's delete arrives.
    await a.write("n.md", "v3 from A");
    await b.fs.remove("n.md");
    ok(await a.sync());
    ok(await b.sync());
    await settle(a, b);
    expect(await b.read("n.md")).toBe("v3 from A");
    expect(await serverFiles()).toEqual({ "n.md": "v3 from A" });
  });

  it("E9: deleted on both sides", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("n.md", "v1");
    await settle(a, b);
    await a.fs.remove("n.md");
    await b.fs.remove("n.md");
    await settle(a, b);
    expect(await a.files()).toEqual({});
    expect(await b.files()).toEqual({});
  });

  it("E10: the same new file on two devices: identical is one file, different notes become a conflict copy", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("same.md", "same");
    await b.write("same.md", "same");
    await a.write("diff.md", "A's");
    await b.write("diff.md", "B's");
    await settle(a, b);
    expect(await a.files()).toEqual({ "same.md": "same", "diff.md": "A's", "diff (conflict 2026-12-18 0905).md": "B's" });
    expect(await b.files()).toEqual(await a.files());
  });

  it("E19: a rename arrives as a delete and a new file; a rename that only changes case works", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("notes/Old.md", "text");
    await settle(a, b);
    await a.write("notes/New.md", "text");
    await a.fs.remove("notes/Old.md");
    await settle(a, b);
    expect(await b.files()).toEqual({ "notes/New.md": "text" });
    await a.write("notes/new.md", "text");
    await a.fs.remove("notes/New.md");
    await settle(a, b);
    expect(await b.files()).toEqual({ "notes/new.md": "text" });
  });

  it("E16: a name clashing in case with another device's file is reported, not lost", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("Note.md", "A");
    ok(await a.sync());
    await b.write("note.md", "B");
    const r = ok(await b.sync());
    expect(r.skipped.map((s) => s.path)).toEqual(["note.md"]);
    expect(await b.read("note.md")).toBe("B");
    expect(await b.read("Note.md")).toBe("A");
  });
});

describe("races and failures", () => {
  it("E6: a note edited here while sync is downloading the server's version is merged, not overwritten", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("n.md", "one\ntwo\nthree\n");
    await settle(a, b);
    await a.write("n.md", "ONE\ntwo\nthree\n");
    ok(await a.sync());
    let edited = false;
    b.hook = async (input, init, next) => {
      if (!edited && input.includes("/api/files/n.md") && (init?.method ?? "GET") === "GET") {
        edited = true;
        await b.write("n.md", "one\ntwo\nthree\nfour (typed during sync)\n");
      }
      return next();
    };
    ok(await b.sync());
    expect(edited).toBe(true);
    b.hook = null;
    await settle(a, b);
    expect(await b.read("n.md")).toBe("ONE\ntwo\nthree\nfour (typed during sync)\n");
    expect(await a.read("n.md")).toBe("ONE\ntwo\nthree\nfour (typed during sync)\n");
  });

  it("E6: a note edited here just before sync deletes it is kept", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("n.md", "v1");
    await settle(a, b);
    await a.fs.remove("n.md");
    ok(await a.sync());
    // B edits right after its scan, while the change list is on its way.
    b.hook = async (input, _init, next) => {
      if (input.includes("/api/changes")) await b.write("n.md", "v2 typed during sync");
      return next();
    };
    ok(await b.sync());
    b.hook = null;
    await settle(a, b);
    expect(await a.read("n.md")).toBe("v2 typed during sync");
  });

  it("E7: two syncs started at once on one device never overlap, and the second runs after the first", async () => {
    const a = new Device("A");
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    a.makeEngine({
      lock: async (fn) => {
        active++;
        runs++;
        maxActive = Math.max(maxActive, active);
        try {
          return await fn();
        } finally {
          active--;
        }
      },
    });
    await a.write("n.md", "x");
    const results = await Promise.all([a.sync(), a.sync(), a.sync()]);
    results.forEach(ok);
    expect(maxActive).toBe(1);
    expect(runs).toBe(2);
    expect(await serverFiles()).toEqual({ "n.md": "x" });
  });

  it("E7: two devices sharing one vault in two tabs, guarded by a shared lock, don't duplicate uploads", async () => {
    const a = new Device("A");
    let chain = Promise.resolve();
    const shared = <T>(fn: () => Promise<T>) => {
      const p = chain.then(fn);
      chain = p.then(
        () => {},
        () => {},
      );
      return p;
    };
    const tab1 = a.makeEngine({ lock: shared });
    const tab2 = new SyncEngine(a.fs, new SyncClient({ url, token: a.token }), { lock: shared });
    await a.write("n.md", "x");
    const [r1, r2] = await Promise.all([tab1.sync(), tab2.sync()]);
    expect(r1.pushed + r2.pushed).toBe(1);
    expect(store.latestRev()).toBe(1);
  });

  it("E11: the network drops mid-run: nothing is lost or deleted, and the next run finishes", async () => {
    const a = new Device("A");
    const b = new Device("B");
    for (let i = 0; i < 10; i++) await a.write(`notes/${i}.md`, `note ${i}`);
    let count = 0;
    a.hook = async (_input, _init, next) => {
      if (++count === 6) throw new TypeError("network down");
      return next();
    };
    const r = await a.sync();
    expect(r.status).toBe("failed");
    expect(r.error?.kind).toBe("offline");
    a.hook = null;
    ok(await a.sync());
    // B loses the connection while downloading.
    count = 0;
    b.hook = async (_input, _init, next) => {
      if (++count === 5) throw new TypeError("network down");
      return next();
    };
    expect((await b.sync()).status).toBe("failed");
    b.hook = null;
    await settle(a, b);
    expect(Object.keys(await b.files())).toHaveLength(10);
    expect(Object.keys(await serverFiles())).toHaveLength(10);
  });

  it("E11: a download cut off mid-way is detected and retried, never saved half-written", async () => {
    const a = new Device("A");
    const b = new Device("B");
    await a.write("n.md", "the whole note");
    await a.sync();
    b.hook = async (input, init, next) => {
      const res = await next();
      if (input.includes("/api/files/")) return new Response("the wh", { status: 200, headers: res.headers });
      return res;
    };
    const r = await b.sync();
    expect(r.status).toBe("failed");
    expect(await b.fs.exists("n.md")).toBe(false);
    b.hook = null;
    ok(await b.sync());
    expect(await b.read("n.md")).toBe("the whole note");
  });

  it("E12: a revoked device stops with an auth error and doesn't keep asking", async () => {
    const a = new Device("A");
    await a.write("n.md", "x");
    ok(await a.sync());
    const id = store.listDevices().find((d) => d.name === "A")!.id;
    store.revokeDevice(id);
    a.requests = [];
    await a.write("n.md", "y");
    const r = await a.sync();
    expect(r.status).toBe("failed");
    expect(r.error?.kind).toBe("auth");
    expect(a.requests.map((q) => q.url.replace(/^.*\/api/, ""))).toEqual(["/info", "/changes?since=0&limit=500"]);
    expect(await a.read("n.md")).toBe("y");
  });

  it("E13: an emptied vault pauses instead of deleting everything on the server", async () => {
    const a = new Device("A");
    for (let i = 0; i < 6; i++) await a.write(`notes/${i}.md`, `n${i}`);
    ok(await a.sync());
    for (let i = 0; i < 6; i++) await a.fs.remove(`notes/${i}.md`);
    const r = await a.sync();
    expect(r.status).toBe("paused");
    expect(r.pause).toMatchObject({ reason: "local_deletions", count: 6 });
    expect(Object.keys(await serverFiles())).toHaveLength(6);
    // Confirmed: go ahead.
    ok(await a.sync({ confirmDeletions: true }));
    expect(await serverFiles()).toEqual({});
  });

  it("E13: a vault cleared together with its sync state (browser storage) gets everything back", async () => {
    const a = new Device("A");
    for (let i = 0; i < 6; i++) await a.write(`notes/${i}.md`, `n${i}`);
    ok(await a.sync());
    a.fs = new MemoryFS();
    a.makeEngine();
    ok(await a.sync());
    expect(Object.keys(await a.files())).toHaveLength(6);
  });

  it("E15: many deletions from another device pause until confirmed", async () => {
    const a = new Device("A");
    const b = new Device("B");
    for (let i = 0; i < 8; i++) await a.write(`notes/${i}.md`, `n${i}`);
    await settle(a, b);
    for (let i = 0; i < 8; i++) await a.fs.remove(`notes/${i}.md`);
    ok(await a.sync({ confirmDeletions: true }));
    const r = await b.sync();
    expect(r.status).toBe("paused");
    expect(r.pause).toMatchObject({ reason: "remote_deletions", count: 8 });
    expect(Object.keys(await b.files())).toHaveLength(8);
    ok(await b.sync({ confirmDeletions: true }));
    expect(await b.files()).toEqual({});
  });

  it("E14: a server restored from an old backup: content is compared, nothing is overwritten blindly", async () => {
    const a = new Device("A");
    await a.write("keep.md", "same everywhere");
    await a.write("n.md", "old");
    ok(await a.sync());
    const backup = await mkdtemp(join(tmpdir(), "appreader-backup-"));
    await fsp.cp(dataDir, backup, { recursive: true });
    await a.write("n.md", "newer, only on the device");
    await a.write("added.md", "added after the backup");
    ok(await a.sync());
    // The server dies and is restored from the backup.
    await stop();
    await fsp.rm(dataDir, { recursive: true, force: true });
    await fsp.cp(backup, dataDir, { recursive: true });
    await start();
    const r = ok(await a.sync());
    expect(r.conflicts).toEqual([]);
    expect(await a.files()).toEqual({ "keep.md": "same everywhere", "n.md": "newer, only on the device", "added.md": "added after the backup" });
    expect(await serverFiles()).toEqual(await a.files());
    await fsp.rm(backup, { recursive: true, force: true });
  });

  it("E14: a brand-new server (new id): devices compare by content and keep both versions where they differ", async () => {
    const a = new Device("A");
    await a.write("n.md", "device version");
    await a.write("same.md", "same");
    ok(await a.sync());
    await stop();
    const fresh = await mkdtemp(join(tmpdir(), "appreader-fresh-"));
    await fsp.mkdir(join(fresh, "vault"), { recursive: true });
    await fsp.writeFile(join(fresh, "vault", "n.md"), "server version");
    await fsp.writeFile(join(fresh, "vault", "same.md"), "same");
    await start(fresh);
    a.token = store.addDevice("A").token;
    a.makeEngine();
    const r = ok(await a.sync());
    expect(r.conflicts).toEqual(["n (conflict 2026-12-18 0905).md"]);
    expect(await a.files()).toEqual({ "n.md": "server version", "n (conflict 2026-12-18 0905).md": "device version", "same.md": "same" });
    await stop();
    await fsp.rm(fresh, { recursive: true, force: true });
    await start();
  });

  it("E22: a device that lost its sync state makes no conflict copies for files that match", async () => {
    const a = new Device("A");
    const b = new Device("B");
    for (let i = 0; i < 5; i++) await a.write(`n${i}.md`, `n${i}`);
    await settle(a, b);
    await b.engine.reset();
    const r = ok(await b.sync());
    expect(r.conflicts).toEqual([]);
    expect(r.pushed + r.pulled).toBe(0);
  });

  it("E5: a file edited directly in the server's folder reaches the devices", async () => {
    const a = new Device("A");
    await a.write("n.md", "v1");
    ok(await a.sync());
    await fsp.writeFile(join(dataDir, "vault", "n.md"), "edited on the server");
    await store.scan();
    ok(await a.sync());
    expect(await a.read("n.md")).toBe("edited on the server");
  });
});

describe("randomised races", () => {
  // SYNC_STRESS=200 runs 200 more seeds of each.
  const extra = Array.from({ length: Number(process.env.SYNC_STRESS ?? 0) }, (_, i) => 1000 + i);
  // A tiny seeded random generator, so a failure can be replayed.
  const rng = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  for (const seed of [1, 2, 3, 4, 5, ...extra]) {
    it(`seed ${seed}: three devices appending to shared notes while syncing at random: every line survives and all agree`, async () => {
      const rand = rng(seed);
      const devices = [new Device("A"), new Device("B"), new Device("C")];
      const names = ["notes/a.md", "notes/b.md", "notes/c.md", "books/Book.md"];
      const written: string[] = [];
      const pending: Promise<SyncResult>[] = [];
      for (let step = 0; step < 60; step++) {
        const d = devices[Math.floor(rand() * devices.length)]!;
        if (rand() < 0.6) {
          const path = names[Math.floor(rand() * names.length)]!;
          const line = `${d.name}-${step}`;
          written.push(line);
          const old = (await d.fs.exists(path)) ? await d.read(path) : "";
          // Insert at a random line, like typing somewhere in a note.
          const lines = old ? old.split("\n") : [];
          lines.splice(Math.floor(rand() * (lines.length + 1)), 0, line);
          await d.write(path, lines.join("\n"));
        } else {
          pending.push(d.sync());
          if (rand() < 0.5) await Promise.all(pending.splice(0));
        }
      }
      (await Promise.all(pending)).forEach(ok);
      await settle(...devices);
      const finals = await Promise.all(devices.map((d) => d.files()));
      expect(finals[1]).toEqual(finals[0]);
      expect(finals[2]).toEqual(finals[0]);
      expect(await serverFiles()).toEqual(finals[0]);
      const everything = Object.values(finals[0]!).join("\n").split("\n");
      for (const line of written) expect(everything).toContain(line);
    });
  }

  for (const seed of [11, 12, 13, ...extra]) {
    it(`seed ${seed}: creates, edits, deletes and renames from three devices end with every device matching the server`, async () => {
      const rand = rng(seed);
      const devices = [new Device("A"), new Device("B"), new Device("C")];
      const pending: Promise<SyncResult>[] = [];
      for (let step = 0; step < 80; step++) {
        const d = devices[Math.floor(rand() * devices.length)]!;
        const existing = Object.keys(await d.files());
        const pick = () => existing[Math.floor(rand() * existing.length)]!;
        const r = rand();
        if (r < 0.3 || existing.length === 0) await d.write(`f${Math.floor(rand() * 8)}.md`, `${d.name}${step}\n`);
        else if (r < 0.55) await d.write(pick(), `${await d.read(pick()).catch(() => "")}${d.name}${step}\n`);
        else if (r < 0.65) await d.fs.remove(pick());
        else if (r < 0.72) {
          const from = pick();
          const text = await d.read(from);
          await d.fs.remove(from);
          await d.write(`r${step}.md`, text);
        } else {
          pending.push(d.sync({ confirmDeletions: true }));
          if (rand() < 0.5) await Promise.all(pending.splice(0));
        }
      }
      (await Promise.all(pending)).forEach((x) => expect(x.status).not.toBe("failed"));
      for (let round = 0; round < 4; round++) for (const d of devices) expect((await d.sync({ confirmDeletions: true })).status).toBe("done");
      const finals = await Promise.all(devices.map((d) => d.files()));
      expect(finals[1]).toEqual(finals[0]);
      expect(finals[2]).toEqual(finals[0]);
      expect(await serverFiles()).toEqual(finals[0]);
    });
  }
});
