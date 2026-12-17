// A stand-in AI server for end-to-end tests. It speaks just enough of the
// Anthropic Messages API (POST /v1/messages, streamed) and of the OpenAI
// chat completions API (POST /v1/chat/completions, streamed) for the app's
// Ask box, and records every request so tests can check what was sent.
//
// Answers are predictable: they cite the first two sources the app sent.
// A question containing "PLEASE REFUSE" gets a refusal, and the API key
// "bad-key" gets a 401.

import { createServer } from "node:http";

export async function startMockAI(port = 0) {
  const requests = [];
  const server = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let json = {};
      try {
        json = JSON.parse(body || "{}");
      } catch {}
      requests.push({ path: req.url, headers: req.headers, body: json });
      const last = [...(json.messages ?? [])].reverse().find((m) => m.role === "user");
      const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((b) => b.text ?? "").join("");
      const question = text.match(/<question>\n([\s\S]*?)\n<\/question>/)?.[1] ?? text;
      const sources = [...text.matchAll(/<source n="(\d+)"/g)].map((m) => Number(m[1]));
      const cites = sources.slice(0, 2).map((n) => `[${n}]`);
      const answer = `You asked: ${question}. Maps leave things out ${cites[0] ?? ""}. Your notes say the same ${cites[1] ?? ""}.`.replace(/ \./g, ".");

      if (req.url?.startsWith("/v1/messages")) {
        if (req.headers["x-api-key"] === "bad-key" || req.headers.authorization === "Bearer bad-key") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
          return;
        }
        const refuse = question.includes("PLEASE REFUSE");
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
        send("message_start", {
          message: { id: "msg_mock", type: "message", role: "assistant", model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } },
        });
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        const words = refuse ? [] : answer.split(/(?<= )/);
        let i = 0;
        const tick = setInterval(() => {
          if (i < words.length) {
            send("content_block_delta", { index: 0, delta: { type: "text_delta", text: words[i++] } });
            return;
          }
          clearInterval(tick);
          send("content_block_stop", { index: 0 });
          send("message_delta", { delta: { stop_reason: refuse ? "refusal" : "end_turn", stop_sequence: null }, usage: { output_tokens: words.length } });
          send("message_stop", {});
          res.end();
        }, 15);
        return;
      }

      if (req.url?.startsWith("/v1/chat/completions")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const w of answer.split(/(?<= )/)) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: w } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, close: () => new Promise((r) => server.close(r)) };
}
