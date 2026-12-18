// A stand-in AI server for end-to-end tests. It speaks just enough of the
// Anthropic Messages API (POST /v1/messages, streamed) and of the OpenAI
// chat completions API (POST /v1/chat/completions, streamed) for the app's
// Ask box, and records every request so tests can check what was sent.
//
// Answers are predictable: they cite the first two sources the app sent.
// A question containing "PLEASE REFUSE" gets a refusal, and the API key
// "bad-key" gets a 401.
//
// With the web search tool in the request (Search internet), the answer
// searches, then cites two made-up pages. "PAUSE" in the question pauses the
// turn after the search starts (stop_reason "pause_turn"), as long searches
// do; "WEB ERROR" makes the search fail.
//
// A translation request (<translate to="Language">text</translate>, from Look
// up) is answered with "(Language) text".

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
      const translate = text.match(/<translate to="([^"]+)">\n([\s\S]*?)\n<\/translate>/);
      const answer = translate ? `(${translate[1]}) ${translate[2]}` : `You asked: ${question}. Maps leave things out ${cites[0] ?? ""}. Your notes say the same ${cites[1] ?? ""}.`.replace(/ \./g, ".");

      if (req.url?.startsWith("/v1/messages")) {
        if (req.headers["x-api-key"] === "bad-key" || req.headers.authorization === "Bearer bad-key") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
          return;
        }
        const refuse = question.includes("PLEASE REFUSE");
        const web = (json.tools ?? []).some((t) => t.name === "web_search");
        const resumed = json.messages?.at(-1)?.role === "assistant";
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
        send("message_start", {
          message: { id: "msg_mock", type: "message", role: "assistant", model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } },
        });
        // Each block: what content_block_start carries, then its deltas.
        const blocks = [];
        const textBlock = (t, citations = []) => ({
          start: { type: "text", text: "" },
          deltas: [...t.split(/(?<= )/).map((w) => ({ type: "text_delta", text: w })), ...citations.map((citation) => ({ type: "citations_delta", citation }))],
        });
        const pages = [
          { url: "https://maps.example.org/models", title: "Why every map is a model", cited_text: "A map leaves out most of the land it shows.", encrypted_index: "x1" },
          { url: "https://atlas.example.com/scale", title: "Scale and detail", cited_text: "The smaller the scale, the more is left out.", encrypted_index: "x2" },
        ];
        let stop = refuse ? "refusal" : "end_turn";
        if (web && !resumed) blocks.push({ start: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }, deltas: [{ type: "input_json_delta", partial_json: JSON.stringify({ query: question }) }] });
        if (web && question.includes("PAUSE") && !resumed) stop = "pause_turn";
        else if (web && question.includes("WEB ERROR")) {
          blocks.push({ start: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: { type: "web_search_tool_result_error", error_code: "unavailable" } }, deltas: [] });
          blocks.push(textBlock("I couldn't search the web just now."));
        } else if (web) {
          blocks.push({
            start: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: pages.map((p) => ({ type: "web_search_result", url: p.url, title: p.title, encrypted_content: "e", page_age: null })) },
            deltas: [],
          });
          blocks.push(textBlock(`You asked: ${question}. Your book says maps leave things out ${cites[0] ?? ""}.`.replace(/ \./g, ".")));
          blocks.push(textBlock(" On the web, a map leaves out most of the land.", [{ type: "web_search_result_location", ...pages[0] }, { type: "web_search_result_location", ...pages[1] }]));
          blocks.push(textBlock(" Smaller scales leave out more.", [{ type: "web_search_result_location", ...pages[1] }]));
        } else if (!refuse) blocks.push(textBlock(answer));
        else blocks.push(textBlock(""));
        const events = [];
        blocks.forEach((b, index) => {
          events.push(["content_block_start", { index, content_block: b.start }]);
          for (const delta of b.deltas) events.push(["content_block_delta", { index, delta }]);
          events.push(["content_block_stop", { index }]);
        });
        events.push(["message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: events.length } }]);
        events.push(["message_stop", {}]);
        let i = 0;
        const tick = setInterval(() => {
          if (i < events.length) {
            send(...events[i++]);
            return;
          }
          clearInterval(tick);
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
