# AppReader

A reader-first app where knowledge building happens as a side effect of reading: highlight a passage, and the app helps you connect it to what you already know. Notes are plain Markdown in a folder you own, and that folder opens in Obsidian too.

See [docs/DESIGN.md](docs/DESIGN.md) for the design.

## Status

- **Milestone 1 (skeleton):** open a vault folder, add books, see your library. ✅
- **Milestone 2 (reader):** read EPUB, PDF, MOBI/AZW3, FB2 and CBZ; title, author and cover read from the book; contents, text size, PDF fit; your place is saved in the book note; selection toolbar (Copy works; Ask and Search arrive in milestones 4–6). ✅
- **Milestone 3 (highlights):** highlight in EPUB and PDF; each highlight is a Markdown note in `notes/`, embedded in the book note; click a highlight to write your thoughts, change its colour or delete it; a Highlights list per book; highlights are found again from their quote when the book file changes; optional quick-highlight. ✅
- **Milestone 4 (search):** a search panel beside the book (Search button, Ctrl+K, or Search on selected text) finds passages in every book, your highlights and any Markdown note in the vault, by keywords and by meaning; accents don't matter; click a result to jump there, with "Back to where I was"; "This book" scope and Load more. The meaning model (about 120 MB) downloads on first use and runs on your computer. ✅
- **Milestone 5 (related notes):** after you highlight, the side panel opens (on wide windows) with notes and highlights related to it. Click one to link it: the highlight's note gets `- [[Note]]` under `## Related`, which Obsidian follows; click again to unlink. Load more, or find any note by name to link it. Clicking a highlight later shows its list again, with its links ticked. On narrow windows, the highlight card has a Related button. ✅
- **Milestone 6 (ask the learning buddy):** type a question in the side panel's box (or select text and press Ask) and the app answers from your books and notes, citing the passages it used; click a citation to see it, then "Go there". Short words still just search. **Save to note** puts the question and answer under `## Discussion` in the highlight's note (or the book note). Works with Claude (your own Anthropic API key) or any OpenAI-compatible server such as Ollama. Set it up under **AI settings** in the panel; the key stays on your computer, not in the vault. ✅
- **Reading settings (Aa):** theme (system, light, sepia, dark), font, text size, line spacing, margins, page width, one or two columns, pages or scrolling, justified text. Kept on this device for every book.
- **Footnotes and links:** a footnote link shows the note in a popup by the link; other links jump there with "Back to where I was"; web links open in the side panel (desktop).
- **Time left, focus mode, typing into a highlight:** the footer shows the minutes left in the chapter. `F` hides the bars for distraction-free reading (`Esc` leaves). After highlighting, just start typing: the text goes into the highlight's note.
- **Look up:** select a word and press **Look up** (or `L`): its meaning from Wiktionary and a translation (with your AI provider) appear by the word. Longer passages get just the translation. Choose the language in the popup.
- **Search internet:** the **Search internet** button (or **Web** / `W` on selected text) shows a real search page in the side panel, beside the book, with no AI. The desktop app can show Google, DuckDuckGo, Bing, SearXNG or any search address (⚙ in the panel). The web version can only show your own SearXNG inside the panel (`docs/searxng.md`); other engines open in a new tab. Web pages there can't reach your files or the app.
- **Ask AI with web:** the AI searches the web and answers in the conversation (Claude only; each search adds about a cent to your API bill). Pages it used are numbered after your book's passages; click one to see the quoted text and its address. Save to note keeps them as Markdown links.

- **Sync and phone (v2):** keep the vault the same on all your devices, including an Android phone, through a small sync server you run yourself (Docker; [setup](docs/SYNC-SETUP.md)). Click **Sync** in the library, enter the server's address and admin key. Only changes travel; notes edited on two devices are merged line by line, and anything that can't be merged is kept as a conflict copy; large deletions pause and ask. How it works: [docs/SYNC.md](docs/SYNC.md).

- **Read later (v3):** save web pages as clean articles with their pictures and read them like a book: highlight, take notes, Ask. Save from the browser with the AppReader extension (Chrome, Edge, Firefox; [install](docs/EXTENSION.md)), with **Add link** in the library, or on Android from any app's **Share** menu (Share → AppReader). The library shows **All, Books, Read later, Archive**; **Archive** in the reader marks a page read. Needs the sync server for the extension and the web version; the desktop and phone apps can also download pages themselves.

Reader keys: ← → turn pages, Space/Page Down next, Page Up previous, F focus mode. With text selected: H highlight, 1–4 colour, A ask, S search, W search the web, L look up, Esc cancel; then type to write the highlight's note. Ctrl+K search or ask, Ctrl+\\ show or hide the side panel.

## Tests

```bash
pnpm test                                   # unit tests (packages/core) and sync server + multi-device sync tests (apps/server)
SYNC_STRESS=200 pnpm --filter @appreader/server test   # plus 400 extra random race runs
pnpm --filter @appreader/web build && pnpm --filter @appreader/web e2e        # web app in Chromium
pnpm --filter @appreader/desktop tauri build --debug --no-bundle && pnpm --filter @appreader/desktop e2e   # real desktop app (Linux)
```

`pnpm --filter @appreader/extension e2e` tests the browser extension in Chromium with a real sync server.

The desktop tests need Xvfb, webkit2gtk-driver, xdotool and `cargo install tauri-driver`. CI runs all three on every push.

## Project layout

```
packages/core/   platform-independent logic: vault, Markdown + frontmatter, paths
apps/web/        the UI (React + Vite); runs in the browser and inside the desktop app
apps/web/public/foliate-js/   vendored e-book renderer (MIT), see VENDORED.md
apps/desktop/    Tauri shell: desktop (Windows, macOS, Linux) and Android
apps/server/     sync server (Node, plain vault folder + SQLite), see docs/SYNC.md
deploy/          Docker Compose for the sync server (+ optional SearXNG), see docs/SYNC-SETUP.md
docs/            design notes
```

## A vault

A vault is a normal folder:

```
documents/     your book files (epub, pdf, …)
books/         one Markdown note per book (metadata and reading position in frontmatter)
notes/         one Markdown note per highlight (open them in Obsidian)
.appreader/    app data for this vault (e.g. cached covers)
```

## Development

Requires Node 22+, pnpm 10 (`corepack enable`), and for the desktop app, Rust plus the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```bash
pnpm install
```

```bash
pnpm dev            # web app at http://localhost:5173 (Chrome/Edge can open a real folder)
```

```bash
pnpm tauri dev      # desktop app
```

```bash
pnpm test && pnpm typecheck
```

## Builds

- **Every push:** GitHub Actions runs type checks, unit tests, the web build and the web, desktop and extension end-to-end tests (`.github/workflows/ci.yml`). Changes that only touch documentation (`*.md`, `docs/`) skip it.
- **Android test** (`.github/workflows/android.yml`, ~25 minutes): builds the APK and runs it in an Android emulator (`apps/web/e2e-android`): library, adding a book, reading, a real long-press, highlighting, syncing with a real server, the local network permission. It runs when Android files change (the Tauri shell, `scripts/android*`, `apps/web/src/platform`, the test itself), before every release, or by hand (Actions tab → **Android** → *Run workflow*).
- **Installers:** push a version tag (for example `git tag v0.1.0 && git push --tags`), or run **Release apps** from the Actions tab. Windows and Linux installers, the Android APK (only if the Android test passes), the browser extension and the sync server's Docker image (ghcr.io) are built each time. macOS installers are built for version tags, and by hand only with **Build macOS installers** ticked. Installing on a phone: [docs/SYNC-SETUP.md](docs/SYNC-SETUP.md#on-an-android-phone).
- The installers are not code-signed yet. On Windows, click *More info → Run anyway*; on macOS, right-click the app and choose *Open* the first time.
