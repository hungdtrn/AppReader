// The Related list: notes and highlights related to the highlight you're on.
// Clicking one links it ([[note]] under "## Related" in the highlight's note);
// clicking again unlinks it. Linked notes stay pinned at the top.

import { type Chunk, type Highlight, type IndexStatus, linkName } from "@appreader/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SearchService } from "../search/search-service";
import { chunkBody, KIND_LABEL, Snippet } from "./CompanionPanel";

const PAGE = 5;

interface Props {
  service: SearchService;
  highlight: Highlight;
  /** Adds or removes the [[link]] to a note. */
  onLink: (target: string, present: boolean) => Promise<void>;
}

interface Item {
  target: string;
  chunk?: Chunk;
}

export function RelatedList({ service, highlight, onLink }: Props) {
  const [items, setItems] = useState<Item[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [find, setFind] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);
  const shown = useRef(PAGE);

  const load = useCallback(
    async (count: number, query: string) => {
      const n = ++seq.current;
      const hits = await service.indexer.related(highlight, { limit: count + 1, query });
      if (n !== seq.current) return;
      setMore(hits.length > count);
      setItems(hits.slice(0, count).map((h) => ({ target: linkName(h.chunk.notePath ?? h.chunk.sourceId), chunk: h.chunk })));
      setLoading(false);
    },
    // Only the quote and thoughts matter, not every change to the highlight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [service, highlight.id, highlight.quote, highlight.comment],
  );

  // A new highlight: start over.
  useEffect(() => {
    shown.current = PAGE;
    setFind("");
    setLoading(true);
    void load(PAGE, "");
  }, [load]);

  // Searching for a note to link (debounced).
  const firstFind = useRef(true);
  useEffect(() => {
    if (firstFind.current) {
      firstFind.current = false;
      return;
    }
    const t = setTimeout(() => {
      shown.current = PAGE;
      void load(PAGE, find);
    }, 200);
    return () => clearTimeout(t);
  }, [find, load]);

  // When the index finishes catching up (e.g. the model just finished), refresh the list.
  const wasBusy = useRef(false);
  useEffect(
    () =>
      service.indexer.onStatus((s: IndexStatus) => {
        const busyNow = s.state !== "idle";
        if (wasBusy.current && !busyNow) void load(shown.current, find);
        wasBusy.current = busyNow;
      }),
    [service, load, find],
  );

  const linked = new Set(highlight.related);
  const pinned: Item[] = find
    ? []
    : highlight.related.map((target) => ({ target, chunk: service.indexer.noteByLinkName(target) }));
  const list = [...pinned, ...items.filter((i) => find || !linked.has(i.target))];

  async function toggle(target: string) {
    setBusy(target);
    try {
      await onLink(target, !linked.has(target));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="related" aria-label="Related notes">
      <div className="related-head">
        <strong>Related</strong>
        <span className="related-quote" title={highlight.quote}>
          “{highlight.quote}”
        </span>
      </div>
      <input
        type="search"
        className="related-find"
        value={find}
        placeholder="Find a note to link…"
        aria-label="Find a note to link"
        onChange={(e) => setFind(e.target.value)}
      />
      <ul className="related-items">
        {list.map(({ target, chunk }) => {
          const isLinked = linked.has(target);
          return (
            <li key={`${isLinked ? "l" : "s"}:${target}`}>
              <button
                type="button"
                className={`related-item${isLinked ? " linked" : ""}`}
                aria-pressed={isLinked}
                disabled={busy === target}
                title={isLinked ? "Linked: click to unlink" : "Click to link this note to your highlight"}
                onClick={() => void toggle(target)}
              >
                <span className="result-meta">
                  {chunk && <span className={`kind kind-${chunk.kind}`}>{KIND_LABEL[chunk.kind]}</span>}
                  <span className="result-title">{target}</span>
                  <span className="link-state">{isLinked ? "✓ Linked" : "+ Link"}</span>
                </span>
                {chunk && <Snippet text={chunkBody(chunk)} query={find || highlight.quote} />}
              </button>
            </li>
          );
        })}
      </ul>
      {!loading && list.length === 0 && (
        <p className="no-results">{find ? `No notes match “${find}”.` : "No related notes yet. Find one to link above."}</p>
      )}
      {more && (
        <button
          type="button"
          className="load-more"
          onClick={() => {
            shown.current += PAGE;
            void load(shown.current, find);
          }}
        >
          Load more
        </button>
      )}
    </section>
  );
}
