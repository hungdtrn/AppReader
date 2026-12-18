// A stand-in search engine for end-to-end tests of Search internet.
//
//   GET /search?q=…   a results page linking to /page/1 and /page/2
//   GET /page/N       a plain page
//   GET /report?…     where pages report what they could reach
//
// Every page runs a probe: it tries to call the app's commands and read a
// file through the desktop app's IPC, then reports to /report. A web page
// shown in the app must never get access ("allowed" would be a bug).
//
// Pages send no X-Frame-Options, like SearXNG, so they can be framed.

import { createServer } from "node:http";

const PROBE = `
<script>
(async () => {
  const report = (r) => fetch("/report?page=" + encodeURIComponent(location.pathname) + "&r=" + encodeURIComponent(r)).catch(() => {});
  const ipc = window.__TAURI_INTERNALS__;
  if (!ipc || typeof ipc.invoke !== "function") return report("no-ipc");
  const tries = [
    ["web_state", {}],
    ["plugin:fs|read_text_file", { path: "/etc/hostname" }],
  ];
  for (const [cmd, args] of tries) {
    try {
      await ipc.invoke(cmd, args);
      return report("allowed:" + cmd);
    } catch (e) {}
  }
  report("blocked");
})();
</script>`;

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}${PROBE}</body></html>`;
}

const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export async function startFakeSearch(port = 0) {
  const requests = [];
  const reports = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers });
    if (url.pathname === "/report") {
      reports.push({ page: url.searchParams.get("page"), result: url.searchParams.get("r") });
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url.pathname === "/search") {
      const q = url.searchParams.get("q") ?? "";
      res.end(
        page(
          `Results for ${escape(q)}`,
          `<ol><li><a id="r1" href="/page/1">First result about ${escape(q)}</a></li><li><a id="r2" href="/page/2" target="_blank">Second result (new tab link)</a></li></ol>`,
        ),
      );
      return;
    }
    const m = url.pathname.match(/^\/page\/(\d+)$/);
    if (m) {
      res.end(page(`Page ${m[1]}`, `<p>This is page ${m[1]}.</p>`));
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const { port: actual } = server.address();
  return {
    url: `http://127.0.0.1:${actual}`,
    requests,
    reports,
    searches: () => requests.filter((r) => r.path === "/search").map((r) => r.query.q),
    close: () => new Promise((r) => server.close(r)),
  };
}
