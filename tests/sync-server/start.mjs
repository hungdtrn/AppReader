// Starts the real AppReader sync server (apps/server/dist/server.mjs, built
// with `pnpm --filter @appreader/server build`) for end-to-end tests, in a
// fresh data folder, and makes its first (admin) account with the setup code.
// Returns its address, that account (username, password, key), the account's
// vault folder on the server, and invite() for more accounts.

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(here, "../../apps/server/dist/server.mjs");

export async function startSyncServer({ host = "127.0.0.1", port = 0 } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "appreader-sync-e2e-"));
  // Port 0 can't be read back from the child: pick a free one ourselves.
  if (!port) {
    const { createServer } = await import("node:net");
    port = await new Promise((r) => {
      const s = createServer().listen(0, host, () => {
        const p = s.address().port;
        s.close(() => r(p));
      });
    });
  }
  const child = spawn(process.execPath, ["--no-warnings", SERVER], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), HOST: host, SCAN_SECONDS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const setupCode = await new Promise((resolveKey, reject) => {
    const t = setTimeout(() => reject(new Error(`sync server didn't start:\n${out}`)), 15_000);
    const check = () => {
      const key = /Setup code: (\S+)/.exec(out)?.[1];
      if (key && /listening on/.test(out)) {
        clearTimeout(t);
        resolveKey(key);
      }
    };
    child.stdout.on("data", check);
    child.on("exit", (code) => reject(new Error(`sync server exited (${code}):\n${out}`)));
  });
  const url = `http://${host}:${port}`;
  const username = "tester";
  const password = "tester password";
  const res = await fetch(`${url}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invite: setupCode, username, password, device: "Test runner" }),
  });
  const signed = await res.json();
  if (res.status !== 201) throw new Error(`couldn't make the test account: ${JSON.stringify(signed)}`);
  const api = (path, init = {}) =>
    fetch(`${url}${path}`, { ...init, headers: { Authorization: `Bearer ${signed.token}`, "Content-Type": "application/json", ...init.headers } }).then((r) => r.json());
  await api("/api/changes"); // opens the account's vault folder on the server
  return {
    url,
    username,
    password,
    /** The test runner's own key for the account (an admin). */
    token: signed.token,
    api,
    /** A new invite code. */
    invite: async () => (await api("/api/admin/invites", { method: "POST", body: "{}" })).code,
    dataDir,
    vaultDir: join(dataDir, "users", signed.user.id, "vault"),
    log: () => out,
    async stop() {
      child.kill("SIGTERM");
      await new Promise((r) => (child.exitCode !== null ? r() : child.on("exit", r)));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
