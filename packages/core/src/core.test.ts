import { describe, expect, it } from "vitest";
import { parseMarkdown, stringifyMarkdown, updateFrontmatter } from "./frontmatter";
import { MemoryFS } from "./memory-fs";
import { extname, joinPath, normalizePath, safeFileName } from "./paths";
import { Vault } from "./vault";

describe("paths", () => {
  it("normalises and joins", () => {
    expect(joinPath("books", "./a", "", "b.md")).toBe("books/a/b.md");
    expect(normalizePath("\\notes\\x/../y.md/")).toBe("notes/y.md");
    expect(() => normalizePath("../etc/passwd")).toThrow();
  });

  it("gets extensions", () => {
    expect(extname("documents/Book.EPUB")).toBe("epub");
    expect(extname(".hidden")).toBe("");
  });

  it("makes safe file names and keeps Unicode", () => {
    expect(safeFileName('a/b: c?*"<>|.')).toBe("a b c");
    expect(safeFileName("Bản đồ không phải lãnh thổ")).toBe("Bản đồ không phải lãnh thổ");
    expect(safeFileName("   ")).toBe("Untitled");
  });
});

describe("frontmatter", () => {
  it("round-trips data and body", () => {
    const text = stringifyMarkdown({ id: "n_1", tags: ["a", "b"], skip: undefined }, "# Hi\n\nbody\n");
    expect(text).toBe("---\nid: n_1\ntags:\n  - a\n  - b\n---\n\n# Hi\n\nbody\n");
    const parsed = parseMarkdown(text);
    expect(parsed.data).toEqual({ id: "n_1", tags: ["a", "b"] });
    expect(parsed.body).toBe("\n# Hi\n\nbody\n");
  });

  it("handles files without frontmatter or with broken YAML", () => {
    expect(parseMarkdown("just text")).toEqual({ data: {}, body: "just text" });
    const broken = "---\n: : [\n---\nbody";
    expect(parseMarkdown(broken).body).toBe(broken);
  });
});

describe("updateFrontmatter", () => {
  it("changes only the given fields and keeps comments, order and body", () => {
    const text = "---\n# my comment\ntitle: Old\ntags: [a, b]\nprogress: 0\n---\n\n# Body\n\nmy notes\n";
    const out = updateFrontmatter(text, { progress: 0.5, position: "epubcfi(/6/4!/4/2)" });
    expect(out).toBe(
      "---\n# my comment\ntitle: Old\ntags: [ a, b ]\nprogress: 0.5\nposition: epubcfi(/6/4!/4/2)\n---\n\n# Body\n\nmy notes\n",
    );
  });

  it("removes fields set to undefined", () => {
    expect(updateFrontmatter("---\na: 1\nb: 2\n---\nx", { a: undefined })).toBe("---\nb: 2\n---\nx");
  });

  it("adds frontmatter to files without it, and fills empty frontmatter", () => {
    expect(updateFrontmatter("hello\n", { a: 1 })).toBe("---\na: 1\n---\n\nhello\n");
    expect(updateFrontmatter("---\n---\nhello", { a: 1 })).toBe("---\na: 1\n---\nhello");
  });

  it("leaves files with broken or non-mapping frontmatter unchanged", () => {
    const broken = "---\n: : [\n---\nbody";
    expect(updateFrontmatter(broken, { a: 1 })).toBe(broken);
    const list = "---\n- a\n- b\n---\nbody";
    expect(updateFrontmatter(list, { a: 1 })).toBe(list);
  });
});

describe("Vault", () => {
  it("creates the vault layout", async () => {
    const fs = new MemoryFS();
    await Vault.open(fs);
    for (const dir of ["documents", "notes", "books", ".appreader"]) expect(await fs.exists(dir)).toBe(true);
    expect(await fs.exists(".appreader/vault.json")).toBe(true);
  });

  it("imports a book and lists it", async () => {
    const vault = await Vault.open(new MemoryFS());
    const doc = await vault.importDocument("My Book.epub", new Uint8Array([1, 2, 3]));
    expect(doc).toMatchObject({ format: "epub", title: "My Book", source: "documents/My Book.epub", notePath: "books/My Book.md" });
    expect(doc.id).toMatch(/^d_[0-9a-z]{10}$/);

    const docs = await vault.listDocuments();
    expect(docs).toEqual([doc]);
    expect(await vault.fs.readBinary(doc.source)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("does not overwrite files with the same name", async () => {
    const vault = await Vault.open(new MemoryFS());
    const a = await vault.importDocument("Same.pdf", new Uint8Array([1]));
    const b = await vault.importDocument("Same.pdf", new Uint8Array([2]));
    expect(a.source).toBe("documents/Same.pdf");
    expect(b.source).toBe("documents/Same (2).pdf");
    expect(b.notePath).toBe("books/Same (2).md");
    expect(await vault.listDocuments()).toHaveLength(2);
  });

  it("rejects unsupported formats", async () => {
    const vault = await Vault.open(new MemoryFS());
    await expect(vault.importDocument("notes.docx", new Uint8Array())).rejects.toThrow(/Unsupported/);
  });

  it("adopts book files copied into documents/ by hand, once", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    await fs.writeBinary("documents/Dropped In.pdf", new Uint8Array([9]));
    await fs.writeBinary("documents/readme.txt", new Uint8Array([9]));

    // Listing only reads: the library's scan adopts (and then reads the title).
    expect(await vault.listDocuments()).toEqual([]);
    expect(await fs.exists("books/Dropped In.md")).toBe(false);

    const first = await vault.scanLibrary();
    expect(first.adopted.map((d) => d.title)).toEqual(["Dropped In"]);
    expect(await fs.exists("books/Dropped In.md")).toBe(true);

    const second = await vault.scanLibrary();
    expect(second.adopted).toEqual([]);
    expect(second.documents).toEqual(first.documents);
    expect(await vault.listDocuments()).toEqual(first.documents);
  });

  it("a library scan while a book is being imported does not adopt it twice", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    const write = fs.writeBinary.bind(fs);
    let during: Awaited<ReturnType<Vault["scanLibrary"]>> | undefined;
    fs.writeBinary = async (path, data) => {
      await write(path, data);
      during ??= await vault.scanLibrary(); // the file is there now
    };
    const doc = await vault.importDocument("Fresh.epub", new Uint8Array([1]));
    expect(during?.adopted).toEqual([]);
    expect((await vault.scanLibrary()).documents.map((d) => d.id)).toEqual([doc.id]);
  });

  it("reads book notes edited by hand (e.g. in Obsidian)", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    await fs.writeBinary("documents/x.epub", new Uint8Array());
    await fs.writeText(
      "books/X.md",
      "---\nid: d_abc\ntype: document\ntitle: Science and Sanity\nauthor: Korzybski\nsource: documents/x.epub\nprogress: 0.4\nadded: 2026-12-01\n---\n\n# Notes\n",
    );
    await fs.writeText("books/Not a book.md", "# just a note\n");

    const docs = await vault.listDocuments();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ id: "d_abc", format: "epub", title: "Science and Sanity", author: "Korzybski", progress: 0.4, added: "2026-12-01" });
  });

  it("updates a book note without touching your notes in it", async () => {
    const vault = await Vault.open(new MemoryFS());
    const doc = await vault.importDocument("book.epub", new Uint8Array([1]));
    const notePath = doc.notePath;
    await vault.fs.writeText(notePath, `${await vault.fs.readText(notePath)}\nMy thoughts on this book.\n`);

    const updated = await vault.updateDocument(doc, { title: "Real Title", author: "Someone", progress: 0.25, position: "epubcfi(/6/2)" });
    expect(updated).toMatchObject({ title: "Real Title", author: "Someone", progress: 0.25, position: "epubcfi(/6/2)" });

    const [listed] = await vault.listDocuments();
    expect(listed).toEqual(updated);
    const text = await vault.fs.readText(notePath);
    expect(text).toContain("My thoughts on this book.");
    expect(text).toContain("\n# Real Title\n");
    expect(text).not.toContain("# book\n");

    // A heading you changed yourself is left alone.
    await vault.fs.writeText(notePath, text.replace("# Real Title", "# My own heading"));
    await vault.updateDocument(updated, { title: "Another Title" });
    expect(await vault.fs.readText(notePath)).toContain("# My own heading");
  });

  it("reports adopted files once and stores covers", async () => {
    const fs = new MemoryFS();
    const vault = await Vault.open(fs);
    await fs.writeBinary("documents/a.epub", new Uint8Array());
    const first = await vault.scanLibrary();
    expect(first.adopted.map((d) => d.title)).toEqual(["a"]);
    expect((await vault.scanLibrary()).adopted).toEqual([]);

    const doc = first.documents[0]!;
    expect(await vault.readCover(doc)).toBeNull();
    await vault.saveCover(doc, new Uint8Array([7, 8]));
    expect(await vault.readCover(doc)).toEqual(new Uint8Array([7, 8]));
  });
});

describe("vault id", () => {
  it("gives a vault a stable id, and adds one to vaults made before ids existed", async () => {
    const fs = new MemoryFS();
    const a = await Vault.open(fs);
    expect(a.id).toMatch(/^v_[0-9a-z]{10}$/);
    expect((await Vault.open(fs)).id).toBe(a.id);
    const old = new MemoryFS();
    await old.mkdir(".appreader");
    await old.writeText(".appreader/vault.json", '{"version":1,"created":"2026-01-01"}');
    const v = await Vault.open(old);
    expect(v.id).toMatch(/^v_/);
    expect(JSON.parse(await old.readText(".appreader/vault.json"))).toMatchObject({ created: "2026-01-01", id: v.id });
  });
});
