# Sync (v2)

Every device keeps a full vault folder and works offline. A small server
that you run (Docker, on a PC, home server or VPS) keeps one more copy, also
as a plain folder, and orders all changes. Devices exchange only what
changed.

Prior art borrowed from (ideas, no code): Remotely Save's sync algorithm
(a "last synced" record per file to tell real changes and deletions apart),
Self-hosted LiveSync (merging simple conflicts automatically), Readest's
sync bug history (a failed read must never look like "empty", auth errors
stop the sync).

## What syncs

Everything in the vault except:

- `.appreader/` (search index, covers, sync state: each device rebuilds its own),
- hidden files and folders (names starting with `.`, e.g. `.obsidian/`,
  `.DS_Store`), and temporary files (`*.crswap`, `*.tmp`, `*~`).

## Server

- The vault is a normal folder (`/data/vault`); you can open it in Obsidian
  or back it up. The server's own records live in `/data/sync.db` (SQLite).
- Every file has a **revision**: a number from one counter for the whole
  vault, raised on every change. A deleted file keeps a **tombstone** (its
  last revision, marked deleted), so other devices learn about the delete.
- `GET /api/changes?since=N` lists files changed after revision `N`, oldest
  first, in pages. A device remembers the last revision it has seen (its
  **cursor**).
- `GET /api/files/<path>` downloads a file with its revision and hash.
- `PUT /api/files/<path>` uploads with `X-Base-Rev` (the revision the device
  last had, or 0 for a new file) and `X-Content-Hash` (SHA-256).
  - **Compare-and-swap:** the write is accepted only if `X-Base-Rev` is still
    the file's current revision. Otherwise `409 Conflict` with the current
    revision: the device must merge first. Writes are serialised on the
    server, so two devices can never both win.
  - **Idempotent:** uploading exactly what the server already has succeeds
    without a new revision (a retry after a lost response).
  - **Checked:** the server hashes the body while saving it to a temporary
    file; a body that doesn't match `X-Content-Hash` (cut off on the way) is
    refused and nothing changes. The file is then moved into place in one
    step, so readers never see half a file.
- `DELETE /api/files/<path>` with `X-Base-Rev`: same compare-and-swap.
- `GET /api/events`: a stream that says "something changed, revision N",
  so devices that are online sync within seconds.
- **Accounts and keys:** accounts are invite-only (the first is made with a
  setup code printed at the first start). Each account has its own vault
  (`users/<id>/`, its own revisions and server id); a request only ever
  reaches the vault of the account its key belongs to. Signing in gives each
  device its own token (stored hashed); a lost phone's token can be signed
  out alone. See `apps/server/src/accounts.ts`.
- **Server id:** a random id created with the database. If a device sees a
  different id (the server was reset or restored from an old backup), it
  starts over from revision 0 and compares by content (see E14).

## Device (sync engine, `packages/core/src/sync`)

For each file the device stores a **base**: the revision and hash it last
synced, and for Markdown the text itself (to merge). A sync run:

1. **Scan** the vault: each file's hash (re-hashed only when its size or
   modified time changed).
2. **Pull** changes since the cursor. For each changed file, compare three
   things: the server's version, the device's version and the base.
   - Only the server changed: take the server's version.
   - Only the device changed: keep it (it is pushed in step 3).
   - Both changed to the same content: nothing to do.
   - Both changed: **merge** (below).
3. **Push** files whose content differs from their base, each with its base
   revision. A `409` means another device got there first: pull that file,
   merge, try again.
4. Save the cursor and bases after every file, so an interrupted run
   continues where it stopped.

**Merging** (both sides changed since the base):

- **Markdown:** a three-way line merge against the base. Changes to
  different lines are combined. Frontmatter is merged key by key; reading
  position (`position`, `progress`, `read_at`) takes the side read most
  recently (`read_at`).
- Plain text files (`.txt`) merge by line too.
- **If the same lines changed on both sides**, or the file is not Markdown:
  the server's version keeps the name, and the device's version is saved
  next to it as `Name (conflict YYYY-MM-DD HHmm).md`. Nothing is lost.
- **Edited on one side, deleted on the other:** the edit wins (the file
  comes back).

## Edge cases and race conditions

Each has a test: `apps/server/src/server.test.ts` (the server over HTTP),
`apps/server/src/sync.test.ts` (several simulated devices syncing through the
real server, with network failures and edits injected mid-run, plus
randomised runs where three devices edit, delete, rename and sync at random
moments; afterwards every device must match the server and, for edits, every
line typed must still exist) and `packages/core/src/sync/merge.test.ts`.

| # | Case | What happens |
|---|---|---|
| E1 | Two devices upload the same file at the same moment | The server accepts one; the other gets `409`, merges, uploads again |
| E2 | The upload's response is lost; the device retries | Same content as the server's: accepted, no new revision, no duplicate |
| E3 | An upload is cut off | Hash mismatch: refused, the server's file is unchanged |
| E4 | The server crashes mid-write | Temporary file + move into place; at start the server compares files on disk with its records and fixes them |
| E5 | Someone edits the server's vault folder directly (e.g. Obsidian there) | Found by a scan at start and every minute; gets a new revision |
| E6 | The device's app (or Obsidian) edits a file while sync is writing it | Sync re-checks the file right before replacing it; if it changed, it merges instead of overwriting |
| E7 | Two sync runs at once on one device (timer + button, two browser tabs) | A lock lets one run at a time (Web Locks across tabs); a request during a run triggers one more run after it |
| E8 | Edited here, deleted on the server (or the reverse) | The edit wins; the file is restored |
| E9 | Deleted on both sides | Nothing to do |
| E10 | The same new file created on two devices (e.g. the same book added) | Same content: nothing to do. Different: merge or conflict copy |
| E11 | Network or server error mid-run | The run stops; nothing is treated as deleted; the next run continues from the saved cursor |
| E12 | Wrong or revoked token | Sync stops and says so; no retry loop |
| E13 | The vault folder is missing or empty (unplugged drive, cleared browser storage) while the bases list many files | Sync refuses to send those deletions and asks |
| E14 | Server reset or restored from an older backup | **New server** (new id): start again from 0 and compare by content: same files match, different ones merge or become conflict copies. **Restored backup** (same id, but behind revisions this device has seen): what the device agreed on after the backup is sent back to the server instead of taking the older copies. Never a blind overwrite |
| E15 | Many deletions arrive at once (more than half the vault, or over 200 files) | Paused, and the user is asked to confirm |
| E16 | Names differing only in case (`Note.md` / `note.md`) | The server refuses the second name (it would clash on Windows and macOS) |
| E17 | Unicode names written differently (é as one character or two, macOS) | Names are normalised (NFC) |
| E18 | Unsafe paths (`../`, absolute, backslashes, control characters) | Refused by the server |
| E19 | A file renamed | Seen as a delete plus a new file |
| E20 | Reading position saved on two devices | Frontmatter merge: the most recently read position wins, no conflict copy |
| E21 | A file changes on the server between the change list and the download | The download carries its own revision and hash; the newer one is used |
| E22 | The device's saved sync state is lost | Like E14: compare by content |
| E23 | Very large files | Streamed, with a size limit (default 512 MB) |
| E24 | A connection dies without anyone noticing (Wi-Fi dropped, the phone slept, a router forgot it) | Every request has a time limit: 30 s plus time for its data at no less than 32 KB/s. The change stream is closed after 70 s with nothing, not even a keep-alive. The run ends as "offline" and the next one starts fresh (tested in `apps/server/src/timeouts.test.ts`) |

## Device state

Kept in `.appreader/sync/` (never synced): `state.json` (server id, cursor,
the base revision and hash per file, and a size/modified-time hash cache) and
`base/<path>` (the last agreed text of each Markdown file, for merging). It is
saved every 25 changes and at the end of a run. Losing it is safe (E22).
