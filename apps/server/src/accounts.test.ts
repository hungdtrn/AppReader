// Accounts on the sync server, over real HTTP: invite-only sign-up, sign-in,
// one vault per user (nobody reaches another's), admins, and moving a server
// from before accounts over without breaking its devices.
import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSyncPath } from "@appreader/core/sync";
import { Accounts } from "./accounts";
import { createSyncServer } from "./server";
import { Store } from "./store";

const sha = (data: string) => createHash("sha256").update(data).digest("hex");

let dataDir: string;
let accounts: Accounts;
let server: ReturnType<typeof createSyncServer>;
let base: string;
let clock = Date.now();

async function start() {
  accounts = await Accounts.open({ dataDir, scryptN: 1024, now: () => clock });
  server = createSyncServer(accounts, { scanIntervalMs: 3_600_000 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop() {
  server.stopBackground();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await accounts.close();
}

async function call(path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...init.headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body, headers: res.headers };
}

const signUp = (invite: string, username: string, password = "correct horse", device = "Laptop") => call("/api/auth/signup", { body: { invite, username, password, device } });
const signIn = (username: string, password = "correct horse", device = "Phone") => call("/api/auth/login", { body: { username, password, device } });

async function put(token: string, path: string, content: string, baseRev = 0) {
  const res = await fetch(`${base}/api/files/${encodeSyncPath(path)}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "X-Base-Rev": String(baseRev), "X-Content-Hash": sha(content) },
    body: content,
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** An admin, made with the setup code. */
async function admin() {
  const code = accounts.setupCode()!;
  const r = await signUp(code, "ada");
  expect(r.status).toBe(201);
  return r.body.token as string;
}

async function invite(adminToken: string, body: unknown = {}) {
  const r = await call("/api/admin/invites", { token: adminToken, body });
  expect(r.status).toBe(201);
  return r.body.code as string;
}

beforeEach(async () => {
  clock = Date.now();
  dataDir = await mkdtemp(join(tmpdir(), "appreader-accounts-"));
  await start();
});

afterEach(async () => {
  await stop();
  await fsp.rm(dataDir, { recursive: true, force: true });
});

describe("setup and invites", () => {
  it("a new server needs setup; the setup code makes the first admin, once", async () => {
    expect((await call("/api/info")).body).toMatchObject({ app: "appreader-sync", accounts: true, needsSetup: true, version: 2 });
    const code = accounts.setupCode()!;
    expect(code).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    const r = await signUp(code.toUpperCase().replace(/-/g, " "), "ada"); // typed loosely
    expect(r.status).toBe(201);
    expect(r.body.user).toMatchObject({ username: "ada", admin: true });
    expect(r.body.token).toMatch(/^ar_s_/);
    expect((await signUp(code, "bob")).status).toBe(403); // used up
    expect(accounts.setupCode()).toBeNull();
    expect((await call("/api/info")).body.needsSetup).toBe(false);
    const info = (await call("/api/info", { token: r.body.token })).body;
    expect(info.user).toMatchObject({ username: "ada", admin: true });
  });

  it("nobody signs up without a valid invite; an invite works once and expires", async () => {
    const ada = await admin();
    expect((await signUp("", "bob")).body.error).toBe("bad_invite");
    expect((await signUp("aaaa-bbbb-cccc-dddd", "bob")).status).toBe(403);
    const code = await invite(ada, { days: 1 });
    const bob = await signUp(code, "bob");
    expect(bob.status).toBe(201);
    expect(bob.body.user).toMatchObject({ username: "bob", admin: false });
    expect((await signUp(code, "carol")).status).toBe(403);
    const late = await invite(ada, { days: 1 });
    clock += 25 * 60 * 60 * 1000;
    expect((await signUp(late, "carol")).status).toBe(403);
  });

  it("two people using one invite at the same moment: exactly one account is made", async () => {
    const ada = await admin();
    const code = await invite(ada);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => signUp(code, `user${i}`)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(accounts.listUsers()).toHaveLength(2);
  });

  it("usernames are unique (any case) and checked; passwords need 8 characters", async () => {
    const ada = await admin();
    expect((await signUp(await invite(ada), "ADA")).status).toBe(409);
    expect((await signUp(await invite(ada), "a b")).body.error).toBe("bad_username");
    expect((await signUp(await invite(ada), "x")).body.error).toBe("bad_username");
    expect((await signUp(await invite(ada), "bob", "short")).body.error).toBe("bad_password");
    // A refused sign-up doesn't use up the code.
    const code = await invite(ada);
    expect((await signUp(code, "bob", "short")).status).toBe(400);
    expect((await signUp(code, "bob")).status).toBe(201);
  });

  it("invite codes can be listed and cancelled by admins only; an admin invite makes an admin", async () => {
    const ada = await admin();
    const bob = (await signUp(await invite(ada), "bob")).body.token;
    expect((await call("/api/admin/invites", { token: bob, body: {} })).status).toBe(403);
    expect((await call("/api/admin/users", { token: bob })).status).toBe(403);
    const made = await call("/api/admin/invites", { token: ada, body: { admin: true } });
    const list = (await call("/api/admin/invites", { token: ada })).body.invites;
    expect(list.map((i: any) => i.id)).toContain(made.body.id);
    expect(JSON.stringify(list)).not.toContain(made.body.code); // codes are shown once
    const carol = await signUp(made.body.code, "carol");
    expect(carol.body.user.admin).toBe(true);
    const other = await call("/api/admin/invites", { token: ada, body: {} });
    expect((await call(`/api/admin/invites/${other.body.id}`, { method: "DELETE", token: ada })).status).toBe(200);
    expect((await signUp(other.body.code, "dan")).status).toBe(403);
  });
});

describe("signing in", () => {
  it("each device gets its own key; wrong passwords and unknown users get the same answer", async () => {
    const ada = await admin();
    const phone = await signIn("ada");
    expect(phone.status).toBe(200);
    expect(phone.body.token).not.toBe(ada);
    expect((await signIn("Ada")).status).toBe(200); // username in any case
    const wrong = await signIn("ada", "wrong password");
    const nobody = await signIn("nobody", "wrong password");
    expect(wrong.status).toBe(401);
    expect(nobody.status).toBe(401);
    expect(wrong.body.message).toBe(nobody.body.message);
    const me = (await call("/api/me", { token: phone.body.token })).body;
    expect(me.sessions.map((s: any) => s.name)).toEqual(["Laptop", "Phone", "Phone"]);
    expect(me.sessions.filter((s: any) => s.current)).toHaveLength(1);
    expect(JSON.stringify(me)).not.toContain(phone.body.token);
  });

  it("too many wrong passwords: that account waits 15 minutes, other accounts don't", async () => {
    const ada = await admin();
    await signUp(await invite(ada), "bob");
    for (let i = 0; i < 5; i++) expect((await signIn("ada", "nope nope")).status).toBe(401);
    const blocked = await signIn("ada");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await signIn("bob")).status).toBe(200);
    clock += 16 * 60 * 1000;
    expect((await signIn("ada")).status).toBe(200);
  });

  it("signing out, signing a device out and changing the password remove keys", async () => {
    const ada = await admin();
    const phone = (await signIn("ada")).body.token;
    const tablet = (await signIn("ada", undefined, "Tablet")).body.token;
    expect((await call("/api/auth/logout", { token: phone, body: {} })).status).toBe(200);
    expect((await call("/api/changes", { token: phone })).status).toBe(401);
    const sessions = (await call("/api/me", { token: ada })).body.sessions;
    const tab = sessions.find((s: any) => s.name === "Tablet");
    expect((await call(`/api/me/sessions/${tab.id}`, { method: "DELETE", token: ada })).status).toBe(200);
    expect((await call("/api/changes", { token: tablet })).status).toBe(401);
    const other = (await signIn("ada")).body.token;
    expect((await call("/api/me/password", { token: ada, body: { current: "wrong", password: "new password 1" } })).status).toBe(403);
    expect((await call("/api/me/password", { token: ada, body: { current: "correct horse", password: "new password 1" } })).status).toBe(200);
    expect((await call("/api/changes", { token: other })).status).toBe(401); // other devices signed out
    expect((await call("/api/changes", { token: ada })).status).toBe(200); // this one kept
    expect((await signIn("ada")).status).toBe(401);
    expect((await signIn("ada", "new password 1")).status).toBe(200);
  });

  it("a forgotten password: an admin's reset code sets a new one once and signs out every device", async () => {
    const ada = await admin();
    const bobKey = (await signUp(await invite(ada), "bob")).body.token;
    const bobId = (await call("/api/me", { token: bobKey })).body.user.id;
    expect((await call(`/api/admin/users/${bobId}/reset`, { token: bobKey, body: {} })).status).toBe(403);
    const reset = await call(`/api/admin/users/${bobId}/reset`, { token: ada, body: {} });
    expect(reset.status).toBe(201);
    const r = (code: string, username = "bob") => call("/api/auth/reset", { body: { username, code, password: "brand new pass", device: "Laptop" } });
    expect((await r(reset.body.code, "ada")).status).toBe(403); // someone else's code
    expect((await r("aaaa-bbbb-cccc-dddd")).status).toBe(403);
    const done = await r(reset.body.code);
    expect(done.status).toBe(200);
    expect((await call("/api/changes", { token: bobKey })).status).toBe(401);
    expect((await call("/api/changes", { token: done.body.token })).status).toBe(200);
    expect((await r(reset.body.code)).status).toBe(403); // once
    expect((await signIn("bob", "brand new pass")).status).toBe(200);
  });

  it("a turned-off account is signed out and can't sign in; an admin can't turn themselves off", async () => {
    const ada = await admin();
    const bob = (await signUp(await invite(ada), "bob")).body.token;
    const users = (await call("/api/admin/users", { token: ada })).body.users;
    const bobId = users.find((u: any) => u.username === "bob").id;
    const adaId = users.find((u: any) => u.username === "ada").id;
    expect((await call(`/api/admin/users/${adaId}/disable`, { token: ada, body: { disabled: true } })).status).toBe(400);
    expect((await call(`/api/admin/users/${bobId}/disable`, { token: ada, body: { disabled: true } })).status).toBe(200);
    expect((await call("/api/changes", { token: bob })).status).toBe(401);
    expect((await signIn("bob")).status).toBe(403);
    await call(`/api/admin/users/${bobId}/disable`, { token: ada, body: { disabled: false } });
    expect((await signIn("bob")).status).toBe(200);
  });
});

describe("each user has their own vault", () => {
  it("files, changes, events and articles of one user never reach another", async () => {
    const ada = await admin();
    const bob = (await signUp(await invite(ada), "bob")).body.token;
    expect((await put(ada, "notes/Secret.md", "ada's secret")).status).toBe(200);
    expect((await put(bob, "notes/Secret.md", "bob's note")).status).toBe(200); // same path, no clash: separate vaults
    const adaChanges = (await call("/api/changes?since=0", { token: ada })).body;
    const bobChanges = (await call("/api/changes?since=0", { token: bob })).body;
    expect(adaChanges.changes.map((c: any) => c.hash)).toEqual([sha("ada's secret")]);
    expect(bobChanges.changes.map((c: any) => c.hash)).toEqual([sha("bob's note")]);
    expect(adaChanges.serverId).not.toBe(bobChanges.serverId);
    expect((await call(`/api/files/${encodeSyncPath("notes/Secret.md")}`, { token: bob })).body).toBe("bob's note");
    // Paths can't climb into another user's folder.
    expect((await call(`/api/files/..%2F..%2F`, { token: bob })).status).toBeGreaterThanOrEqual(400);
    expect((await call("/api/files/../../users", { token: bob })).status).toBeGreaterThanOrEqual(400);
    // On disk, each in its own folder.
    const users = accounts.listUsers();
    for (const u of users) {
      const text = await fsp.readFile(join(dataDir, "users", u.id, "vault/notes/Secret.md"), "utf8");
      expect(text).toBe(u.username === "ada" ? "ada's secret" : "bob's note");
    }
    // /api/info with a key tells that user's vault.
    expect((await call("/api/info", { token: bob })).body).toMatchObject({ serverId: bobChanges.serverId, latest: 1, user: { username: "bob" } });
  });

  it("the event stream only tells a user about their own changes", async () => {
    const ada = await admin();
    const bob = (await signUp(await invite(ada), "bob")).body.token;
    const ctl = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: { Authorization: `Bearer ${bob}` }, signal: ctl.signal });
    const reader = res.body!.getReader();
    const seen: string[] = [];
    const reading = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          seen.push(new TextDecoder().decode(value));
        }
      } catch {}
    })();
    await new Promise((r) => setTimeout(r, 100));
    await put(ada, "a.md", "a");
    await put(ada, "b.md", "b");
    await new Promise((r) => setTimeout(r, 200));
    expect(seen.join("")).not.toContain('"latest":1');
    await put(bob, "mine.md", "m");
    await new Promise((r) => setTimeout(r, 200));
    expect(seen.join("")).toContain('"latest":1');
    ctl.abort();
    await reading;
  });

  it("no key, a made-up key or another server's key reaches nothing", async () => {
    await admin();
    for (const t of [undefined, "nope", "ar_s_madeup", "ar_admin_x"]) {
      expect((await call("/api/changes", { token: t })).status).toBe(401);
      expect((await call("/api/me", { token: t })).status).toBe(401);
    }
    expect((await call("/api/info")).body).not.toHaveProperty("user");
  });
});

describe("a server from before accounts", () => {
  async function oldServer() {
    await stop();
    await fsp.rm(dataDir, { recursive: true, force: true });
    await fsp.mkdir(dataDir, { recursive: true });
    const store = await Store.open({ dataDir });
    const adminKey = store.ensureAdminKey()!;
    const device = store.addDevice("Old laptop");
    store.close();
    // A file as the old server had it.
    const s2 = await Store.open({ dataDir });
    const serverId = s2.serverId;
    s2.close();
    await fsp.mkdir(join(dataDir, "vault/notes"), { recursive: true });
    await fsp.writeFile(join(dataDir, "vault/notes/Kept.md"), "kept");
    const s3 = await Store.open({ dataDir }); // records the file
    s3.close();
    await start();
    return { adminKey, device, serverId };
  }

  it("moves the vault to the first account: old device keys keep syncing the same vault", async () => {
    const { device, serverId } = await oldServer();
    await expect(fsp.stat(join(dataDir, "vault"))).rejects.toThrow();
    const info = (await call("/api/info", { token: device.token })).body;
    expect(info.serverId).toBe(serverId); // same vault: devices don't start over
    const changes = (await call("/api/changes?since=0", { token: device.token })).body;
    expect(changes.changes.map((c: any) => c.path)).toEqual(["notes/Kept.md"]);
    expect((await call("/api/info")).body.needsSetup).toBe(true);
  });

  it("the old admin key claims that account (once); the vault and devices stay", async () => {
    const { adminKey, device } = await oldServer();
    const claimed = await signUp(adminKey, "hung");
    expect(claimed.status).toBe(201);
    expect(claimed.body.user).toMatchObject({ username: "hung", admin: true });
    expect((await call("/api/changes?since=0", { token: claimed.body.token })).body.changes.map((c: any) => c.path)).toEqual(["notes/Kept.md"]);
    expect((await call("/api/changes", { token: device.token })).status).toBe(200);
    expect((await call("/api/me", { token: claimed.body.token })).body.sessions.map((s: any) => s.name).sort()).toEqual(["Laptop", "Old laptop"]);
    expect((await signUp(adminKey, "someone")).status).toBe(403);
    expect(accounts.listUsers()).toHaveLength(1);
    expect((await call("/api/info")).body.needsSetup).toBe(false);
  });

  it("moving over happens once, and survives restarts", async () => {
    const { device } = await oldServer();
    await stop();
    await start();
    expect(accounts.listUsers()).toHaveLength(1);
    expect((await call("/api/changes", { token: device.token })).status).toBe(200);
  });
});
