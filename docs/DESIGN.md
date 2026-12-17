# AppReader — Design

A reader-first app where knowledge building happens as a side effect of reading.

> read → highlight → the app helps connect it to what you already know → a knowledge base grows without manual organising.

## Principles

1. **Reading comes first.** Suggestions appear quietly at the side and never interrupt.
2. **Highlighting is the only required action.** The note, search indexing and link suggestions are automatic.
3. **You stay in control.** The AI suggests; nothing is linked until you accept.
4. **Your data stays as plain files.** Notes are Markdown, and the vault opens in Obsidian or Logseq as-is.

## Core loop

```
Read ──▶ Highlight ──▶ note created instantly
                          │
                          ▼
            Side panel: "Related to 3 of your notes"
            • [[Models are compression]] — "extends this"   [Link] [✕]
                          │
                          ▼
            Optional: write a thought / ask the learning buddy
            (thread on the highlight, saved into the note)
```

Plus a **Today** view: highlights not yet linked and suggestions you skipped, for a short review after reading.

## Data model

Two kinds of record, both stored as files. A database holds only a rebuildable index.

### Document
A source you read: EPUB, PDF, web page, blog post, and so on.

```ts
interface Document {
  id: string
  type: "epub" | "pdf" | "web" | ...
  title: string
  author?: string
  source: string      // file path or URL
  progress: number
}
```

Each document also gets a **book note**, a Markdown file holding metadata, general discussion and embeds of its highlights.

### Note
Markdown with YAML frontmatter. A highlight is a note that has `quote` and `location` set. A standalone note has neither.

```markdown
---
id: n_8f3a
type: highlight            # highlight | note | document
document: d_12
quote: "the map is not the territory"
location: "epubcfi(/6/14!/4/2,/1:0,/1:28)"   # or "page=12;rect=..."
before: "...words just before..."            # helps find the passage again
after: "...words just after..."
color: yellow
tags: [epistemology]
created: 2026-12-16
---
> the map is not the territory

My take: models are always lossy. Extends [[Models are compression]].

## Discussion
- **me** (2026-12-16): how does this relate to ch.2?
- **ai** (2026-12-16): It builds on [[Ch2 – abstraction]] because…
```

- **Links** are `[[wikilinks]]` in the note body, with the reason written next to them (Zettelkasten style). There is no separate link record.
- **Backlinks** are computed by the index.
- **Link suggestions** are never stored. When you accept one, a `[[link]]` and its reason are written into the note. Rejected suggestions go in a small list kept on each device.
- **The discussion thread** is a `## Discussion` section in the note, so it renders in Obsidian too.

### Vault layout

```
vault/
  documents/        # source files (epub, pdf, saved html)
  notes/            # one .md per highlight or standalone note
  books/            # one book note per document
  .appreader/       # index.sqlite, rejected suggestions (local, not synced)
```

## Search index (derived, per device)

The `.md` files are the source of truth. The index is a cache that can be deleted and rebuilt.

- **File watcher + content hash:** only changed files are re-indexed.
- **Parsing:** frontmatter + body into fields (`title`, `quote`, `body`, `discussion`, `tags`) plus extracted `[[links]]`.
- **Chunking:**
  - Highlight notes are one chunk each.
  - Long notes are split by heading.
  - Books are split by chapter, then section, then paragraphs packed into about 300–400 tokens with about one sentence of overlap.
  - Each chunk stores its document, section title and location, so a search result can jump into the reader.
  - The section path ("Book › Chapter › Section") is prepended before embedding.
- **BM25:** SQLite FTS5, with weights per field.
- **Vectors:** sqlite-vec. Embeddings are computed locally with Transformers.js, or by an API. Records which model produced each embedding.
- **Hybrid:** reciprocal rank fusion (RRF) over the BM25 and vector results, with optional re-ranking by the AI.
- **Chat retrieval:** search small chunks, then expand each hit to its neighbouring chunks before sending them to the model.

## Tech stack (proposed)

| Concern | Choice |
|---|---|
| Shell | Tauri 2 (desktop first) |
| UI | React + TypeScript + Vite |
| Reader | foliate-js (MIT): EPUB/MOBI/FB2/CBZ, plus PDF via pdf.js |
| Storage | Markdown vault + SQLite index (FTS5 + sqlite-vec) |
| Embeddings | Transformers.js (local) or an API |
| LLM | Provider-agnostic (Claude, OpenAI, Ollama, …) |
| Sync (v1) | Any folder-sync tool (iCloud, Syncthing, Dropbox, Git) |

## v1 scope

| In v1 | Later |
|---|---|
| EPUB + PDF reader, highlights | Web articles and blogs (Readability), video |
| Highlight → Markdown note | Graph view |
| Related-notes panel, one-click linking | Spaced-repetition review |
| Buddy chat on a highlight or a book | Mobile app |
| Desktop (Tauri) + folder sync | Our own sync server, CRDT merging |

## Prior art

- **ReadAny** (GPL-3.0): reference for hybrid RAG, the reading agent and sync. Its ideas are borrowed, but no code is copied.
- **foliate-js** (MIT): the reader engine.
- **Logseq**: highlights as blocks with `hl-page` / `hl-color` properties.
- **Omnivore / Readwise Obsidian plugins**: highlight-to-Markdown templates.
- **Hypothesis / W3C Web Annotation**: storing a quote, its surrounding text and its position, so highlights survive changes to the document.
- **Smart Connections, Reor, qmd**: semantic search over a Markdown vault.
- **Readwise**: daily review and its "connect related highlights" button.
