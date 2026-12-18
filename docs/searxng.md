# Running SearXNG for AppReader's web search

[SearXNG](https://github.com/searxng/searxng) is an open-source metasearch
engine: it asks Google, Bing, DuckDuckGo, Wikipedia and others, and shows the
merged results. AppReader's web version can show your own SearXNG inside its
side panel: press **Search internet**, then ⚙, choose SearXNG and enter its address.
(The desktop app can show Google and others directly; SearXNG is optional there.)

## Start it (Docker)

```bash
mkdir -p ~/searxng
cat > ~/searxng/settings.yml <<'YAML'
use_default_settings: true
server:
  secret_key: "change-me-to-a-long-random-string"   # e.g. openssl rand -hex 32
  limiter: false          # fine for a private server; turn on if it is public
  public_instance: false
search:
  formats: [html, json]   # json lets apps read results as data
ui:
  results_on_new_tab: true  # most sites refuse to be shown inside a frame
YAML
docker run -d --name searxng -p 127.0.0.1:8888:8080 \
  -v ~/searxng:/etc/searxng searxng/searxng:latest
```

Then open http://127.0.0.1:8888 and, in AppReader, set the SearXNG address to it.

## Notes from testing (2026-12-18)

- The default response headers include no `X-Frame-Options` or
  `frame-ancestors`, so the page can be shown in an iframe. Don't add those
  headers in a reverse proxy in front of it (or allow AppReader's address).
- With `--network host`, set `GRANIAN_HOST=0.0.0.0` if the container fails
  with "Address family not supported by protocol" (no IPv6).
- Engine errors in the log (e.g. "radio browser: engine init was not
  successful") are normal when a site can't be reached.
- Keep it private (bound to 127.0.0.1, on your home network, or behind a
  password). Open servers get abused by bots, and search engines then block
  them. A home internet connection is blocked less often than a cloud server.
- Update the image now and then (`docker pull searxng/searxng:latest`):
  engines break when search sites change, and fixes ship quickly.
