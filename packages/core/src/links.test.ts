import { describe, expect, it } from "vitest";
import { HashEmbedder } from "./hash-embedder";
import { Indexer } from "./indexer";
import { linkName, relatedLinks, setRelatedLink, wikiLinks } from "./links";
import { MemoryFS } from "./memory-fs";
import { Vault } from "./vault";

const note = `---
id: n_1
type: highlight
---
> the map is not the territory

My thought.
`;

describe("wiki links", () => {
  it("names a note by its file name", () => {
    expect(linkName("notes/2026-12-17 the map.md")).toBe("2026-12-17 the map");
  });

  it("finds [[links]], ignoring aliases, headings, embeds and repeats", () => {
    expect(wikiLinks("See [[A]], [[B|bee]], [[C#Part]], ![[Embedded]] and [[A]] again.")).toEqual(["A", "B", "C"]);
  });
});

describe("Related section", () => {
  it("adds the section at the end on the first link, then appends", () => {
    let t = setRelatedLink(note, "Ch2 – abstraction", true);
    expect(t).toBe(`${note}\n## Related\n\n- [[Ch2 – abstraction]]\n`);
    t = setRelatedLink(t, "Models are compression", true, "extends this");
    expect(t.endsWith("- [[Ch2 – abstraction]]\n- [[Models are compression]]: extends this\n")).toBe(true);
    expect(relatedLinks(t)).toEqual([
      { target: "Ch2 – abstraction", reason: undefined },
      { target: "Models are compression", reason: "extends this" },
    ]);
  });

  it("does not add the same link twice, and can set its reason later", () => {
    const once = setRelatedLink(note, "A", true);
    expect(setRelatedLink(once, "A", true)).toBe(once);
    expect(relatedLinks(setRelatedLink(once, "A", true, "same idea"))).toEqual([{ target: "A", reason: "same idea" }]);
  });

  it("puts the section before ## Discussion and leaves other sections alone", () => {
    const withChat = `${note}\n## Discussion\n\n- **me**: why?\n`;
    const t = setRelatedLink(withChat, "A", true);
    expect(t).toBe(`${note}\n## Related\n\n- [[A]]\n\n## Discussion\n\n- **me**: why?\n`);
    expect(setRelatedLink(t, "A", false)).toBe(withChat);
  });

  it("removing the last link removes the section, giving back the original note", () => {
    const t = setRelatedLink(setRelatedLink(note, "A", true), "B", true);
    expect(relatedLinks(setRelatedLink(t, "A", false))).toEqual([{ target: "B", reason: undefined }]);
    expect(setRelatedLink(setRelatedLink(t, "A", false), "B", false)).toBe(note);
  });

  it("ignores links elsewhere in the note", () => {
    expect(relatedLinks("Body mentions [[X]].\n\n## Related\n\n- [[Y]]\n\n## Other\n\n- [[Z]]\n")).toEqual([{ target: "Y", reason: undefined }]);
  });
});

describe("linking from a highlight", () => {
  async function setup() {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    const doc = await vault.importDocument("Maps.epub", new Uint8Array([1]));
    const h = await vault.createHighlight(doc, { quote: "the map is not the territory", location: "epubcfi(/6/4!/4/2,/1:0,/1:5)", color: "yellow" });
    return { fs, vault, doc, h };
  }

  it("writes the link into the highlight note and keeps your thoughts", async () => {
    const { fs, vault, doc, h } = await setup();
    const withThought = await vault.updateHighlight(h, { comment: "Models are lossy." });
    const linked = await vault.linkFromHighlight(withThought, "Abstraction", true);
    expect(linked.related).toEqual(["Abstraction"]);
    const text = await fs.readText(h.notePath);
    expect(text).toContain("Models are lossy.\n\n## Related\n\n- [[Abstraction]]\n");
    const [again] = await vault.listHighlights(doc);
    expect(again?.related).toEqual(["Abstraction"]);
    expect(again?.comment).toBe("Models are lossy.");
    // Editing the thoughts later keeps the links.
    await vault.updateHighlight(again!, { comment: "Changed." });
    expect((await vault.listHighlights(doc))[0]?.related).toEqual(["Abstraction"]);
    expect((await vault.linkFromHighlight(linked, "Abstraction", false)).related).toEqual([]);
  });

  it("finds related notes and highlights, one result per note, never the highlight itself", async () => {
    const { fs, vault, doc, h } = await setup();
    await fs.writeText("notes/Map and territory.md", "# Map and territory\n\nA map is not the territory it shows.\n\n## Later\n\nThe territory changes; the map does not.\n");
    await fs.writeText("notes/Cooking.md", "# Cooking\n\nBoil the pasta for ten minutes.\n");
    const other = await vault.createHighlight(doc, { quote: "every map leaves out most of the territory", location: "epubcfi(/6/6!/4/2,/1:0,/1:5)", color: "green" });
    const indexer = new Indexer(vault, async () => [{ text: "The map is not the territory, says the book." }], new HashEmbedder());
    await indexer.start();
    await indexer.refresh();

    const hits = await indexer.related(h, { limit: 10 });
    const sources = hits.map((x) => x.chunk.sourceId);
    expect(sources).not.toContain(h.notePath);
    expect(new Set(sources).size).toBe(sources.length);
    expect(sources).toContain("notes/Map and territory.md");
    expect(sources).toContain(other.notePath);
    expect(hits.every((x) => x.chunk.kind !== "book")).toBe(true);
    expect(sources.indexOf("notes/Map and territory.md")).toBeLessThan(sources.indexOf("notes/Cooking.md") === -1 ? 99 : sources.indexOf("notes/Cooking.md"));

    // Paging and searching for something else.
    const page2 = await indexer.related(h, { limit: 1, offset: 1 });
    expect(page2[0]?.chunk.sourceId).toBe(sources[1]);
    expect((await indexer.related(h, { query: "pasta" }))[0]?.chunk.sourceId).toBe("notes/Cooking.md");

    expect(indexer.noteByLinkName("Map and territory")?.sourceId).toBe("notes/Map and territory.md");
    expect(indexer.noteByLinkName("Nope")).toBeUndefined();
  });
});
