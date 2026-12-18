import { describe, expect, it } from "vitest";
import { conflictCopyName } from "./engine";
import { mergeLines, mergeMarkdown } from "./merge";

describe("mergeLines", () => {
  const base = "a\nb\nc\nd\ne";
  it("takes the only side that changed", () => {
    expect(mergeLines(base, base, "a\nB\nc\nd\ne")).toEqual({ text: "a\nB\nc\nd\ne", clean: true });
    expect(mergeLines(base, "a\nB\nc\nd\ne", base)).toEqual({ text: "a\nB\nc\nd\ne", clean: true });
  });
  it("combines changes to different lines", () => {
    expect(mergeLines(base, "A\nb\nc\nd\ne", "a\nb\nc\nd\nE")).toEqual({ text: "A\nb\nc\nd\nE", clean: true });
  });
  it("combines additions in different places", () => {
    const r = mergeLines(base, "a\nnew1\nb\nc\nd\ne", "a\nb\nc\nd\ne\nnew2");
    expect(r).toEqual({ text: "a\nnew1\nb\nc\nd\ne\nnew2", clean: true });
  });
  it("accepts the same change on both sides", () => {
    expect(mergeLines(base, "a\nX\nc\nd\ne", "a\nX\nc\nd\ne").clean).toBe(true);
  });
  it("reports changes to the same line", () => {
    expect(mergeLines(base, "a\nX\nc\nd\ne", "a\nY\nc\nd\ne").clean).toBe(false);
  });
  it("reports one side editing a line the other deleted", () => {
    expect(mergeLines(base, "a\nX\nc\nd\ne", "a\nc\nd\ne").clean).toBe(false);
  });
  it("reports two additions at the same spot", () => {
    expect(mergeLines(base, "a\nb\nc\nd\ne\nx", "a\nb\nc\nd\ne\ny").clean).toBe(false);
  });
  it("handles a deletion on one side and an edit elsewhere", () => {
    expect(mergeLines(base, "a\nc\nd\ne", "a\nb\nc\nd\nE")).toEqual({ text: "a\nc\nd\nE", clean: true });
  });
});

describe("mergeMarkdown", () => {
  const note = (fm: string, body: string) => `---\n${fm}---\n\n${body}`;

  it("merges frontmatter fields and body lines separately", () => {
    const base = note("color: yellow\ntags: []\n", "> quote\n\nmy thought\n");
    const ours = note("color: green\ntags: []\n", "> quote\n\nmy thought\n");
    const theirs = note("color: yellow\ntags: []\n", "> quote\n\nmy thought\n\n## Related\n- [[X]]\n");
    const r = mergeMarkdown(base, ours, theirs);
    expect(r.clean).toBe(true);
    expect(r.text).toContain("color: green");
    expect(r.text).toContain("- [[X]]");
  });

  it("E20: the most recently read position wins, with no conflict", () => {
    const base = note("title: Book\nprogress: 0.1\nposition: a\nread_at: 2026-12-01T10:00:00.000Z\n", "# Book\n");
    const ours = note("title: Book\nprogress: 0.5\nposition: b\nread_at: 2026-12-02T10:00:00.000Z\n", "# Book\n");
    const theirs = note("title: Book\nprogress: 0.3\nposition: c\nread_at: 2026-12-03T10:00:00.000Z\n", "# Book\n");
    const r = mergeMarkdown(base, ours, theirs);
    expect(r.clean).toBe(true);
    expect(r.text).toBe(theirs);
    expect(mergeMarkdown(base, theirs, ours).text).toBe(theirs);
  });

  it("E20 without a common version: still no conflict when only the position differs", () => {
    const a = note("title: Book\nprogress: 0.5\nposition: b\nread_at: 2026-12-02T10:00:00.000Z\n", "# Book\n");
    const b = note("title: Book\nprogress: 0.3\nposition: c\nread_at: 2026-12-01T10:00:00.000Z\n", "# Book\n");
    expect(mergeMarkdown(null, a, b)).toEqual({ text: a, clean: true });
  });

  it("reports the same field changed differently", () => {
    const base = note("color: yellow\n", "x\n");
    expect(mergeMarkdown(base, note("color: green\n", "x\n"), note("color: blue\n", "x\n")).clean).toBe(false);
  });

  it("keeps hand-written YAML untouched when one side's frontmatter is the result", () => {
    const base = note("# my comment\ncolor: 'yellow'\n", "a\n");
    const ours = note("# my comment\ncolor: 'yellow'\n", "a\nb\n");
    const theirs = note("# my comment\ncolor: 'yellow'\n", "z\na\n");
    expect(mergeMarkdown(base, ours, theirs)).toEqual({ text: note("# my comment\ncolor: 'yellow'\n", "z\na\nb\n"), clean: true });
  });

  it("different notes with no common version are a conflict", () => {
    expect(mergeMarkdown(null, "one\n", "two\n").clean).toBe(false);
  });

  it("plain text without frontmatter merges by line", () => {
    expect(mergeMarkdown("a\nb\nc", "A\nb\nc", "a\nb\nC")).toEqual({ text: "A\nb\nC", clean: true });
  });
});

describe("conflictCopyName", () => {
  const when = new Date(2026, 11, 18, 9, 5);
  it("adds the date and time before the extension", () => {
    expect(conflictCopyName("notes/Idea.md", when)).toBe("notes/Idea (conflict 2026-12-18 0905).md");
    expect(conflictCopyName("documents/Book.v2.epub", when, 2)).toBe("documents/Book.v2 (conflict 2026-12-18 0905 2).epub");
    expect(conflictCopyName("README", when)).toBe("README (conflict 2026-12-18 0905)");
  });
});
