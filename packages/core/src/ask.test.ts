import { describe, expect, it } from "vitest";
import { answerForNote, appendDiscussion, buildAskMessage, MAX_SOURCES, numberSources, splitCitations } from "./ask";
import type { Chunk } from "./chunk";
import { MemoryFS } from "./memory-fs";
import type { SearchHit } from "./search";
import { Vault } from "./vault";

const hit = (chunk: Partial<Chunk> & { id: string }): SearchHit => ({
  chunk: { sourceId: chunk.id, kind: "book", title: "Book", text: "text", ...chunk } as Chunk,
  score: 1,
  matchedBy: ["keyword"],
});

const book = hit({ id: "d1#3", title: "Maps and Territories", section: "Chương 3", text: "Bản đồ không phải là lãnh thổ." });
const note = hit({ id: "notes/Map and territory.md#0", kind: "note", title: "Map and territory", text: "A map is a model.", notePath: "notes/Map and territory.md" });

describe("asking", () => {
  it("numbers sources, skipping repeats, up to the limit", () => {
    const many = Array.from({ length: 12 }, (_, i) => hit({ id: `c${i}` }));
    const sources = numberSources([book, book, note, ...many]);
    expect(sources.map((s) => s.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(sources[1]?.hit).toBe(note);
    expect(sources.length).toBe(MAX_SOURCES);
  });

  it("puts the selection, numbered sources and question into the message", () => {
    const msg = buildAskMessage("  Why? ", numberSources([book, note]), "the selected words");
    expect(msg).toBe(
      [
        "<selected_passage>\nthe selected words\n</selected_passage>",
        '<sources>\n<source n="1" title="Book passage — Maps and Territories, Chương 3">\nBản đồ không phải là lãnh thổ.\n</source>\n<source n="2" title="Their note — Map and territory">\nA map is a model.\n</source>\n</sources>',
        "<question>\nWhy?\n</question>",
      ].join("\n\n"),
    );
    expect(buildAskMessage("Hi", [])).toBe("<question>\nHi\n</question>");
  });

  it("splits an answer into text and known citations", () => {
    expect(splitCitations("A map [1] is not [2][9] it.", (n) => n <= 2)).toEqual([
      { type: "text", text: "A map " },
      { type: "cite", n: 1 },
      { type: "text", text: " is not " },
      { type: "cite", n: 2 },
      { type: "text", text: "[9] it." },
    ]);
  });

  it("turns citations into links and book references when saving", () => {
    expect(answerForNote("Maps simplify [1]. Your note agrees [2].", numberSources([book, note]))).toBe(
      "Maps simplify (Maps and Territories, Chương 3). Your note agrees [[Map and territory]].",
    );
  });
});

describe("discussion section", () => {
  const base = "---\nid: n_1\n---\n> quote\n\nMy thought.\n";

  it("creates the section, then appends to it", () => {
    let t = appendDiscussion(base, "Why?", "Because.\n\nSecond paragraph.", "2026-12-17");
    expect(t).toBe(`${base}\n## Discussion\n\n- **me** (2026-12-17): Why?\n- **ai** (2026-12-17): Because.\n\n  Second paragraph.\n`);
    t = appendDiscussion(t, "And?", "So.", "2026-12-18");
    expect(t.endsWith("  Second paragraph.\n- **me** (2026-12-18): And?\n- **ai** (2026-12-18): So.\n")).toBe(true);
  });

  it("appends inside the section when another section follows", () => {
    const t = appendDiscussion(`${base}\n## Discussion\n\n- **me** (d): old\n\n## Later\n\nx\n`, "Q", "A", "d");
    expect(t).toBe(`${base}\n## Discussion\n\n- **me** (d): old\n- **me** (d): Q\n- **ai** (d): A\n\n## Later\n\nx\n`);
  });

  it("is saved through the vault", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    const doc = await vault.importDocument("Maps.epub", new Uint8Array([1]));
    const h = await vault.createHighlight(doc, { quote: "the map", location: "epubcfi(/6/4!/4/2,/1:0,/1:5)", color: "yellow" });
    await vault.linkFromHighlight(h, "Other", true);
    await vault.saveDiscussion(h.notePath, "What is a map?", "A model.");
    const text = await fs.readText(h.notePath);
    expect(text).toMatch(/## Related\n\n- \[\[Other\]\]\n\n## Discussion\n\n- \*\*me\*\* \(\d{4}-\d\d-\d\d\): What is a map\?\n- \*\*ai\*\* \([^)]+\): A model\.\n$/);
    // Your thoughts and links are kept.
    const [again] = await vault.listHighlights(doc);
    expect(again?.related).toEqual(["Other"]);
  });
});

describe("web sources", () => {
  it("number after the book sources and save as Markdown links", async () => {
    const { webSource, answerForNote } = await import("./ask");
    const page = webSource(3, { url: "https://www.example.org/maps", title: "Maps [explained]", citedText: "A map is a model." });
    expect(page.n).toBe(3);
    expect(page.hit.chunk).toMatchObject({ kind: "web", title: "Maps [explained]", section: "example.org", text: "A map is a model.", location: "https://www.example.org/maps" });
    expect(answerForNote("Maps simplify [3].", [page])).toBe("Maps simplify [Maps explained](https://www.example.org/maps).");
    expect(webSource(1, { url: "https://x.dev/a", title: null, citedText: "" }).hit.chunk.title).toBe("x.dev");
  });
});

describe("citations after punctuation", () => {
  it("move before the full stop", async () => {
    const { splitCitations } = await import("./ask");
    const join = (t: string) => splitCitations(t).map((p) => (p.type === "text" ? p.text : `<${p.n}>`)).join("");
    expect(join("Maps leave out land. [3] [4] Smaller scales.")).toBe("Maps leave out land <3> <4>. Smaller scales.");
    expect(join("Done. [5]")).toBe("Done <5>.");
    expect(join("Maps leave things out [1].")).toBe("Maps leave things out <1>.");
  });
});
