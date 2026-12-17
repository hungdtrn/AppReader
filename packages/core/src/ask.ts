// The learning buddy: builds the prompt for a question from search results
// (numbered sources the answer cites as [1], [2]…), and saves an exchange
// into a note's "## Discussion" section.

import type { SearchHit } from "./search";
import { linkName } from "./links";

/** A turn of the conversation shown in the panel. */
export interface AskTurn {
  role: "user" | "assistant";
  text: string;
}

/** A source given to the AI, numbered from 1 in the order shown. */
export interface AskSource {
  n: number;
  hit: SearchHit;
}

export const DISCUSSION_HEADING = "## Discussion";

/** Most passages sent with one question (they are small: ~350 tokens each). */
export const MAX_SOURCES = 8;

export const ASK_SYSTEM = `You are a learning buddy for someone reading books and keeping notes. Help them understand and think about what they read: explain, connect ideas, and ask a good question back when it helps.

Each question comes with numbered sources: passages from their books, their highlights and their notes. Base your answer on these sources when they are relevant, and cite them inline by number, like [1] or [2][3], right after the sentence they support. Only cite numbers that exist. If the sources don't cover the question, say so briefly and answer from general knowledge, without citations.

Answer in the language of the question. Be concise: a few short paragraphs at most, plain text, no headings.`;

/** Added when the reader presses Search internet. */
export const WEB_SYSTEM = `${ASK_SYSTEM}

This time you can also search the web. Search when the numbered sources don't fully answer the question, or the question is about the world beyond the book. Web pages are cited automatically from your search results: don't write numbers for them.`;

/** A page Search internet cited, as a source the answer can number and the note can link. */
export function webSource(n: number, page: { url: string; title: string | null; citedText: string }): AskSource {
  let host = page.url;
  try {
    host = new URL(page.url).hostname.replace(/^www\./, "");
  } catch {
    // keep the raw URL
  }
  return {
    n,
    hit: {
      score: 0,
      matchedBy: [],
      chunk: { id: page.url, sourceId: page.url, kind: "web", title: page.title || host, section: host, text: page.citedText, location: page.url },
    },
  };
}

function describe(hit: SearchHit): string {
  const c = hit.chunk;
  const kind = c.kind === "book" ? "Book passage" : c.kind === "highlight" ? "Their highlight" : "Their note";
  return `${kind} — ${[c.title, c.section && c.section !== c.title ? c.section : ""].filter(Boolean).join(", ")}`;
}

/**
 * The text of the user message for a question: the selected passage (if any),
 * the numbered sources, then the question.
 */
export function buildAskMessage(question: string, sources: AskSource[], selection?: string): string {
  const parts: string[] = [];
  if (selection?.trim()) parts.push(`<selected_passage>\n${selection.trim()}\n</selected_passage>`);
  if (sources.length) {
    parts.push(
      `<sources>\n${sources
        .map(({ n, hit }) => `<source n="${n}" title="${describe(hit).replace(/"/g, "'")}">\n${hit.chunk.text}\n</source>`)
        .join("\n")}\n</sources>`,
    );
  }
  parts.push(`<question>\n${question.trim()}\n</question>`);
  return parts.join("\n\n");
}

/** Numbers sources from 1, keeping the first chunk of each and at most MAX_SOURCES. */
export function numberSources(hits: SearchHit[]): AskSource[] {
  const seen = new Set<string>();
  const out: AskSource[] = [];
  for (const hit of hits) {
    if (seen.has(hit.chunk.id)) continue;
    seen.add(hit.chunk.id);
    out.push({ n: out.length + 1, hit });
    if (out.length >= MAX_SOURCES) break;
  }
  return out;
}

/** Pieces of an answer: text, and citation markers like [2]. */
export type AnswerPart = { type: "text"; text: string } | { type: "cite"; n: number };

/** Splits an answer into text and citations, keeping only citations of known sources. */
export function splitCitations(text: string, known: (n: number) => boolean = () => true): AnswerPart[] {
  // Web citations come after the sentence they support ("land. [3]"); put them before its full stop.
  text = text.replace(/([.!?;:,])((?: ?\[\d{1,2}\])+)(?=\s|$)/g, (_, mark: string, cites: string) => ` ${cites.trim()}${mark}`);
  const parts: AnswerPart[] = [];
  let last = 0;
  for (const m of text.matchAll(/\[(\d{1,2})\]/g)) {
    const n = Number(m[1]);
    if (!known(n)) continue;
    const at = m.index ?? 0;
    if (at > last) parts.push({ type: "text", text: text.slice(last, at) });
    parts.push({ type: "cite", n });
    last = at + m[0].length;
  }
  if (last < text.length) parts.push({ type: "text", text: text.slice(last) });
  return parts;
}

/** How a citation is written into a note: a [[link]] to a note or highlight, or the book and chapter. */
export function citationMarkdown(hit: SearchHit): string {
  const c = hit.chunk;
  if (c.kind === "web" && c.location) return `[${(c.title || c.location).replace(/[[\]]/g, "")}](${c.location})`;
  if (c.notePath) return `[[${linkName(c.notePath)}]]`;
  return `(${[c.title, c.section].filter(Boolean).join(", ")})`;
}

/** An answer with its [n] markers replaced by links or book references, for saving in a note. */
export function answerForNote(text: string, sources: AskSource[]): string {
  const byN = new Map(sources.map((s) => [s.n, s.hit]));
  return splitCitations(text, (n) => byN.has(n))
    .map((p) => (p.type === "text" ? p.text : ` ${citationMarkdown(byN.get(p.n)!)}`))
    .join("")
    .replace(/ +([.,;:!?])/g, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** One line of a discussion: `- **me** (2026-12-17): text`, later lines indented. */
function entry(who: "me" | "ai", text: string, date: string): string {
  const [first = "", ...rest] = text.trim().split("\n");
  return [`- **${who}** (${date}): ${first}`, ...rest.map((l) => (l.trim() ? `  ${l}` : ""))].join("\n");
}

/**
 * Appends a question and answer to the "## Discussion" section of a note
 * (created at the end if missing) and returns the new text.
 */
export function appendDiscussion(markdown: string, question: string, answer: string, date = new Date().toISOString().slice(0, 10)): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const block = [entry("me", question, date), entry("ai", answer, date)].join("\n");
  const head = lines.findIndex((l) => l.trim() === DISCUSSION_HEADING);
  if (head === -1) {
    while (lines.length && !lines[lines.length - 1]?.trim()) lines.pop();
    lines.push("", DISCUSSION_HEADING, "", block);
  } else {
    let end = head + 1;
    while (end < lines.length && !/^##?\s/.test(lines[end] ?? "")) end++;
    let at = end;
    while (at > head + 1 && !lines[at - 1]?.trim()) at--;
    const insert = [...(at === head + 1 ? [""] : []), block, ...(/^##?\s/.test(lines[at] ?? "") ? [""] : [])];
    lines.splice(at, 0, ...insert);
  }
  let out = lines.join("\n");
  if (!out.endsWith("\n")) out += "\n";
  return out;
}
