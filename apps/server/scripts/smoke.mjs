// Starts the built server (dist/server.mjs) the way Docker does, signs up
// with the setup code, saves a page, and downloads it: catches bundling problems that the
// unit tests (which run the sources) can't see.
//   pnpm build && pnpm smoke
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "appreader-smoke-"));
const port = 20000 + Math.floor(Math.random() * 20000);
const server = spawn(process.execPath, [new URL("../dist/server.mjs", import.meta.url).pathname], {
  env: { ...process.env, DATA_DIR: dir, PORT: String(port), HOST: "127.0.0.1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let out = "";
server.stdout.on("data", (d) => (out += d));
server.stderr.on("data", (d) => (out += d));
const fail = async (msg) => {
  console.error(`smoke test failed: ${msg}\n--- server output ---\n${out}`);
  server.kill();
  await rm(dir, { recursive: true, force: true });
  process.exit(1);
};
const base = `http://127.0.0.1:${port}`;
const deadline = Date.now() + 15_000;
for (;;) {
  if (server.exitCode !== null) await fail(`the server exited (${server.exitCode})`);
  try {
    if ((await fetch(`${base}/api/info`)).ok) break;
  } catch {}
  if (Date.now() > deadline) await fail("the server didn't start");
  await new Promise((r) => setTimeout(r, 200));
}
const setup = /Setup code: (\S+)/.exec(out)?.[1];
if (!setup) await fail("no setup code printed");
const signup = await fetch(`${base}/api/auth/signup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invite: setup, username: "smoke", password: "smoke test pw", device: "smoke" }) });
const dev = await signup.json();
if (signup.status !== 201) await fail(`signing up answered ${signup.status}: ${JSON.stringify(dev)}`);
// The maintenance commands work next to the running server.
const { execFileSync } = await import("node:child_process");
const cli = (...args) => execFileSync(process.execPath, [new URL("../dist/server.mjs", import.meta.url).pathname, ...args], { env: { ...process.env, DATA_DIR: dir } }).toString();
if (!/Invite code: \S+/.test(cli("invite"))) await fail("the invite command printed no code");
if (!/smoke \(admin\)/.test(cli("users"))) await fail("the users command doesn't list the admin");
const para = Array.from({ length: 10 }, (_, i) => `<p>Paragraph ${i}: a map leaves things out so you can see what matters.</p>`).join("");
const res = await fetch(`${base}/api/articles`, {
  method: "POST",
  headers: { Authorization: `Bearer ${dev.token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://example.org/smoke", html: `<html><head><title>Smoke</title></head><body><article><h1>Smoke</h1>${para}</article></body></html>` }),
});
const saved = await res.json();
if (res.status !== 201) await fail(`saving a page answered ${res.status}: ${JSON.stringify(saved)}`);
const file = await fetch(`${base}/api/files/${saved.source.split("/").map(encodeURIComponent).join("/")}`, { headers: { Authorization: `Bearer ${dev.token}` } });
if (!(await file.text()).includes("Paragraph 9")) await fail("the saved page doesn't download");
server.kill();
await rm(dir, { recursive: true, force: true });
console.log("smoke test passed: the built server starts, signs up, saves and serves a page");
