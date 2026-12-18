import { describe, expect, it } from "vitest";
import { locateQuote, normalizeText } from "./anchor";
import { parseMarkdown } from "./frontmatter";
import { splitHighlightBody } from "./highlights";
import { MemoryFS } from "./memory-fs";
import { Vault } from "./vault";

async function setup() {
  const fs = new MemoryFS();
  const vault = await Vault.open(fs);
  const doc = await vault.importDocument("Maps and Territories.epub", new Uint8Array([1]));
  return { fs, vault, doc };
}

const input = {
  quote: "The map is not\n  the territory.",
  prefix: "Chapter 1: The Map ",
  suffix: " A map is a model",
  location: "epubcfi(/6/4!/4/2,/1:0,/1:29)",
  color: "yellow" as const,
  chapter: "Chapter 1: The Map",
};

describe("locateQuote", () => {
  it("finds a quote ignoring whitespace differences, with offsets into the original text", () => {
    const text = "Intro.\n  The map is   not the\nterritory. More.";
    const at = locateQuote(text, "The map is not the territory.");
    expect(at).not.toBeNull();
    expect(normalizeText(text.slice(at!.start, at!.end))).toBe("The map is not the territory.");
  });

  it("picks the occurrence whose surrounding text matches", () => {
    const text = "Alpha says hello world. Beta says hello world. Gamma says hello world.";
    const at = locateQuote(text, "hello world", "Beta says ", ". Gamma");
    expect(at?.start).toBe(text.indexOf("hello world", text.indexOf("Beta")));
  });

  it("returns null when the quote is gone", () => {
    expect(locateQuote("Nothing here.", "the territory")).toBeNull();
    expect(locateQuote("Anything", "   ")).toBeNull();
  });

  it("handles Vietnamese text", () => {
    const text = "Bản đồ không phải là lãnh thổ. Mỗi mô hình";
    const at = locateQuote(text, "không phải là lãnh thổ");
    expect(text.slice(at!.start, at!.end)).toBe("không phải là lãnh thổ");
  });
});

describe("highlights", () => {
  it("creates a Markdown note with the quote, its context and position, and embeds it in the book note", async () => {
    const { fs, vault, doc } = await setup();
    const h = await vault.createHighlight(doc, input);

    expect(h.notePath).toMatch(/^notes\/\d{4}-\d{2}-\d{2} The map is not the territory\.md$/);
    expect(h.quote).toBe("The map is not the territory.");
    const { data, body } = parseMarkdown(await fs.readText(h.notePath));
    expect(data).toMatchObject({
      id: h.id,
      type: "highlight",
      document: doc.id,
      book: "[[Maps and Territories]]",
      chapter: "Chapter 1: The Map",
      color: "yellow",
      quote: "The map is not the territory.",
      before: "Chapter 1: The Map",
      after: "A map is a model",
      location: input.location,
    });
    expect(body).toBe("\n> The map is not the territory.\n");

    const bookNote = await fs.readText(doc.notePath);
    expect(bookNote).toMatch(/\n## Highlights\n\n!\[\[\d{4}-\d{2}-\d{2} The map is not the territory\]\]\n$/);
  });

  it("lists a document's highlights, oldest first, and ignores other notes", async () => {
    const { fs, vault, doc } = await setup();
    const other = await vault.importDocument("Other.epub", new Uint8Array([2]));
    const a = await vault.createHighlight(doc, input);
    await new Promise((r) => setTimeout(r, 5));
    const b = await vault.createHighlight(doc, { ...input, quote: "A map is a model", color: "green" });
    await vault.createHighlight(other, { ...input, quote: "elsewhere" });
    await fs.writeText("notes/My own idea.md", "# Just a note\n");
    await fs.writeText("notes/broken.md", "---\ntype: highlight\n---\nno id\n");

    const list = await vault.listHighlights(doc);
    expect(list.map((h) => h.id)).toEqual([a.id, b.id]);
    expect(list[1]?.color).toBe("green");
  });

  it("skips a highlight note deleted while the list is being read", async () => {
    const { fs, vault, doc } = await setup();
    const a = await vault.createHighlight(doc, input);
    const b = await vault.createHighlight(doc, { ...input, quote: "A map is a model" });
    const readText = fs.readText.bind(fs);
    fs.readText = async (path: string) => {
      if (path === a.notePath) {
        await fs.remove(path); // undone (or deleted in Obsidian) mid-read
        throw new DOMException("A requested file or directory could not be found", "NotFoundError");
      }
      return readText(path);
    };
    expect((await vault.listHighlights(doc)).map((h) => h.id)).toEqual([b.id]);
  });

  it("saves your thoughts and colour without touching other sections", async () => {
    const { fs, vault, doc } = await setup();
    let h = await vault.createHighlight(doc, input);
    // Sections added later (or by hand in Obsidian) must survive.
    await fs.writeText(h.notePath, `${await fs.readText(h.notePath)}\n## Related\n\n- [[Other note]]\n`);

    h = await vault.updateHighlight(h, { comment: "Models are always lossy.\n\nSecond paragraph.", color: "blue" });
    const text = await fs.readText(h.notePath);
    expect(text).toContain("color: blue");
    expect(parseMarkdown(text).body).toBe(
      "\n> The map is not the territory.\n\nModels are always lossy.\n\nSecond paragraph.\n\n## Related\n\n- [[Other note]]\n",
    );
    const [again] = await vault.listHighlights(doc);
    expect(again?.comment).toBe("Models are always lossy.\n\nSecond paragraph.");
    expect(again?.color).toBe("blue");

    h = await vault.updateHighlight(h, { comment: "" });
    expect(parseMarkdown(await fs.readText(h.notePath)).body).toBe("\n> The map is not the territory.\n\n## Related\n\n- [[Other note]]\n");
  });

  it("reads thoughts written in Obsidian", () => {
    expect(splitHighlightBody("\n> quote\n> more\n\nMy thought\nline 2\n\n## Discussion\n- me: hi\n")).toEqual({
      comment: "My thought\nline 2",
      rest: "## Discussion\n- me: hi\n",
    });
  });

  it("updates the stored position after the passage is found again", async () => {
    const { vault, doc } = await setup();
    const h = await vault.createHighlight(doc, input);
    await vault.updateHighlight(h, { location: "epubcfi(/6/4!/4/4,/1:0,/1:29)" });
    expect((await vault.listHighlights(doc))[0]?.location).toBe("epubcfi(/6/4!/4/4,/1:0,/1:29)");
  });

  it("deletes the note and its embed, and keeps the rest of the book note", async () => {
    const { fs, vault, doc } = await setup();
    const a = await vault.createHighlight(doc, input);
    const b = await vault.createHighlight(doc, { ...input, quote: "Second one" });
    await fs.writeText(doc.notePath, `${await fs.readText(doc.notePath)}\n## My summary\n\nGreat book.\n`);
    await vault.deleteHighlight(doc, a);

    expect(await fs.exists(a.notePath)).toBe(false);
    const bookNote = await fs.readText(doc.notePath);
    expect(bookNote).not.toContain("The map is not the territory]]");
    expect(bookNote).toContain("Second one]]");
    expect(bookNote).toContain("## My summary\n\nGreat book.");
    expect(await vault.listHighlights(doc)).toEqual([expect.objectContaining({ id: b.id })]);
  });

  it("adds new embeds inside the Highlights section, not after later sections", async () => {
    const { fs, vault, doc } = await setup();
    await vault.createHighlight(doc, input);
    await fs.writeText(doc.notePath, `${await fs.readText(doc.notePath)}\n## My summary\n\nGreat book.\n`);
    await vault.createHighlight(doc, { ...input, quote: "Second one" });
    const lines = (await fs.readText(doc.notePath)).split("\n");
    expect(lines.findIndex((l) => l.includes("Second one]]"))).toBeLessThan(lines.indexOf("## My summary"));
  });

  it("gives two highlights of the same words different notes", async () => {
    const { vault, doc } = await setup();
    const a = await vault.createHighlight(doc, input);
    const b = await vault.createHighlight(doc, input);
    expect(a.notePath).not.toBe(b.notePath);
  });
});

describe("concurrent changes", () => {
  it("a reading-position save and a new highlight don't overwrite each other in the book note", async () => {
    const { fs, vault, doc } = await setup();
    // A slow filesystem makes the two read-modify-writes overlap.
    const read = fs.readText.bind(fs);
    fs.readText = async (p: string) => {
      const t = await read(p);
      await new Promise((r) => setTimeout(r, 10));
      return t;
    };
    await Promise.all([vault.updateDocument(doc, { progress: 0.5, position: "epubcfi(/6/2!/4)" }), vault.createHighlight(doc, input)]);
    const note = await read(doc.notePath);
    expect(note).toContain("progress: 0.5");
    expect(note).toContain("## Highlights");
  });
});
