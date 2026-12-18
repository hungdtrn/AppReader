import { describe, expect, it } from "vitest";
import { approxTokens, type Block, chunkNote, packBlocks } from "./chunk";
import { HashEmbedder } from "./hash-embedder";
import { Indexer, type IndexStore, listMarkdownFiles } from "./indexer";
import { MemoryFS } from "./memory-fs";
import { foldTerm, type IndexSnapshot, SearchIndex } from "./search";
import { Vault } from "./vault";

const para = (n: number, words = 30) =>
  `${Array.from({ length: words }, (_, i) => `w${n}x${i}`).join(" ")}. ${Array.from({ length: words }, (_, i) => `v${n}y${i}`).join(" ")}.`;

describe("packBlocks", () => {
  it("packs paragraphs to about the token limit, with one sentence of overlap", () => {
    const blocks: Block[] = Array.from({ length: 10 }, (_, i) => ({ text: para(i), section: "Ch 1", location: `cfi-${i}` }));
    const chunks = packBlocks("d1", { title: "Book", documentId: "d1" }, blocks, 200);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(approxTokens(c.text)).toBeLessThanOrEqual(200 + approxTokens(para(0)));
    // The second chunk starts with the last sentence of the first.
    const lastParagraph = chunks[0]!.text.split("\n").at(-1)!;
    const lastSentence = lastParagraph.slice(lastParagraph.indexOf(". ") + 2);
    expect(chunks[1]!.text.split("\n")[0]).toBe(lastSentence);
    expect(chunks[0]).toMatchObject({ id: "d1#0", kind: "book", documentId: "d1", section: "Ch 1", location: "cfi-0" });
    // Every paragraph ends up in some chunk.
    for (let i = 0; i < 10; i++) expect(chunks.some((c) => c.text.includes(`w${i}x0 `))).toBe(true);
  });

  it("starts a new chunk at each section and points at the section's first block", () => {
    const chunks = packBlocks("d1", { title: "Book" }, [
      { text: "Short one.", section: "A", location: "a" },
      { text: "Short two.", section: "B", location: "b" },
    ]);
    expect(chunks.map((c) => [c.section, c.location, c.text])).toEqual([
      ["A", "a", "Short one."],
      ["B", "b", "Short two."],
    ]);
  });

  it("splits a very long paragraph at sentence ends", () => {
    const long = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} has some words in it.`).join(" ");
    const chunks = packBlocks("d1", { title: "B" }, [{ text: long, section: "A", location: "a" }], 100);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => approxTokens(c.text) <= 160)).toBe(true);
  });
});

describe("chunkNote", () => {
  it("makes a highlight note one chunk: quote, thoughts and tags", () => {
    const md = `---\nid: n_1\ntype: highlight\ndocument: d_1\nchapter: Ch 2\nquote: The map is not the territory.\nlocation: epubcfi(/6/4!/4/2)\ntags: [maps]\n---\n\n> The map is not the territory.\n\nModels are **lossy**. See [[Compression|compression]].\n`;
    expect(chunkNote("notes/a.md", md)).toEqual([
      {
        id: "notes/a.md#0",
        sourceId: "notes/a.md",
        kind: "highlight",
        documentId: "d_1",
        title: "a",
        section: "Ch 2",
        text: "The map is not the territory. Models are lossy. See compression. #maps",
        location: "epubcfi(/6/4!/4/2)",
        notePath: "notes/a.md",
      },
    ]);
  });

  it("splits other notes at headings and skips book notes", () => {
    const chunks = chunkNote("Ideas/Compression.md", "# Compression\n\nModels compress.\n\n## Loss\n\nSome detail is lost.\n");
    expect(chunks.map((c) => [c.kind, c.section, c.text])).toEqual([
      ["note", "Compression", "Compression Compression Models compress."],
      ["note", "Loss", "Loss Some detail is lost."],
    ]);
    expect(chunkNote("books/b.md", "---\ntype: document\nid: d\n---\n# B\n")).toEqual([]);
  });
});

describe("SearchIndex", () => {
  const chunk = (id: string, text: string, extra: object = {}) => ({ id, sourceId: id.split("#")[0]!, kind: "note" as const, title: id, text, ...extra });

  it("finds words regardless of case and Vietnamese accents", () => {
    expect(foldTerm("Bản Đồ")).toBe("ban do");
    const index = new SearchIndex();
    index.setSource("a", "1", [chunk("a#0", "Bản đồ không phải là lãnh thổ")]);
    index.setSource("b", "1", [chunk("b#0", "Something else entirely")]);
    expect(index.search("ban do", null).map((h) => h.chunk.id)).toEqual(["a#0"]);
    expect(index.search("LÃNH THỔ", null).map((h) => h.chunk.id)).toEqual(["a#0"]);
  });

  it("merges keyword and meaning results, and filters and excludes", async () => {
    const e = new HashEmbedder();
    const index = new SearchIndex();
    index.setSource("a", "1", [chunk("a#0", "maps and territories", { kind: "highlight", documentId: "d1" })]);
    index.setSource("b", "1", [chunk("b#0", "a territory is land", { documentId: "d2" })]);
    index.setSource("c", "1", [chunk("c#0", "cooking pasta")]);
    for (const c of index.unembedded()) index.setVector(c.id, (await e.embed([c.text]))[0]!);
    const [q] = await e.embed(["territory map"]);
    const hits = index.search("territory", q!);
    expect(hits[0]?.matchedBy.sort()).toEqual(["keyword", "meaning"]);
    expect(hits.map((h) => h.chunk.id)).not.toContain(undefined);
    expect(index.search("territory", q!, { kinds: ["highlight"] }).map((h) => h.chunk.id)).toEqual(["a#0"]);
    expect(index.search("territory", q!, { documentId: "d2" }).map((h) => h.chunk.id)).toEqual(["b#0"]);
    expect(index.search("territory", q!, { excludeSources: ["a", "b"] }).every((h) => h.chunk.sourceId === "c")).toBe(true);
  });

  it("pages results with limit and offset", () => {
    const index = new SearchIndex();
    for (let i = 0; i < 12; i++) index.setSource(`s${i}`, "1", [chunk(`s${i}#0`, `apple number ${i}`)]);
    const all = index.search("apple", null, { limit: 100 });
    expect(all).toHaveLength(12);
    expect(index.search("apple", null, { limit: 5, offset: 5 }).map((h) => h.chunk.id)).toEqual(all.slice(5, 10).map((h) => h.chunk.id));
  });

  it("replaces and removes sources, and survives a snapshot round trip", () => {
    const index = new SearchIndex();
    index.setSource("a", "1", [chunk("a#0", "old words")]);
    index.setSource("a", "2", [chunk("a#0", "new words")]);
    expect(index.search("old", null)).toHaveLength(0);
    index.setVector("a#0", new Float32Array([1, 0]));
    const copy = SearchIndex.fromSnapshot(JSON.parse(JSON.stringify(index.toSnapshot(), (_k, v) => (v instanceof Float32Array ? [...v] : v)), (_k, v) => v) as IndexSnapshot);
    expect(copy.search("new", null).map((h) => h.chunk.id)).toEqual(["a#0"]);
    expect(copy.sourceVersion("a")).toBe("2");
    index.removeSource("a");
    expect(index.size).toBe(0);
    expect(index.embeddedCount).toBe(0);
  });
});

describe("Indexer", () => {
  async function setup(store?: IndexStore, embedder = new HashEmbedder()) {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    const doc = await vault.importDocument("Maps.epub", new Uint8Array([1, 2, 3]));
    let reads = 0;
    const readBook = async () => {
      reads++;
      return [
        { text: "The map is not the territory.", section: "Chapter 1", location: "epubcfi(/6/2!)" },
        { text: "Every model leaves things out.", section: "Chapter 2", location: "epubcfi(/6/4!)" },
      ];
    };
    const indexer = new Indexer(vault, readBook, embedder, store);
    return { fs, vault, doc, indexer, reads: () => reads };
  }

  it("indexes books, highlights and notes anywhere in the vault, then embeds them", async () => {
    const { fs, vault, doc, indexer } = await setup();
    await vault.createHighlight(doc, { quote: "The map is not the territory.", location: "epubcfi(/6/2!/4/2)", color: "yellow" });
    await fs.mkdir("Ideas/Deep");
    await fs.writeText("Ideas/Deep/Compression.md", "# Compression\n\nEvery model compresses the world.\n");
    await fs.mkdir(".obsidian");
    await fs.writeText(".obsidian/workspace.md", "hidden");
    expect(await listMarkdownFiles(fs)).toEqual(expect.arrayContaining(["Ideas/Deep/Compression.md"]));
    expect(await listMarkdownFiles(fs)).not.toContain(".obsidian/workspace.md");

    await indexer.start();
    await indexer.refresh();
    expect(indexer.status).toMatchObject({ state: "idle", chunks: 4, embedded: 4 });
    const hits = await indexer.search("model");
    expect(hits.map((h) => h.chunk.kind).sort()).toEqual(["book", "note"]);
    expect((await indexer.search("territory", { kinds: ["highlight"] }))[0]?.chunk.location).toBe("epubcfi(/6/2!/4/2)");
  });

  it("only re-reads what changed, and drops what was deleted", async () => {
    const { fs, indexer, reads } = await setup();
    await fs.writeText("notes/idea.md", "First version about rivers.\n");
    await indexer.start();
    await indexer.refresh();
    expect(reads()).toBe(1);
    await fs.writeText("notes/idea.md", "Second version about mountains.\n");
    await indexer.refresh();
    expect(reads()).toBe(1); // the book didn't change
    expect(await indexer.search("rivers")).toHaveLength(0);
    expect(await indexer.search("mountains")).toHaveLength(1);
    await fs.remove("notes/idea.md");
    await indexer.refresh();
    expect(await indexer.search("mountains")).toHaveLength(0);
  });

  it("re-indexes a note at once when the app changes it", async () => {
    const { fs, indexer } = await setup();
    await indexer.start();
    await indexer.refresh();
    await fs.writeText("notes/new.md", "Fresh thought about bridges.\n");
    await indexer.noteChanged("notes/new.md");
    expect((await indexer.search("bridges"))[0]?.chunk.notePath).toBe("notes/new.md");
  });

  it("saves the index and loads it next time without reading the book again", async () => {
    let saved: IndexSnapshot | null = null;
    const store: IndexStore = { load: async () => saved, save: async (s) => void (saved = s) };
    const first = await setup(store);
    await first.indexer.start();
    await first.indexer.refresh();
    expect(saved).not.toBeNull();

    const second = new Indexer(first.vault, async () => {
      throw new Error("should not re-read");
    }, new HashEmbedder(), store);
    await second.start();
    await second.refresh();
    expect(second.status.error).toBeUndefined();
    expect(second.status.embedded).toBe(2);
  });

  it("drops stored vectors when the embedding model changes", async () => {
    let saved: IndexSnapshot | null = null;
    const store: IndexStore = { load: async () => saved, save: async (s) => void (saved = s) };
    const first = await setup(store);
    await first.indexer.start();
    await first.indexer.refresh();
    let embedded = 0;
    const other = new HashEmbedder();
    const spy = { model: "other", dimensions: 256, embed: async (t: string[], k: "query" | "passage") => ((embedded += t.length), other.embed(t)) };
    const second = new Indexer(first.vault, async () => [], spy, store);
    await second.start();
    await second.refresh();
    expect(embedded).toBe(2);
    expect(saved!.model).toBe("other");
  });

  it("keeps going when one book can't be read", async () => {
    const { vault, indexer } = await setup();
    void indexer;
    const broken = new Indexer(vault, async () => {
      throw new Error("bad zip");
    });
    await broken.start();
    await broken.refresh();
    expect(broken.status.error).toMatch(/bad zip/);
  });

  it("a note deleted while it is being read just leaves the index, with no error", async () => {
    const { fs, indexer } = await setup();
    await fs.writeText("notes/Gone.md", "# Gone\n\nThe territory again.\n");
    await indexer.start();
    await indexer.refresh();
    expect((await indexer.search("territory again")).some((h) => h.chunk.sourceId === "notes/Gone.md")).toBe(true);
    // Deleted between "does it exist?" and reading it, as when a highlight is undone at once.
    const readText = fs.readText.bind(fs);
    fs.readText = async (path: string) => {
      if (path === "notes/Gone.md") {
        await fs.remove(path);
        throw Object.assign(new Error("not found"), { name: "NotFoundError" });
      }
      return readText(path);
    };
    await fs.writeText("notes/Gone.md", "# Gone\n\nChanged.\n");
    await expect(indexer.noteChanged("notes/Gone.md")).resolves.toBeUndefined();
    expect((await indexer.search("territory again")).some((h) => h.chunk.sourceId === "notes/Gone.md")).toBe(false);
    expect(indexer.status.error).toBeUndefined();
  });

  it("a folder listing that fails once (a note removed meanwhile) is retried, not left as an uncaught error", async () => {
    const { fs, indexer } = await setup();
    await fs.writeText("notes/Kept.md", "# Kept\n\nZebra crossings.\n");
    await indexer.start();
    const list = fs.list.bind(fs);
    let fail = 1;
    fs.list = async (dir: string) => {
      if (dir === "notes" && fail-- > 0) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
      return list(dir);
    };
    await expect(indexer.refresh()).resolves.toBeUndefined();
    expect((await indexer.search("zebra")).some((h) => h.chunk.sourceId === "notes/Kept.md")).toBe(true);
    expect(indexer.status.error).toBeUndefined();
  });
});
