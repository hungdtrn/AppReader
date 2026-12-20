import { describe, expect, it } from "vitest";
import { MemoryFS } from "./memory-fs";
import { NoteGraph, backlinkContext, bodyTags, createNote, deleteNote, describeNote, loadNotes, relink, renameNote } from "./notes";
import { Vault } from "./vault";

async function vaultWith(files: Record<string, string>) {
  const fs = new MemoryFS();
  await Vault.open(fs);
  for (const [path, text] of Object.entries(files)) {
    const dir = path.split("/").slice(0, -1).join("/");
    if (dir) await fs.mkdir(dir);
    await fs.writeText(path, text);
  }
  return fs;
}

describe("notes", () => {
  it("N1 reads kind, title, tags, links and an excerpt", () => {
    const h = describeNote(
      "notes/2026-12-19 the map.md",
      "---\nid: n_1\ntype: highlight\ndocument: d_1\ntags: [maps, Epistemology]\n---\n> the map is not the territory\n\nSee [[Models]] and [[Ch2|chapter two]]. #thinking\n\n## Related\n\n- [[Compression]]: extends this\n",
    );
    expect(h.kind).toBe("highlight");
    expect(h.documentId).toBe("d_1");
    expect(h.title).toBe("the map is not the territory");
    expect(h.tags).toEqual(["maps", "epistemology", "thinking"]);
    expect(h.links).toEqual(["Models", "Ch2", "Compression"]);
    expect(h.excerpt).toBe("See Models and chapter two. #thinking");

    const book = describeNote("books/Maps.md", "---\nid: d_1\ntype: document\nformat: epub\ntitle: Maps and Territories\n---\n\n# Maps\n\n![[2026-12-19 the map]]\n");
    expect(book.kind).toBe("book");
    expect(book.title).toBe("Maps and Territories");
    expect(book.documentId).toBe("d_1");
    expect(book.links).toEqual(["2026-12-19 the map"]);

    expect(describeNote("books/Page.md", "---\ntype: document\nformat: html\n---\n").kind).toBe("article");
    expect(describeNote("ideas/Mine.md", "# My idea\n\ntext").title).toBe("My idea");
  });

  it("N2 #tags: not inside code, links or headings", () => {
    expect(bodyTags("# Heading\n\nA #tag and #nested/tag, `#code`, [[Note#section]], [a](#x) #123 and #việt")).toEqual(["tag", "nested/tag", "việt"]);
  });

  it("N3 loads notes from the whole vault and book notes, not documents/ or hidden folders", async () => {
    const fs = await vaultWith({
      "notes/A.md": "# A\n[[B]]",
      "ideas/B.md": "# B",
      "books/Book.md": "---\ntype: document\nformat: epub\ntitle: Book\n---\n",
      ".obsidian/x.md": "hidden",
      "documents/readme.md": "not a note",
    });
    const paths = (await loadNotes(fs)).map((n) => n.path).sort();
    expect(paths).toEqual(["books/Book.md", "ideas/B.md", "notes/A.md"]);
  });

  it("N4 resolves links like Obsidian: by name, case ignored, with folders or .md; backlinks and unresolved", async () => {
    const fs = await vaultWith({
      "notes/A.md": "[[b]] [[ideas/B]] [[C.md]] [[Missing]] [[A]]",
      "ideas/B.md": "back to [[A]]",
      "notes/C.md": "nothing",
    });
    const g = new NoteGraph(await loadNotes(fs));
    expect(g.outgoing("notes/A.md")).toEqual(["ideas/B.md", "notes/C.md"]);
    expect(g.unresolved("notes/A.md")).toEqual(["Missing"]);
    expect(g.backlinkPaths("notes/A.md")).toEqual(["ideas/B.md"]);
    expect(g.backlinkPaths("ideas/B.md")).toEqual(["notes/A.md"]);
    expect(g.backlinkPaths("notes/C.md")).toEqual(["notes/A.md"]);
    // A↔B counted once.
    expect(g.edges().length).toBe(2);
  });

  it("N5 a name in two folders: the shorter path wins, as in Obsidian", async () => {
    const fs = await vaultWith({ "Idea.md": "top", "deep/folder/Idea.md": "deep", "notes/L.md": "[[Idea]]" });
    const g = new NoteGraph(await loadNotes(fs));
    expect(g.resolve("Idea")).toBe("Idea.md");
    expect(g.resolve("deep/folder/Idea")).toBe("deep/folder/Idea.md");
  });

  it("N6 neighbourhood for the local graph, and tag counts", async () => {
    const fs = await vaultWith({
      "notes/A.md": "[[B]] #x",
      "notes/B.md": "[[C]] #x #y",
      "notes/C.md": "[[D]]",
      "notes/D.md": "",
    });
    const g = new NoteGraph(await loadNotes(fs));
    expect([...g.neighbourhood("notes/A.md", 1)].sort()).toEqual(["notes/A.md", "notes/B.md"]);
    expect([...g.neighbourhood("notes/A.md", 2)].sort()).toEqual(["notes/A.md", "notes/B.md", "notes/C.md"]);
    expect(g.tags()).toEqual([
      { tag: "x", count: 2 },
      { tag: "y", count: 1 },
    ]);
  });

  it("N7 backlink context: the lines that link here", async () => {
    const fs = await vaultWith({ "notes/A.md": "", "notes/B.md": "---\ntype: note\n---\nIntro\n- extends [[a|A]] nicely\n- other [[C]]\n> quoting [[A#part]]\n" });
    const g = new NoteGraph(await loadNotes(fs));
    expect(backlinkContext(await fs.readText("notes/B.md"), g, "notes/A.md")).toEqual(["extends [[a|A]] nicely", "quoting [[A#part]]"]);
  });

  it("N8 a new note: file named after the title, never overwriting, readable title", async () => {
    const fs = await vaultWith({});
    const a = await createNote(fs, "Bản đồ: lãnh thổ?");
    const b = await createNote(fs, "Bản đồ: lãnh thổ?", "body text");
    expect(a).toBe("notes/Bản đồ lãnh thổ.md");
    expect(b).toBe("notes/Bản đồ lãnh thổ (2).md");
    const n = describeNote(b, await fs.readText(b));
    expect(n.kind).toBe("note");
    expect(n.title).toBe("Bản đồ: lãnh thổ?");
    expect(n.excerpt).toBe("body text");
  });
  it("N9 the excerpt is plain text: no link or picture syntax", () => {
    const n = describeNote("books/Maps.md", "---\ntype: document\n---\n# Maps\n\n[Original](https://x.example/a) · The Cartographer ![pic](a.png)\n", 0);
    expect(n.excerpt).toBe("Original · The Cartographer");
  });
  it("N10 relink: alias, heading, embed and folder prefix kept; other names and code left alone", () => {
    const t = "See [[Old]], [[old|that one]], [[Old#Part]], ![[Old]], [[notes/Old]], [[Older]], `[[Old]]`.";
    expect(relink(t, "Old", "New")).toBe("See [[New]], [[New|that one]], [[New#Part]], ![[New]], [[notes/New]], [[Older]], `[[Old]]`.");
  });

  it("N11 renaming a note moves the file, updates its heading and every link to it", async () => {
    const fs = new MemoryFS();
    await fs.mkdir("notes");
    await fs.mkdir("books");
    await fs.writeText("notes/Old idea.md", "---\ntype: note\n---\n# Old idea\n\nText.\n");
    await fs.writeText("notes/A.md", "---\ntype: note\n---\nSee [[Old idea|this]] and [[Elsewhere]].\n");
    await fs.writeText("books/Book.md", "---\ntype: document\n---\n![[Old idea]]\n");
    const graph = new NoteGraph(await loadNotes(fs));
    const r = await renameNote(fs, graph, "notes/Old idea.md", "Better idea");
    expect(r.path).toBe("notes/Better idea.md");
    expect(await fs.exists("notes/Old idea.md")).toBe(false);
    expect(await fs.readText("notes/Better idea.md")).toMatch(/^# Better idea$/m);
    expect(await fs.readText("notes/A.md")).toContain("[[Better idea|this]] and [[Elsewhere]]");
    expect(await fs.readText("books/Book.md")).toContain("![[Better idea]]");
    expect(r.updated.sort()).toEqual(["books/Book.md", "notes/A.md"]);
  });

  it("N12 renaming never overwrites another note; a book's note can't be renamed; a case-only rename works", async () => {
    const fs = new MemoryFS();
    await fs.mkdir("notes");
    await fs.mkdir("books");
    await fs.writeText("notes/One.md", "# One\n");
    await fs.writeText("notes/Two.md", "[[one]]\n");
    await fs.writeText("books/Book.md", "---\ntype: document\n---\n# Book\n");
    let graph = new NoteGraph(await loadNotes(fs));
    await expect(renameNote(fs, graph, "notes/One.md", "Two")).rejects.toThrow(/already a note/);
    await expect(renameNote(fs, graph, "books/Book.md", "X")).rejects.toThrow(/book/);
    const r = await renameNote(fs, graph, "notes/One.md", "ONE");
    expect(r.path).toBe("notes/ONE.md");
    expect(await fs.readText("notes/Two.md")).toBe("[[ONE]]\n");
    graph = new NoteGraph(await loadNotes(fs));
    expect(graph.notes.map((n) => n.path).sort()).toEqual(["books/Book.md", "notes/ONE.md", "notes/Two.md"]);
  });
  it("N13 a long highlight is titled by its first words, cut at a word; with no thought, its chapter shows under it", () => {
    const q = "Every model is a simplification, and the art lies in choosing which details may safely be left out";
    const h = describeNote("notes/2026-12-19 Every model.md", `---\ntype: highlight\nquote: "${q}"\nchapter: Chapter 2\n---\n> ${q}\n\n## Related\n`);
    expect(h.title).toBe("Every model is a simplification, and the art lies in…");
    expect(h.excerpt).toBe("Chapter 2");
  });
  it("N14 deleting a note removes the file and lines that only embed it; other links stay (shown as missing)", async () => {
    const fs = new MemoryFS();
    await fs.mkdir("notes");
    await fs.mkdir("books");
    await fs.writeText("notes/Idea.md", "---\ntype: note\n---\n# Idea\n");
    await fs.writeText("notes/A.md", "See [[Idea]] and [[Other]].\n```\n![[Idea]]\n```\n");
    await fs.writeText("books/Book.md", "---\ntype: document\n---\n# Book\n\n## Highlights\n\n![[Idea]]\n![[Ideas]]\n");
    const graph = new NoteGraph(await loadNotes(fs));
    const r = await deleteNote(fs, graph, "notes/Idea.md");
    expect(await fs.exists("notes/Idea.md")).toBe(false);
    expect(r.linkedFrom.sort()).toEqual(["books/Book.md", "notes/A.md"]);
    expect(r.updated).toEqual(["books/Book.md"]);
    expect(await fs.readText("books/Book.md")).toBe("---\ntype: document\n---\n# Book\n\n## Highlights\n\n![[Ideas]]\n");
    // A plain link and an embed inside code are left as they were.
    expect(await fs.readText("notes/A.md")).toBe("See [[Idea]] and [[Other]].\n```\n![[Idea]]\n```\n");
    const after = new NoteGraph(await loadNotes(fs));
    expect(after.resolve("Idea")).toBeUndefined();
  });
  it("N15 a book's note can't be deleted from the notes; a note already gone is reported", async () => {
    const fs = new MemoryFS();
    await fs.mkdir("books");
    await fs.writeText("books/Book.md", "---\ntype: document\n---\n# Book\n");
    const graph = new NoteGraph(await loadNotes(fs));
    await expect(deleteNote(fs, graph, "books/Book.md")).rejects.toThrow(/Library/);
    expect(await fs.exists("books/Book.md")).toBe(true);
    await expect(deleteNote(fs, graph, "notes/Nope.md")).rejects.toThrow(/isn't in the vault/);
  });
});
