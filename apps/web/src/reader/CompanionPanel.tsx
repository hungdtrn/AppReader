import { answerForNote, type AskTurn, buildAskMessage, foldTerm, type Highlight, type IndexStatus, numberSources, type SearchHit } from "@appreader/core";
import { AskError, streamAnswer } from "../ai/client";
import { type AiSettings, isConfigured, loadAiSettings, saveAiSettings } from "../ai/settings";
import { AiSettingsForm } from "./AiSettingsForm";
import { AskThread, type Exchange } from "./AskThread";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ModelProgress, SearchService } from "../search/search-service";
import { RelatedList } from "./RelatedList";
import { WebPane } from "./WebPane";

const lastSearch: { query: string; scope: "book" | "all" } = { query: "", scope: "all" };

const PAGE = 10;

export interface CompanionHandle {
  /** Runs a search (e.g. for selected text) and focuses the box. */
  search(query: string): void;
  /** Focuses the box to ask about a passage (e.g. selected text). */
  askAbout(text: string): void;
  /** Searches the internet in the panel (a real search page, no AI). */
  searchWeb(query: string): void;
  /** Shows AI settings (e.g. from Look up, to translate). */
  openAiSettings(): void;
  focus(): void;
}

/** Conversations per book, kept while the app is open. */
const threads = new Map<string, Exchange[]>();
let nextExchange = 1;

const QUESTION_START =
  /^(what|why|how|who|when|where|which|whose|is|are|was|were|do|does|did|can|could|should|would|will|explain|summari[sz]e|compare|tell me|give me|tại sao|vì sao|làm sao|thế nào|như thế nào|có phải|hãy|giải thích|tóm tắt)\b/i;

/** Enter asks the AI for questions, and only searches for short keywords. */
export function looksLikeQuestion(text: string): boolean {
  const t = text.trim();
  return t.endsWith("?") || QUESTION_START.test(t) || /\b(là gì|gì|không)\s*\??$/i.test(t);
}

interface Props {
  service: SearchService;
  /** The book being read, for the "This book" scope. */
  documentId: string;
  onOpen: (hit: SearchHit) => void;
  onClose: () => void;
  /** Where "Save to note" writes: the focused highlight's note, or the book note. */
  saveTarget: { notePath: string; label: string };
  onSaveDiscussion: (notePath: string, question: string, answer: string) => Promise<void>;
  /** The highlight you're on, for the Related list. */
  related?: { highlight: Highlight; onLink: (target: string, present: boolean) => Promise<void> } | null;
}

/** A window of the text around the first query word, with matches marked. */
// Little words that match everywhere: marking them is noise.
const STOPWORDS = new Set(
  "the and for are but not you all any can her was one our out his has had how its may new now see two who did get him let say she too use with that this from they will have what were when your which their there been into than them then some more also only like over such very just about after other these would could should every".split(" "),
);

export function Snippet({ text, query }: { text: string; query: string }) {
  const words = query
    .split(/[^\p{L}\p{N}]+/u)
    .map(foldTerm)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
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
    // Mark whole words ("map" in "maps" marks "maps").
    const isWord = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
    while (hit > i && isWord(slice[hit - 1])) hit--, len++;
    while (hit + len < slice.length && isWord(slice[hit + len])) len++;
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

export const KIND_LABEL = { book: "Book", highlight: "Highlight", note: "Note", web: "Web" } as const;

export const CompanionPanel = forwardRef<CompanionHandle, Props>(function CompanionPanel({ service, documentId, onOpen, onClose, related, saveTarget, onSaveDiscussion }, ref) {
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

  // Asking.
  const [exchanges, setExchangesState] = useState<Exchange[]>(() => threads.get(documentId) ?? []);
  const setExchanges = (fn: (prev: Exchange[]) => Exchange[]) =>
    setExchangesState((prev) => {
      const next = fn(prev);
      threads.set(documentId, next);
      return next;
    });
  const [about, setAbout] = useState<string | null>(null);
  const [settings, setSettings] = useState<AiSettings | null>(loadAiSettings);
  const [webQuery, setWebQuery] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  // The Related list folds to one line while you search or ask, so the
  // answers show right under the box; a new highlight opens it again.
  const [relatedOpen, setRelatedOpen] = useState(true);
  const relatedId = related?.highlight.id;
  useEffect(() => setRelatedOpen(true), [relatedId]);
  const pendingQuestion = useRef<{ q: string; web: boolean } | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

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

  const ask = useCallback(
    async (question: string, ai: AiSettings | null = settings, web = false) => {
      const q = question.trim();
      if (!q) return;
      if (!isConfigured(ai)) {
        pendingQuestion.current = { q, web };
        setShowSettings(true);
        return;
      }
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      const passage = about ?? undefined;
      setAbout(null);
      setQuery("");
      const id = nextExchange++;
      const update = (patch: Partial<Exchange> | ((x: Exchange) => Partial<Exchange>)) =>
        setExchanges((prev) => prev.map((x) => (x.id === id ? { ...x, ...(typeof patch === "function" ? patch(x) : patch) } : x)));
      const history = exchanges.filter((x) => x.state === "done");
      setExchanges((prev) => [...prev, { id, question: q, about: passage, answer: "", sources: [], state: "thinking", web }]);
      try {
        const hits = await service.indexer.search([passage, q].filter(Boolean).join("\n"), {
          limit: 12,
          documentId: scope === "book" ? documentId : undefined,
        });
        const sources = numberSources(hits);
        update({ sources });
        const turns: AskTurn[] = [];
        for (const x of history.slice(-6)) {
          turns.push({ role: "user", text: x.about ? `About “${x.about}”: ${x.question}` : x.question }, { role: "assistant", text: x.answer });
        }
        turns.push({ role: "user", text: buildAskMessage(q, sources, passage) });
        await streamAnswer(ai, turns, {
          signal: controller.signal,
          onText: (d) => update((x) => ({ answer: x.answer + d, state: "streaming", searching: false })),
          web: web
            ? {
                firstNumber: sources.length + 1,
                onSource: (s) => update((x) => ({ sources: [...x.sources, s] })),
                onSearching: () => update({ searching: true }),
              }
            : undefined,
        });
        update({ state: "done", searching: false });
      } catch (e) {
        if (controller.signal.aborted) update((x) => ({ state: x.answer ? "done" : "error", error: "Stopped.", searching: false }));
        else update({ searching: false, state: "error", error: e instanceof AskError ? e.message : `Something went wrong: ${e instanceof Error ? e.message : e}` });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [settings, about, exchanges, scope, documentId, service],
  );

  useImperativeHandle(ref, () => ({
    askAbout(text: string) {
      setWebQuery(null);
      setAbout(text);
      input.current?.focus();
    },
    search(q: string) {
      setWebQuery(null);
      setQuery(q);
      if (q.trim()) setRelatedOpen(false);
      input.current?.focus();
    },
    searchWeb(q: string) {
      setWebQuery(q);
    },
    openAiSettings() {
      setWebQuery(null);
      setShowSettings(true);
    },
    focus() {
      input.current?.focus();
      input.current?.select();
    },
  }));

  if (webQuery !== null) {
    return (
      <aside className="companion web-mode" aria-label="Search the internet">
        <div className="companion-head">
          <strong>Search internet</strong>
          <button type="button" className="link" onClick={onClose} aria-label="Close panel" title="Close (Ctrl+\)">
            ✕
          </button>
        </div>
        <WebPane query={webQuery} onBack={() => setWebQuery(null)} />
      </aside>
    );
  }

  return (
    <aside className="companion" aria-label="Search and ask">
      <div className="companion-head">
        <strong>{related ? "Related, search & ask" : "Search & ask"}</strong>
        <button type="button" className="link ai-settings-button" onClick={() => setShowSettings((v) => !v)} aria-expanded={showSettings}>
          AI settings
        </button>
        <button type="button" className="link" onClick={onClose} aria-label="Close panel" title="Close (Ctrl+\)">
          ✕
        </button>
      </div>
      {related &&
        (relatedOpen ? (
          <RelatedList key={related.highlight.id} service={service} highlight={related.highlight} onLink={related.onLink} />
        ) : (
          <button type="button" className="related-folded" aria-expanded={false} onClick={() => setRelatedOpen(true)}>
            <span>Related to your highlight</span>
            <span aria-hidden="true">▸</span>
          </button>
        ))}
      <form
        className="companion-box"
        onSubmit={(e) => {
          e.preventDefault();
          const q = query.trim();
          if (q.startsWith("/")) setQuery(q.slice(1).trimStart());
          else if (q.startsWith("?")) void ask(q.slice(1));
          else if (about || looksLikeQuestion(q)) void ask(q);
          else void run(q);
        }}
      >
        {about && (
          <div className="ask-about-chip">
            <span>Asking about “{about.length > 80 ? `${about.slice(0, 80)}…` : about}”</span>
            <button type="button" className="link" aria-label="Don’t ask about this passage" onClick={() => setAbout(null)}>
              ✕
            </button>
          </div>
        )}
        <input
          ref={input}
          type="search"
          value={query}
          placeholder={about ? "Ask about this passage…" : "Search, or ask a question…"}
          aria-label="Search your books and notes"
          onChange={(e) => {
            setQuery(e.target.value);
            if (e.target.value.trim()) setRelatedOpen(false);
          }}
          onBlur={(e) => {
            e.currentTarget.scrollLeft = 0;
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (query) setQuery("");
              else if (about) setAbout(null);
              else onClose();
            }
          }}
        />
        <button type="button" className="ask-button primary" disabled={!query.trim()} onClick={() => void ask(query.replace(/^[?/]/, ""))} title="Ask the learning buddy (Enter on a question)">
          Ask
        </button>
        <button
          type="button"
          className="ask-button web-button"
          disabled={!query.trim()}
          onClick={() => void ask(query.replace(/^[?/]/, ""), settings, true)}
          aria-label="Ask AI with web"
          title="The AI searches the web and answers, citing the pages it used (needs Claude)"
        >
          AI + web
        </button>
        <button
          type="button"
          className="ask-button search-web-button"
          disabled={!query.trim()}
          onClick={() => setWebQuery(query.replace(/^[?/]/, "").trim())}
          aria-label="Search internet"
          title="Search the internet here in the panel (no AI)"
        >
          Web search
        </button>
      </form>
      {showSettings && (
        <AiSettingsForm
          current={settings}
          onCancel={() => {
            pendingQuestion.current = null;
            setShowSettings(false);
          }}
          onSave={(next) => {
            saveAiSettings(next);
            setSettings(next);
            setShowSettings(false);
            const pending = pendingQuestion.current;
            pendingQuestion.current = null;
            if (pending && isConfigured(next)) void ask(pending.q, next, pending.web);
          }}
        />
      )}
      <AskThread
        exchanges={exchanges}
        onOpen={onOpen}
        saveLabel={saveTarget.label}
        onStop={() => abort.current?.abort()}
        onClear={() => {
          abort.current?.abort();
          setExchanges(() => []);
        }}
        onSave={(x) => {
          void onSaveDiscussion(saveTarget.notePath, x.about ? `About “${x.about}”: ${x.question}` : x.question, answerForNote(x.answer, x.sources))
            .then(() => setExchanges((prev) => prev.map((e) => (e.id === x.id ? { ...e, savedTo: saveTarget.label } : e))))
            .catch(() => setExchanges((prev) => prev.map((e) => (e.id === x.id ? { ...e, state: "error", error: "Couldn’t save to the note." } : e))));
        }}
      />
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
                    <span className={`kind kind-${c.kind}`}>{KIND_LABEL[c.kind]}</span>
                    <span className="result-title">
                      {c.kind === "highlight" ? c.title.replace(/^\d{4}-\d{2}-\d{2} /, "") : c.title}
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
