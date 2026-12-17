# AppReader

A reader-first app where knowledge building happens as a side effect of reading: highlight a passage, and the app helps you connect it to what you already know. Notes are plain Markdown in a folder you own, and that folder opens in Obsidian too.

See [docs/DESIGN.md](docs/DESIGN.md) for the design.

## Status

**Milestone 1 (skeleton):** open a vault folder, add EPUB/PDF books, and see your library. The reader comes in milestone 2.

## Project layout

```
packages/core/   platform-independent logic: vault, Markdown + frontmatter, paths
apps/web/        the UI (React + Vite); runs in the browser and inside the desktop app
apps/desktop/    Tauri desktop shell (Windows, macOS, Linux)
docs/            design notes
```

## A vault

A vault is a normal folder:

```
documents/     your book files (epub, pdf, …)
books/         one Markdown note per book (metadata in frontmatter)
notes/         highlight notes and standalone notes (milestone 3)
.appreader/    app data for this vault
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

- **Every push:** GitHub Actions runs type checks, tests and the web build (`.github/workflows/ci.yml`).
- **Desktop installers:** push a version tag (for example `git tag v0.1.0 && git push --tags`), or run **Release desktop apps** from the Actions tab. Installers for Windows, macOS and Linux are attached to a draft GitHub release.
- The installers are not code-signed yet. On Windows, click *More info → Run anyway*; on macOS, right-click the app and choose *Open* the first time.
