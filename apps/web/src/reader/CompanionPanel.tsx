import { foldTerm, type Highlight, type IndexStatus, type SearchHit } from "@appreader/core";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ModelProgress, SearchService } from "../search/search-service";
import { RelatedList } from "./RelatedList";

const lastSearch: { query: string; scope: "book" | "all" } = { query: "", scope: "all" };

const PAGE = 10;

export interface CompanionHandle {
  /** Runs a search (e.g. for selected text) and focuses the box. */
  search(query: string): void;
  focus(): void;
}

interface Props {
  service: SearchService;
  /** The book being read, for the "This book" scope. */
  documentId: string;
  onOpen: (hit: SearchHit) => void;
  onClose: () => void;
  /** The highlight you're on, for the Related list. */
  related?: { highlight: Highlight; onLink: (target: string, present: boolean) => Promise<void> } | null;
}

/** A window of the text around the first query word, with matches marked. */
export function Snippet({ text, query }: { text: string; query: string }) {
  const words = query
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1)
    .map(foldTerm);
  const folded = foldTerm(text); // same length as text for Latin/Vietnamese letters
  let start = 0;
  for (const w of words) {
    const at = folded.indexOf(w);
    if (at >= 0) {
      start = Math.max(0, at - 60);
      break;
    }
  }
  const end = Math.min(text.length, start + 240);
  const slice = text.slice(start, end);
  const sliceFolded = folded.slice(start, end);
  const parts: { t: string; mark: boolean }[] = [];
  let i = 0;
  while (i < slice.length) {
    let hit = -1;
    let len = 0;
    for (const w of words) {
      const at = sliceFolded.indexOf(w, i);
      if (at >= 0 && (hit < 0 || at < hit)) {
        hit = at;
        len = w.length;
      }
    }
    if (hit < 0 || folded.length !== text.length) {
      parts.push({ t: slice.slice(i), mark: false });
      break;
    }
    if (hit > i) parts.push({ t: slice.slice(i, hit), mark: false });
    parts.push({ t: slice.slice(hit, hit + len), mark: true });
    i = hit + len;
  }
  return (
    <span className="snippet">
      {start > 0 && "…"}
      {parts.map((p, k) => (p.mark ? <mark key={k}>{p.t}</mark> : <span key={k}>{p.t}</span>))}
      {end < text.length && "…"}
    </span>
  );
}

function StatusLine({ status, model }: { status: IndexStatus; model: ModelProgress | null }) {
  if (status.state === "indexing") return <p className="index-status">Indexing your library… {status.total ? `${status.done} of ${status.total}` : ""}</p>;
  if (model && !model.ready && model.total > 0 && model.loaded < model.total)
    return (
      <p className="index-status">
        Downloading the search model ({Math.round((model.loaded / model.total) * 100)}%). Keyword search works meanwhile.
      </p>
    );
  if (status.state === "embedding")
    return (
      <p className="index-status">
        Preparing search by meaning… {status.embedded} of {status.chunks} passages
      </p>
    );
  if (status.error) return <p className="index-status warn">{status.error}</p>;
  return null;
}

/** A chunk's text without its title repeated at the start (notes start with their title and heading). */
export function chunkBody(c: { title: string; section?: string; text: string }): string {
  let t = c.text.trimStart();
  for (const lead of [c.title, c.section]) {
    while (lead && t.startsWith(lead) && t.length > lead.length) t = t.slice(lead.length).trimStart();
  }
  return t;
}

export const KIND_LABEL = { book: "Book", highlight: "Highlight", note: "Note" } as const;

export const CompanionPanel = forwardRef<CompanionHandle, Props>(function CompanionPanel({ service, documentId, onOpen, onClose, related }, ref) {
  const input = useRef<HTMLInputElement>(null);
  // The last search carries over when a result opens another book.
  const [query, setQueryState] = useState(lastSearch.query);
  const [scope, setScopeState] = useState<"book" | "all">(lastSearch.scope);
  const setQuery = (q: string) => {
    lastSearch.query = q;
    setQueryState(q);
  };
  const setScope = (s: "book" | "all") => {
    lastSearch.scope = s;
    setScopeState(s);
  };
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searched, setSearched] = useState("");
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null); // expanded note result
  const [status, setStatus] = useState<IndexStatus>(service.indexer.status);
  const [model, setModel] = useState<ModelProgress | null>(service.model?.progress ?? null);
  const seq = useRef(0);

  useEffect(() => service.indexer.onStatus(setStatus), [service]);
  useEffect(() => {
    if (!service.model) return;
    service.model.onProgress = setModel;
    return () => {
      if (service.model) service.model.onProgress = null;
    };
  }, [service]);

  const run = useCallback(
    async (q: string, offset = 0) => {
      const n = ++seq.current;
      if (!q.trim()) {
        setHits([]);
        setSearched("");
        setMore(false);
        return;
      }
      const found = await service.indexer.search(q, { limit: PAGE + 1, offset, documentId: scope === "book" ? documentId : undefined });
      if (n !== seq.current) return; // a newer search started
      setMore(found.length > PAGE);
      setHits((prev) => (offset ? [...prev, ...found.slice(0, PAGE)] : found.slice(0, PAGE)));
      setSearched(q);
    },
    [service, scope, documentId],
  );

  // Search as you type (and again when the scope or the index changes).
  useEffect(() => {
    const t = setTimeout(() => void run(query), 200);
    return () => clearTimeout(t);
  }, [query, run, status.chunks, status.embedded > 0]);

  useImperativeHandle(ref, () => ({
    search(q: string) {
      setQuery(q);
      input.current?.focus();
    },
    focus() {
      input.current?.focus();
      input.current?.select();
    },
  }));

  return (
    <aside className="companion" aria-label="Search and ask">
      <div className="companion-head">
        <strong>{related ? "Related & search" : "Search"}</strong>
        <button type="button" className="link" onClick={onClose} aria-label="Close panel" title="Close (Ctrl+\)">
          ✕
        </button>
      </div>
      {related && <RelatedList key={related.highlight.id} service={service} highlight={related.highlight} onLink={related.onLink} />}
      <form
        className="companion-box"
        onSubmit={(e) => {
          e.preventDefault();
          void run(query);
        }}
      >
        <input
          ref={input}
          type="search"
          value={query}
          placeholder="Search your books and notes…"
          aria-label="Search your books and notes"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (query) setQuery("");
              else onClose();
            }
          }}
        />
      </form>
      <div className="scope" role="group" aria-label="Where to search">
        {(["all", "book"] as const).map((s) => (
          <button key={s} type="button" className={`chip${scope === s ? " active" : ""}`} aria-pressed={scope === s} onClick={() => setScope(s)}>
            {s === "all" ? "Everywhere" : "This book"}
          </button>
        ))}
      </div>
      <StatusLine status={status} model={model} />
      <div className="results" aria-live="polite" data-query={searched}>
        {searched && hits.length === 0 && <p className="no-results">Nothing found for “{searched}”.</p>}
        <ul>
          {hits.map((h) => {
            const c = h.chunk;
            const expanded = open === c.id;
            return (
              <li key={c.id}>
                <button
                  type="button"
                  className={`result ${c.kind}`}
                  onClick={() => {
                    if (c.kind === "note") setOpen(expanded ? null : c.id);
                    else onOpen(h);
                  }}
                >
                  <span className="result-meta">
                    <span className={`kind ${c.kind}`}>{KIND_LABEL[c.kind]}</span>
                    <span className="result-title">
                      {c.title}
                      {c.section && c.section !== c.title ? ` · ${c.section}` : ""}
                    </span>
                  </span>
                  {expanded ? <span className="snippet full">{chunkBody(c)}</span> : <Snippet text={chunkBody(c)} query={searched} />}
                  {expanded && c.notePath && <span className="result-path">{c.notePath}</span>}
                </button>
              </li>
            );
          })}
        </ul>
        {more && (
          <button type="button" className="load-more" onClick={() => void run(searched, hits.length)}>
            Load more
          </button>
        )}
      </div>
    </aside>
  );
});
