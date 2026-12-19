# Setting up sync

AppReader keeps your vault the same on all your devices through a small sync
server that you run yourself: on your PC, a home server or NAS, a Raspberry
Pi, or a rented cloud server. On the server your vault is a normal folder, so
it is also a backup you can open in Obsidian. How sync works and every edge
case it handles: [SYNC.md](SYNC.md).

## 1. Start the server (Docker)

You need Docker with Compose. From a copy of this repository:

```bash
cd deploy
mkdir -p data
export UID GID=$(id -g)        # so the files in data/ belong to you
docker compose up -d --build
docker compose logs appreader-sync
```

The log shows a **setup code** on the first start:

```
  Setup code: k7mq-2xhp-9rtc-v4wn
```

It makes the first account, which is the server's admin. Accounts are
invite-only: nobody can sign up without a code from an admin.

- `deploy/data/accounts.db` holds the accounts (passwords hashed with scrypt,
  never stored as typed). `deploy/data/users/<id>/vault/` is each person's
  vault, a plain folder. Back up the whole `data` folder.
- The server listens on port 8080 (`SYNC_PORT=9000 docker compose up -d` to
  change it).
- **Without Compose:** `docker build -f apps/server/Dockerfile -t appreader-sync .`
  from the repository root, then
  `docker run -d -p 8080:8080 -v "$PWD/data:/data" --user "$(id -u):$(id -g)" appreader-sync`.
- **Prebuilt image:** each release also publishes
  `ghcr.io/<owner>/appreader-sync` for amd64 and arm64 (Raspberry Pi, most
  NAS boxes). While the repository is private, the image is too: run
  `docker login ghcr.io` with a GitHub token that can read packages, then
  put `image: ghcr.io/<owner>/appreader-sync:latest` in place of `build:`.
- **Without Docker:** Node 22 or newer:
  `pnpm install && pnpm --filter @appreader/server build`, then
  `DATA_DIR=./data node apps/server/dist/server.mjs`.

## 2. Make your account, then sign in on each device

In AppReader, click **Sync** (top right of the library). On the first device,
choose **Create account** and enter:

- **Server address:** e.g. `http://192.168.1.10:8080` on your home network,
  or `https://sync.example.com`.
- **Invite code:** the setup code above.
- A **username** and **password** (at least 8 characters).
- **This device's name**, e.g. "Laptop" or "Phone".

On your other devices, choose **Sign in** with the same username and
password. Each device gets its own key; the password is never kept on it. The first
sync uploads (or downloads) the whole vault; after that only changes travel.
Sync then runs by itself: when the app opens, a couple of seconds after you
change something, within seconds of a change on another device, and every
minute.

Connecting a device that already has books and notes to a server that has
others merges them: nothing is deleted, files with the same name and
different content are kept as both versions ("conflict" copies).

### On an Android phone

1. On the phone, open the release page on GitHub (signed in) and download
   `AppReader_<version>_android.apk` from **Assets**.
2. Open it. Android asks to allow installing apps from your browser or files
   app the first time: allow it, then **Install**.
3. Open AppReader. A phone has no vault folder to pick: the app keeps its
   vault in its own storage, and sync is how books and notes get there.
4. Tap **Sync** and connect as above. The first sync downloads your whole
   library.

Notes:
- **Plain http works on your home network** (`http://192.168.1.10:8080`).
  Away from home, use Tailscale or HTTPS (section 3).
- **Updating:** install the newer APK over the old one. If Android says the
  app "conflicts with an existing package", the builds were signed with
  different keys: uninstall AppReader first (your books come back from the
  server on the next sync). Setting the repository secrets
  `ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD` makes every build
  use the same key, so updates install over each other.
- **Search internet** on the phone shows your SearXNG search in the panel
  (the desktop app's built-in browser view isn't available on phones).

## 3. Reach it from everywhere

On your home network, `http://<the server's address>:8080` is enough. To sync
when you are away from home:

- **Tailscale (easiest, free for personal use):** install Tailscale on the
  server and on your devices. Then use `http://<server's Tailscale name or
  100.x address>:8080` everywhere. Nothing is exposed to the internet.
- **A cloud server or a reverse proxy with HTTPS:** put the server behind
  Caddy, which gets a certificate automatically:

  ```
  sync.example.com {
      reverse_proxy 127.0.0.1:8080
  }
  ```

  Use `https://sync.example.com` in AppReader. Allow long-lived connections
  (the change stream) and large uploads (books) in any other proxy you use.

The **web version** of AppReader, when opened from an `https://` address,
can only reach an `https://` sync server (browsers block `http://` from
secure pages). The desktop app can use either.

## Inviting people

Each person gets their own account and their own vault; nobody can see
anyone else's. As an admin, in **Sync → People on this server**:

- **Invite someone** shows a code that works once, for 7 days. The person
  installs AppReader, chooses **Sync → Create account** and enters it.
- **Reset password** shows a one-time code (valid 24 hours) for someone who
  forgot theirs; they enter it under **Forgot password** with a new password.
- **Turn off** signs an account out everywhere and stops it signing in.

In **Sync → Your devices and password** you can sign out a lost device and
change your password (which signs out your other devices).

Signing in with a wrong password five times makes that account wait 15
minutes.

The same from the command line, next to the running server
(`docker compose exec appreader-sync node server.mjs …`):

| Command | What it does |
|---|---|
| `invite` (or `invite --admin`) | Prints an invite code |
| `users` | Lists accounts, their devices and when they were last seen |
| `reset-password <username>` | Prints a one-time reset code |
| `disable <username>` / `enable <username>` | Turns an account off (signing it out) or on |
| `setup-code` | A new setup code, only while nobody administers the server |

### Updating a server from before accounts

The first start after updating moves your vault to the first account, named
"owner", unchanged. Devices already connected keep syncing. To claim the
account, choose **Sync → Create account** in the app and enter your **old
admin key** (`ar_admin_…`) as the invite code, with the username and password
you want. Then update the browser extension and sign in there.

## Updating

```bash
git pull
cd deploy && docker compose up -d --build
```

The data folder is kept. Devices that are syncing reconnect by themselves.

## Restoring from a backup

Stop the server, put the backed-up `data` folder back, start it again.
Devices notice that the server went back in time and send what they have
that is newer, rather than taking the older copies (see E14 in
[SYNC.md](SYNC.md)).

## Optional: SearXNG for web search

The same Compose file can run [SearXNG](searxng.md), which lets the web
version of AppReader show search results inside its side panel. Edit
`deploy/searxng/settings.yml` (at least `secret_key`), then:

```bash
docker compose --profile search up -d
```

It listens on `http://127.0.0.1:8888` (this machine only). In AppReader:
**Search internet** → ⚙ → SearXNG → that address.

## Troubleshooting

| You see | Check |
|---|---|
| "Can't reach the sync server" | The address and port; that the device is on the same network or Tailscale; `docker compose ps` |
| "That address isn't an AppReader sync server" | The port belongs to something else, or a proxy in front answers instead |
| "That invite code isn't valid" | It was used, expired or cancelled: ask for a new one (or `setup-code` for the first account) |
| "Wrong username or password." | Check both; after five tries the account waits 15 minutes. Forgot it: ask an admin for a reset code |
| "This device was signed out of the sync server" | It was signed out from another device, the password changed, or the account was turned off: Sign out, then sign in again |
| "This sync server is from before accounts" | Update the server |
| **Sync paused** | Many files would be deleted at once. Open Sync: delete them everywhere, or get them back |
| A note named "… (conflict 2026-12-18 1530).md" | It was changed in the same place on two devices; both versions are kept. Copy what you need, delete the copy |
| Permission denied in the server's log | `data/` must belong to the user the container runs as: `sudo chown -R $(id -u):$(id -g) deploy/data` |
| SearXNG won't start: "Address family not supported" | Already handled in the Compose file (`GRANIAN_HOST=0.0.0.0`) |
