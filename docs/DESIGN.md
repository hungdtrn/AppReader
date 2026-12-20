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
| Web | The same UI in Chrome/Edge, opening a real vault folder (File System Access API); browser storage (OPFS) for trying it out |
| Desktop (main v1 target) | Tauri 2 around the same UI, for Windows, macOS and Linux. Native file access to the vault folder |
| Mobile | v2: Tauri mobile or Capacitor around the same UI |
| Reader | foliate-js (MIT), a browser JS library: EPUB/MOBI/FB2/CBZ, plus PDF via pdf.js |
| Search index | MiniSearch (BM25-style keywords) + vectors in memory, saved in IndexedDB; SQLite FTS5 + sqlite-vec if the library outgrows it |
| Embeddings | Transformers.js (local, also runs in the browser) or an API |
| LLM | Provider-agnostic (Claude, OpenAI, Ollama, …) |
| Sync | v1: any folder-sync tool (iCloud, Dropbox, Syncthing, Git). v2: a small sync server, needed for the phone app |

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
book: "[[Science and Sanity]]"  # link to the book note, so Obsidian can follow it
chapter: "Chapter 1"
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
- **Your thoughts** are the text between the quote and the first `## ` section. The app edits only that part, so sections added later (or by hand) stay.
- **The book note** gets a `## Highlights` section listing `![[note]]` embeds, so the book's page in Obsidian shows every highlight.
- **Notes are written one change at a time per file**, so saving your place and adding a highlight can't overwrite each other.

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

**As built in v1 (milestone 6):**
- Enter decides: a question (ends in `?`, or starts with a question word in English or Vietnamese) asks; anything else searches. `?` forces ask, `/` forces search, and the **Ask** button always asks.
- Scope is the **Everywhere / This book** chip. Toolbar **Ask** on selected text adds an "About: …" chip, and that passage is sent with the question.
- The app finds up to 8 passages (the same hybrid search), numbers them, and sends them with the question. The answer cites them as ① ②; clicking one previews the passage, with "Go there".
- The last 6 questions and answers go along, so follow-ups work. "New conversation" clears it. Each book keeps its own conversation while the app is open.
- **Save to note** appends `- **me** (date): …` and `- **ai** (date): …` under `## Discussion` in the focused highlight's note, or the book note. Citations become `[[note]]` links or "(Book, Chapter)".
- **AI settings:** Claude with your own Anthropic API key (default), or any OpenAI-compatible server such as Ollama or LM Studio. The key is stored on this device only (app storage, never in the vault), and requests go straight from the app to the service.
- **Search internet** (button beside Ask): the same request plus Claude's web search tool (`web_search_20260318`, at most 5 searches). The book's passages are still sent; cited web pages are numbered after them and previewed in the panel (quote and address, never a browser). Saved notes link them as `[Title](url)`. A paused long search (`pause_turn`) is resumed up to 3 times. Needs the Claude provider.
- Not yet: chapter scope, `@all`/`@notes`, `/notes`, and quick prompts (Explain, Summarise, Translate).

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

- **Change detection:** each book and note is re-indexed only when its size or modified time changes. The app checks on start, when a book is added, after it writes a note, and whenever the window gets focus (which catches edits made in Obsidian).
- **Parsing:** frontmatter + body into fields (`title`, `quote`, `body`, `discussion`, `tags`) plus extracted `[[links]]`.
- **Chunking:**
  - Highlight notes are one chunk each.
  - Long notes are split by heading.
  - Books are split by chapter, then section, then paragraphs packed into about 300–400 tokens with about one sentence of overlap.
  - Each chunk stores its document, section title and location, so a result can jump into the reader.
  - The section path ("Book › Chapter › Section") is prepended before embedding.
- **Keywords:** MiniSearch (BM25-style ranking) in TypeScript, with accents folded so "ban do" finds "bản đồ".
- **Vectors:** kept in memory and searched by cosine similarity, with a minimum similarity per model. The index records which embedding model produced the vectors and re-embeds if it changes.
- **Model:** multilingual-e5-small (384 dimensions, quantised), run on the device in a Web Worker with Transformers.js. It downloads once (about 120 MB) and is cached. Tests use a small built-in hash embedder instead.
- **Storage:** the whole index is saved per vault in IndexedDB on each device, never in the vault.
- **Why not SQLite yet:** the same code then runs in the browser and the desktop app with no native parts, and a library of a few hundred books is small enough to search in memory. FTS5 and sqlite-vec remain the plan if that stops being true.
- **Hybrid:** reciprocal rank fusion (RRF) over the BM25 and vector results, with optional re-ranking by the AI.
- **Related notes for a highlight:** the query is the quote plus the words around it, searched against notes only, excluding the note itself. Results are paged for Load more.
- **Chat retrieval:** search small chunks, then expand each hit to its neighbouring chunks.
- **Text extraction:** EPUB/HTML from foliate-js structure, web pages with Readability, PDF with pdf.js (Marker or Docling later for messy PDFs).

## v1 scope

| In v1 | Later |
|---|---|
| EPUB + PDF reader, selection toolbar, highlights | Web articles and blogs (Readability), video |
| Highlight → Markdown note | Notes workspace: notes list, editor, `[[` autocomplete, backlinks, rename; graph view |
| Related list with linking, Load more and search | Spaced-repetition review |
| Companion panel: shared Ask/Search box | Mobile apps |
| Desktop (Windows, macOS, Linux) + web in Chrome/Edge | Sync server, Rust core, CRDT merging |

## Decisions since the first draft

- **Desktop is the main v1 target** (Windows, macOS, Linux, through Tauri). The same UI also runs in Chrome/Edge, which can open a real vault folder. There is no server in v1.
- **Phone app and sync server move to v2.** In v1, sync the vault folder with any folder-sync tool.
- **Builds run on GitHub Actions:** checks run on every push, and installers are built for version tags.
- **AI:** you bring your own API key. Claude is the default, plus any OpenAI-compatible endpoint (which also covers Ollama).
- **Embeddings** are computed on the device with a multilingual model (e.g. `multilingual-e5-small`), so Vietnamese and English notes are searched together. An API is optional.
- **Notes workspace waits for v2.** In v1, notes are browsed and edited in Obsidian (or any editor); the vault folder opens there as-is.
- **Every milestone ships with end-to-end tests** for the real desktop app (Linux, driven through its own folder dialog) and the web app, run in CI.
- **Panel closed when you highlight:** on wide windows it opens automatically. On narrow windows, a "N related" hint appears next to the highlight.

## v1 milestones

1. Skeleton: monorepo, desktop shell, opening a vault, library, CI. ✅
2. Reader: EPUB + PDF via foliate-js, remember your place, selection toolbar. ✅
3. Highlights: highlight → Markdown note, shown again on reopen, found again from the quote. ✅
4. Index and search: chunking, keyword + meaning search (on-device model), search panel. ✅
5. Related list: shown after each highlight, click to link, Load more, search to link. ✅
6. Ask/Search box: chat with citations, scope, saving to a note. ✅
   Also built: **Ask AI with the web** (Claude's web search tool, answers cite web pages inline). Currently labelled "Search internet"; it becomes "Ask AI with web" when the built-in search below lands.

## After v1: built-in web search (done)

"Search internet" means a real search page, not an AI. The panel's **Search internet** button (and **Web**, or `W`, on selected text) switches the panel to a web page; **← Chat** goes back. The AI version is a separate button, **Ask AI with web**.
- **Desktop:** a real browser view (a Tauri child webview, `apps/desktop/src-tauri/src/web.rs`; needs Tauri's `unstable` feature) placed exactly over the panel's web area, with back, forward, reload and an address/search bar. Engines: Google (default), DuckDuckGo, Bing, SearXNG, or any address with `%s`. Links, including ones meant for a new tab, open in the same view. It hides when you go back to the chat, close the panel, open the engine settings or leave the book. The panel widens to 480px while it shows a page.
- **Security:** websites in the view get no access to the app. No capability lists remote URLs, so every app command and plugin call from a web page is refused. The desktop tests load a page that tries `web_state` and reading a file, and check that both are refused.
- **Web version:** only your own SearXNG (or a custom page that allows framing) can be shown, in a sandboxed iframe. It asks for the address the first time. Google, DuckDuckGo and Bing refuse to be framed, so with those the search opens in a new tab. Google's embeddable Programmable Search can no longer search the whole web for new engines (since Jan 2026).
- Tested on 2026-12-18 with the official SearXNG container: it sends no X-Frame-Options or frame-ancestors header by default, so it shows in an iframe. Setup: `docs/searxng.md`.

## After v1: reading settings (done)

The **Aa** button in the reader opens one popover (A− / A+ stay in the toolbar for quick size changes):
- **Theme:** match system, light, sepia or dark. It colours the whole app and the book's text; PDFs keep their own colours, inverted in the dark theme.
- **Book text:** font (the book's own, serif or sans; system fonts only, nothing downloaded), size, line spacing, alignment (the book's or justified).
- **Page:** margins, page width, one column or two on wide windows, and **Pages or Scroll**.
- Stored per device (`appreader.reading` in local storage), the same for every book, not in the vault. "Reset to defaults" undoes everything.

## After v1: footnotes and links (done)

- **Footnote and endnote links** (`epub:type="noteref"`, `role="doc-noteref"`, or a superscript link to a short block) show the note's text in a popup by the link. **Go to note** jumps there with "Back to where I was". Only the note's plain text is shown; nothing from the book runs.
- **Other links in the book** jump there, with "Back to where I was".
- **Web links** open in the panel's built-in web view on desktop, and in a new tab in the web version.

## After v1: time left, focus mode, typing into a highlight (done)

- **Time left:** the footer shows the minutes left in the chapter (from foliate's estimate of about 1600 characters a minute); hovering shows the time left in the book. Not shown for PDFs.
- **Focus mode:** `F` (or Aa → Focus mode) fades out the top and bottom bars and the page-turn buttons without moving the page; they come back while the mouse is over them. `Esc` leaves.
- **Typing straight into a new highlight's note:** after highlighting, just start typing: the card opens with the text in its note box, and the rest of the keys go there. Keys typed before the highlight is even saved are kept. It ends when the card closes, the page turns or you click in the book.

## After v1: look up (done)

- **Look up** (`L`, or the toolbar's Look up, first for a single word) opens a popup by the selected text, without leaving the page.
- **Meaning:** for a word or short phrase (up to three words), definitions from Wiktionary's free API (`/api/rest_v1/page/definition/<word>`), entries in the book's language first, then English. No key needed. Definitions arrive as HTML and are shown as plain text; nothing in them runs. **More on Wiktionary** opens the word's page in the panel's web view (desktop) or a new tab (web).
- **Translation:** with the AI provider you set up (Claude or OpenAI-compatible, e.g. a local Ollama), into the language you choose in the popup (kept on this device). The default is your system language, or English when the book is already in it. Without AI set up, the popup offers **Set up AI**, which opens AI settings in the side panel.

## Next (planned, older notes)

v1 is complete.

## v2: sync and phone

Decided: AppReader runs its own small sync server (not WebDAV, not a hosted
service), and the server keeps the vault as a plain folder (not CouchDB).
Design, protocol and every edge case: [SYNC.md](SYNC.md).

1. **Sync server and sync engine** (done): `apps/server`, `packages/core/src/sync`, tested with several simulated devices against the real server, including randomised races.
2. **Sync in the desktop and web apps** (done): Sync button with status in the library and reader bars; connect with the admin key (the device gets its own key); syncs on open, after edits, on changes from other devices (the server's event stream) and every minute; paused deletions and conflict copies are shown with what to do. End-to-end tests: two browser profiles and the desktop app with the real server.
3. **Docker image and setup guide** (done): `apps/server/Dockerfile`, `deploy/docker-compose.yml` (with SearXNG as an option), [SYNC-SETUP.md](SYNC-SETUP.md); CI builds and starts the image; releases publish it to ghcr.io for amd64 and arm64.
4. **Android app** (Tauri mobile): the same UI in Tauri's Android shell. The vault lives in the app's own storage (no folder to pick) and arrives by sync. Phone layout: the panel is a sheet over the bottom of the page, the selection toolbar wraps to fit, tap targets are at least 40px. CI builds a debug APK and drives it in an Android emulator (`apps/web/e2e-android`): library, adding a book, reading, highlighting, syncing with a real server, restarting. Phone-size browser tests (`apps/web/e2e/phone.e2e.mjs`) check the layout on every push. Releases attach a signed APK. Phones whose Android System WebView isn't up to date lack some newer JavaScript built-ins the reader uses (`Object.groupBy`, `Promise.withResolvers`, …); `apps/web/public/polyfills.js` adds them in the page and in the PDF worker, and the phone suite removes them before the app starts to keep this tested. Search internet on a phone uses SearXNG in the panel (the desktop's built-in browser view is desktop-only).
5. **iPhone** (optional): not started. Needs an Apple developer account ($99/year) for signing, and a macOS runner to build. The Tauri shell and phone layout are shared, so most of the work is signing and an iOS test run.

Moved to v3: the Obsidian-like notes workspace (notes view, editor, backlinks, graph), the "Today" review, web articles.

## v3: read later

Save web pages to read later, like Raindrop or Pocket, and read them like a
book: highlights, notes, related notes, Ask.

- **A saved page is a Document** with `format: html`: `documents/<title>.html`
  is a self-contained clean copy (pictures inside as data URLs, no scripts),
  and `books/<title>.md` its note, with `url`, `site`, `excerpt`, `minutes`,
  `status: unread | archived`, `tags` and `saved`. Obsidian sees the same
  note as for a book.
- **Cleaning** uses Mozilla's Readability (as Firefox's reader view), then an
  allow-list of tags and attributes. Addresses are normalised (tracking
  parameters and `#…` dropped), so the same page is never saved twice.
- **Who downloads the page:** the browser extension sends the page as shown
  (pages behind a sign-in work); otherwise the sync server downloads it
  (`POST /api/articles`), or the desktop and phone apps do when no server is
  connected. The web version can't download other sites' pages (browsers
  don't allow it) and says so.

1. **Saving pages** (done): `packages/core/src/article.ts` (extract, clean,
   pictures, save), the server's `/api/articles`, tested with a stand-in
   website (`tests/fake-web`).
2. **Articles in the apps** (done): saved pages open in the reader (contents
   from their headings, highlights, search, Ask); the library has **All,
   Books, Read later, Archive**; **Archive** in the reader; **Add link** in the
   library. Desktop, web, phone-size and Android end-to-end tests.
3. **Browser extension** (done): `apps/extension`, Manifest V3 for Chromium
   browsers and Firefox. Toolbar popup with tags and "already saved", right-
   click Save page / Save link, Alt+Shift+S, options page to connect with the
   admin key. End-to-end tests load it into Chromium with a real server.
   Releases attach zips; not in the stores yet ([EXTENSION.md](EXTENSION.md)).

Still later: the Obsidian-like notes workspace, the "Today" review,
highlighting on live web pages from the extension, and store listings.

## v4: notes workspace

The notes view sits next to the Library: an Obsidian-style workspace over the
same vault, so nothing new is stored or synced (core: `packages/core/src/notes.ts`).

- **Graph first.** Notes opens on the graph (sigma.js on graphology, laid out
  with ForceAtlas2): every note is a dot, sized by its number of links,
  coloured by kind (my notes, highlights, books and pages). Point at a dot to
  see its links, click it to open the note. The graph follows the list's
  filters and can hide notes without links. On a phone the list comes first.
- **Explorer:** filter by text, kind and `#tag`; newest first.
- **Note pane:** the note as formatted Markdown (scripts removed), Edit with
  `[[` suggestions (matching titles, inserting the file name, which is what
  links resolve by), Open in book for highlights, backlinks with the line that
  links here, "Not written yet" for links to missing notes (click to create),
  and a local graph (1 or 2 links away).
- **Rename** rewrites every `[[link]]` and `![[embed]]` to the note, keeping
  `|alias`, `#heading` and folders; it never overwrites another note, and a
  book's note keeps the book's name.
- Links resolve as in Obsidian: by file name, case ignored, shortest path
  wins.

## UI review loop

A separate reviewer looks at desktop and phone screenshots from the test runs
each round; the findings are fixed, tested, and the next round starts from new
screenshots. First fix: on Android 15+ (edge to edge) the app's bars went under
the status bar; the window's content is now padded by the system bars,
cut-out and keyboard (scripts/android/patch_local_network.py), checked by the
Android test A1b on an Android 15 emulator.

Screenshots for a round: `pnpm --filter @appreader/web build`, then
`node apps/web/e2e/ui-capture.mjs <folder>` (every main screen on a 1366×860
window and a Pixel 7). Decisions kept across rounds: clicking a Related row
links it (the owner's spec), and on a wide screen the panel sits beside the
book (the page reflows; that is the side-by-side layout asked for).

Round 2 changes: a bar after highlighting on a phone that opens the Related
list; Link/Linked pills; snippet marks skip little words; one-row selection
toolbar on phones; AI settings as a dialog; the reader bar's "✦ Ask"; phone
library in two columns; notes and graph full screen on phones.

## Prior art

- **ReadAny** (GPL-3.0): reference for hybrid RAG, the reading agent and sync. Its ideas are borrowed, but no code is copied.
- **foliate-js** (MIT): the reader engine.
- **Logseq**: highlights as blocks with `hl-page` / `hl-color` properties.
- **Omnivore / Readwise Obsidian plugins**: highlight-to-Markdown templates with `^block-id`.
- **Hypothesis / W3C Web Annotation**: storing a quote, its surrounding text and its position, so highlights survive changes to the document.
- **Smart Connections, Reor, qmd**: semantic search over a Markdown vault.
- **Readwise Reader**: daily review, the "connect related highlights" button and auto-highlight.
- **Kindle, Apple Books**: the selection toolbar pattern.

**Round 4** (reviewer: "calm and mostly polished"): side-panel buttons on one
row (Ask · AI + web · Web search); phone graph names shortened to fit; the
highlight card has finger-sized controls with Delete set apart; the
"Link it to related notes" bar is lighter and hides while the card is open;
highlight results drop the date prefix; unread books show no progress bar;
local graph depth reads Direct / 2 steps; Look up's language picker matches
the other dropdowns. Left for later: generated covers, one segmented control
for the three Ask buttons.

**Round 5** (reviewer: "reading surfaces are solid; the new Sync dialog is
the weakest part"): the Sync dialog has one Sign in | Create account switch,
"Forgot password?" under the password, clearer fields, a shorter intro, and
no keyboard popping up on phones; dialogs on phones come up from the bottom,
clear of the status bar; the Ask field's clear button no longer touches the
text; the highlight card's buttons stay on one line on phones; a note's
tag-only line isn't repeated under its tag buttons; Align reads Left /
Justify; Focus mode is an on/off switch; a tall phone graph is turned to fill
the screen. The capture now includes dark theme and the Sync dialog. Left for
later: docking the highlight card as a bottom sheet on phones, word-snapped
selections, sigma label collisions on small screens.

## Accounts (invite-only)

The sync server has accounts: each person signs in with a username and
password and has their own vault on the server. Nobody can sign up without an
invite code from an admin; the first account is made with a setup code the
server prints when it starts. Admins invite people, give reset codes for
forgotten passwords, and turn accounts off, in the app (**Sync → People on
this server**) or on the command line. Each device signs in separately and
can be signed out from any other. A server from before accounts keeps working:
its vault becomes the first account's, and its old admin key claims it.
Setup: [SYNC-SETUP.md](SYNC-SETUP.md).
