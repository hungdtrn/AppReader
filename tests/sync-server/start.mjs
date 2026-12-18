// Starts the real AppReader sync server (apps/server/dist/server.mjs, built
// with `pnpm --filter @appreader/server build`) for end-to-end tests, in a
// fresh data folder. Returns its address, admin key and vault folder.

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
  const admin = await new Promise((resolveKey, reject) => {
    const t = setTimeout(() => reject(new Error(`sync server didn't start:\n${out}`)), 15_000);
    const check = () => {
      const key = /Admin key[^:]*: (ar_admin_\S+)/.exec(out)?.[1];
      if (key && /listening on/.test(out)) {
        clearTimeout(t);
        resolveKey(key);
      }
    };
    child.stdout.on("data", check);
    child.on("exit", (code) => reject(new Error(`sync server exited (${code}):\n${out}`)));
  });
  return {
    url: `http://${host}:${port}`,
    admin,
    dataDir,
    vaultDir: join(dataDir, "vault"),
    log: () => out,
    async stop() {
      child.kill("SIGTERM");
      await new Promise((r) => (child.exitCode !== null ? r() : child.on("exit", r)));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
