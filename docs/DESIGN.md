# AppReader — Design

A reader-first app where knowledge building happens as a side effect of reading.

> read → highlight → the app helps connect it to what you already know → a knowledge base grows without manual organising.

## Principles

1. **Reading comes first.** Nothing moves the page or takes the keyboard while you read.
2. **Highlighting is the only required action.** The note, search indexing and related-note search are automatic.
3. **You stay in control.** The app never guesses what you meant; every action is one click or one key away. The AI suggests, and nothing is linked until you click.
4. **Your data stays as plain files.** Notes are Markdown, and the vault opens in Obsidian or Logseq as-is.

## Platforms and stack

One TypeScript codebase for web and installed apps.

| Concern | Choice |
|---|---|
| Language | TypeScript first. Slow parts (indexing, sync, PDF) may move to Rust later, once measured |
| UI | React + TypeScript + Vite |
| Web | PWA (installable web app). SQLite WASM stored in OPFS (the browser's private file storage) |
| Desktop | Tauri 2 around the same UI. Native SQLite and a real vault folder |
| Mobile | Later: Tauri mobile or Capacitor around the same UI |
| Reader | foliate-js (MIT), a browser JS library: EPUB/MOBI/FB2/CBZ, plus PDF via pdf.js |
| Search index | SQLite FTS5 (BM25) + sqlite-vec (vectors) |
| Embeddings | Transformers.js (local, also runs in the browser) or an API |
| LLM | Provider-agnostic (Claude, OpenAI, Ollama, …) |
| Sync | A small sync server holding the vault (needed for web). Desktop can mirror the vault to a local folder |

### Project layout (proposed)

```
packages/
  core/      # pure TS, no UI: vault (md parse/write), chunker, indexer,
             # search, related-notes, chat/RAG, LLM providers
  reader/    # foliate-js wrapper: open, highlight, find a passage again from its quote
  ui/        # shared React: reader view, companion panel, selection toolbar
apps/
  web/       # Vite PWA
  desktop/   # Tauri shell
server/      # vault sync server
```

`core` never knows which platform it runs on. Each app plugs in two small adapters: one for storage (browser storage or the file system) and one for the database (SQLite WASM or native SQLite).

## Data model

Two kinds of record: **Document** and **Note**. Both are stored as files, and the database is only a rebuildable index.

### Document
A source you read: EPUB, PDF, web page, blog post, and so on. Each document has a **book note**, a Markdown file holding metadata, general discussion and embeds of its highlights.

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

### Note
Markdown with YAML frontmatter. **A highlight is a note** that has `quote` and `location` set, created automatically when you highlight. A standalone note has neither.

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

My take: models are always lossy.

## Related
- [[Ch2 – abstraction]]: extends this
- [[Models are compression]]

## Discussion
- **me** (2026-12-16): how does this relate to ch.2?
- **ai** (2026-12-16): It builds on [[Ch2 – abstraction]] because…
```

- **Links** are `[[wikilinks]]` in the note body (Zettelkasten style), with an optional reason after them. There is no separate link record.
- **Backlinks** are computed by the index. The note on the other end of a link is not modified.
- **Rejected suggestions** go in a small list kept on each device, not in the notes.
- **The discussion thread** is a `## Discussion` section, so it renders in Obsidian too.

### Vault layout

```
vault/
  documents/        # source files (epub, pdf, saved html)
  notes/            # one .md per highlight or standalone note
  books/            # one book note per document
  .appreader/       # index.sqlite, rejected suggestions (local, not synced)
```

## Reader UX

### Selecting text
Selecting text is just selecting. When the selection ends (mouse up, or after adjusting the touch handles), a small toolbar appears above it:

```
┌─────────────────────────────────────────┐
│ 🟡🟢🔵🟣  │  ✦ Ask  │  🔍 Search  │  ⧉ Copy │
└─────────────────────────────────────────┘
```

| Action | Result |
|---|---|
| Colour (Highlight) | Creates the highlight note; the Related list appears in the panel |
| Ask | Puts the selection into the Ask box as context and moves the cursor there. Quick options: Explain, Summarise, Translate |
| Search | Searches this book and your notes for the selection; results appear in the panel |
| Copy | Copies, including the source and page |

- **Desktop shortcuts while text is selected:** `H` highlight, `1`–`4` choose a colour, `A` ask, `S` search.
- **Dismissing:** clicking elsewhere, scrolling or turning the page closes the toolbar and leaves nothing behind.
- **Button order adapts:** a single word puts Define/Search first; a sentence or more puts Highlight/Ask first.
- **Touch:** our toolbar replaces the system menu and is placed where the thumb won't cover it.
- **Quick-highlight mode** (an optional setting, off by default): selecting highlights immediately in the default colour. The toolbar then shows Ask, Search, Change colour and Undo. Selecting a single word, or holding `Alt`/`Option`, gives a plain selection.

### Companion panel
One side panel, toggled with `⌘\`. It has **no tabs**, because switching tabs interrupts reading.

```
┌──────────────────────────────┬────────────────────────────┐
│                              │ ✎ Note: "the map is not…"  │
│     Book page (foliate)      │ Related                    │
│                              │ [🔍 Search notes to link… ] │
│  "...the map is not the      │ ☐ Models are compression   │
│   territory..." ▓▓▓▓▓        │ ☑ Ch2 – abstraction ✓      │
│                              │ ☐ Highlight · Book B p.88  │
│                              │      [ Load more ]         │
│                              │────────────────────────────│
│                              │ you: why maps?             │
│                              │ 🤖 Because… [p.34]          │
│                       [✦]    │ [ Ask or search…         ] │
└──────────────────────────────┴────────────────────────────┘
```

**Reaching it:** a floating ✦ button, `⌘K` to focus the box, or the selection toolbar.

**Related list (for one highlight):**
- **It appears automatically** at the top of the panel after you highlight.
- **It always belongs to the highlight you're focused on.** Highlighting B shows only B's related notes. Clicking an existing highlight A in the book brings A's list back, with the notes you linked ticked ✓.
- **Click an item** to write a `[[link]]` under `## Related` in the highlight's note. Click again to unlink. An optional "why?" field (typed, or suggested by the AI) writes a reason next to the link.
- **Load more** fetches the next 5 results from the same ranked list. Linked items stay pinned at the top.
- **A search box** lets you find and link any note or highlight by title or content.

**Shared Ask/Search box:**
- **One box, no modes.** Keywords run a search; a question gets a cited AI answer. `?` forces ask and `/` forces search.
- **Scope comes from what you're doing:** the selection, otherwise the chapter, falling back to the book. `@all` / `@notes` widen it. The current scope shows as one chip.
- **Results and answers appear as cards** in a single stream. Any card can be saved to a note: into the highlight's `## Discussion`, otherwise into the book note.
- **`/notes`** shows this book's notes as a card. The full notes view lives outside the reader, in the library.

**Rules for not interrupting:**
1. Citations open a preview; you only move if you click "Go there", which adds a "← Back to where I was" chip.
2. The panel never takes page-turn keys or swipes.
3. Answers stream in quietly, with no modal dialogs.
4. The panel remembers its stream for each book.

**Phone:** the panel becomes a bottom sheet that opens halfway, so the page stays visible.

### Today view
Outside the reader: highlights with no links yet, for a short review session after reading.

## Search index (derived, per device)

The `.md` files are the source of truth. The index is a cache that can be deleted and rebuilt.

- **File watcher + content hash:** only changed files are re-indexed.
- **Parsing:** frontmatter + body into fields (`title`, `quote`, `body`, `discussion`, `tags`) plus extracted `[[links]]`.
- **Chunking:**
  - Highlight notes are one chunk each.
  - Long notes are split by heading.
  - Books are split by chapter, then section, then paragraphs packed into about 300–400 tokens with about one sentence of overlap.
  - Each chunk stores its document, section title and location, so a result can jump into the reader.
  - The section path ("Book › Chapter › Section") is prepended before embedding.
- **BM25:** SQLite FTS5, with weights per field.
- **Vectors:** sqlite-vec. Records which embedding model produced each vector.
- **Hybrid:** reciprocal rank fusion (RRF) over the BM25 and vector results, with optional re-ranking by the AI.
- **Related notes for a highlight:** the query is the quote plus the words around it, searched against notes only, excluding the note itself. Results are paged for Load more.
- **Chat retrieval:** search small chunks, then expand each hit to its neighbouring chunks.
- **Text extraction:** EPUB/HTML from foliate-js structure, web pages with Readability, PDF with pdf.js (Marker or Docling later for messy PDFs).

## v1 scope

| In v1 | Later |
|---|---|
| EPUB + PDF reader, selection toolbar, highlights | Web articles and blogs (Readability), video |
| Highlight → Markdown note | Graph view |
| Related list with linking, Load more and search | Spaced-repetition review |
| Companion panel: shared Ask/Search box | Mobile apps |
| Web + desktop | Rust core, CRDT merging |

## Open questions

1. Web first or desktop first. This decides when the sync server is needed.
2. AI provider for v1: your own API key, Ollama, or both.
3. Embeddings: computed on the device or by an API.
4. Whether the panel opens automatically when you highlight while it's closed.

## Prior art

- **ReadAny** (GPL-3.0): reference for hybrid RAG, the reading agent and sync. Its ideas are borrowed, but no code is copied.
- **foliate-js** (MIT): the reader engine.
- **Logseq**: highlights as blocks with `hl-page` / `hl-color` properties.
- **Omnivore / Readwise Obsidian plugins**: highlight-to-Markdown templates with `^block-id`.
- **Hypothesis / W3C Web Annotation**: storing a quote, its surrounding text and its position, so highlights survive changes to the document.
- **Smart Connections, Reor, qmd**: semantic search over a Markdown vault.
- **Readwise Reader**: daily review, the "connect related highlights" button and auto-highlight.
- **Kindle, Apple Books**: the selection toolbar pattern.
