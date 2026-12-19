// A recording relay for end-to-end tests: passes every request on to a
// target server (streams included) and records who sent it. The Android
// test uses it to check the phone app talks to the sync server from the app
// itself, not through Android's web view.

import { createServer, request } from "node:http";

export async function startRelay(target, { host = "0.0.0.0", port = 0 } = {}) {
  const t = new URL(target);
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, path: req.url, userAgent: req.headers["user-agent"] ?? "", origin: req.headers.origin ?? "" });
    const out = request({ host: t.hostname, port: t.port, method: req.method, path: req.url, headers: { ...req.headers, host: t.host } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    out.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end());
    res.on("close", () => out.destroy());
    req.pipe(out);
  });
  await new Promise((r) => server.listen(port, host, r));
  return {
    port: server.address().port,
    seen,
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    }),
  };
}
