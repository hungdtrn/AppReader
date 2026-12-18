// A stand-in for Wiktionary's REST API in end-to-end tests:
// GET /api/rest_v1/page/definition/<word> answers like
// https://en.wiktionary.org/api/rest_v1/page/definition/<word>, with
// entries grouped by language code. Unknown words get a 404, as there.
// Definitions hold HTML (a link, and a script that must never run).

import { createServer } from "node:http";

const ENTRIES = {
  "bản đồ": {
    vi: [
      {
        partOfSpeech: "Noun",
        language: "Vietnamese",
        definitions: [{ definition: 'a <a href="/wiki/map">map</a><script>window.__dictScript = true</script>', examples: ["<i>bản đồ</i> Việt Nam"] }],
      },
    ],
  },
  territory: {
    en: [
      {
        partOfSpeech: "Noun",
        language: "English",
        definitions: [
          { definition: "A large tract of land; a region." },
          { definition: "The area under the control of a <b>state</b>." },
          { definition: "" },
        ],
      },
    ],
    fr: [{ partOfSpeech: "Noun", language: "French", definitions: [{ definition: "(not this one)" }] }],
  },
};

export async function startFakeDictionary(port = 0) {
  const lookups = [];
  const server = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const m = req.url?.match(/^\/api\/rest_v1\/page\/definition\/([^?]+)/);
    const word = m ? decodeURIComponent(m[1]).replace(/_/g, " ") : null; // titles use _ for spaces
    if (word) lookups.push(word);
    const entry = word && (ENTRIES[word] ?? ENTRIES[word.toLowerCase()]);
    if (!entry) {
      res.writeHead(404, { "Content-Type": "application/problem+json" }).end(JSON.stringify({ title: "Not found." }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(entry));
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, lookups, close: () => new Promise((r) => server.close(r)) };
}
