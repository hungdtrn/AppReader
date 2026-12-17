// The conversation with the learning buddy: each question with its streamed
// answer. Citation numbers open a preview of the passage, with "Go there".

import { type AskSource, type SearchHit, splitCitations } from "@appreader/core";
import { useState } from "react";
import { chunkBody, KIND_LABEL } from "./CompanionPanel";

export interface Exchange {
  id: number;
  question: string;
  /** Text the question was about (selected in the book), if any. */
  about?: string;
  answer: string;
  sources: AskSource[];
  state: "thinking" | "streaming" | "done" | "error";
  error?: string;
  /** Where it was saved, once saved. */
  savedTo?: string;
}

interface Props {
  exchanges: Exchange[];
  onOpen: (hit: SearchHit) => void;
  onSave: (e: Exchange) => void;
  onStop: () => void;
  onClear: () => void;
  /** What "Save to note" saves into, e.g. "this highlight's note". */
  saveLabel: string;
}

export function AskThread({ exchanges, onOpen, onSave, onStop, onClear, saveLabel }: Props) {
  const [preview, setPreview] = useState<{ exchange: number; n: number } | null>(null);
  if (!exchanges.length) return null;
  return (
    <section className="ask-thread" aria-label="Conversation">
      <div className="ask-thread-head">
        <strong>Learning buddy</strong>
        <button type="button" className="link" onClick={onClear}>
          New conversation
        </button>
      </div>
      {exchanges.map((x) => {
        const byN = new Map(x.sources.map((s) => [s.n, s]));
        const shown = preview?.exchange === x.id ? byN.get(preview.n) : undefined;
        return (
          <article key={x.id} className={`exchange ${x.state}`}>
            <p className="ask-q">
              {x.about && <span className="ask-about">“{x.about.length > 120 ? `${x.about.slice(0, 120)}…` : x.about}”</span>}
              {x.question}
            </p>
            <div className="ask-a" aria-busy={x.state === "thinking" || x.state === "streaming"}>
              {x.state === "thinking" && <span className="ask-wait">Thinking…</span>}
              {splitCitations(x.answer, (n) => byN.has(n)).map((p, i) =>
                p.type === "text" ? (
                  <span key={i}>{p.text}</span>
                ) : (
                  <button
                    key={i}
                    type="button"
                    className={`cite${shown?.n === p.n ? " active" : ""}`}
                    aria-label={`Source ${p.n}`}
                    onClick={() => setPreview(shown?.n === p.n ? null : { exchange: x.id, n: p.n })}
                  >
                    {p.n}
                  </button>
                ),
              )}
              {x.state === "error" && <span className="ask-error">{x.error}</span>}
            </div>
            {shown && (
              <div className="cite-preview" role="dialog" aria-label={`Source ${shown.n}`}>
                <div className="result-meta">
                  <span className={`kind kind-${shown.hit.chunk.kind}`}>{KIND_LABEL[shown.hit.chunk.kind]}</span>
                  <span className="result-title">
                    {shown.hit.chunk.title}
                    {shown.hit.chunk.section && shown.hit.chunk.section !== shown.hit.chunk.title ? ` · ${shown.hit.chunk.section}` : ""}
                  </span>
                </div>
                <p className="cite-text">{chunkBody(shown.hit.chunk)}</p>
                <div className="cite-actions">
                  <button type="button" className="link" onClick={() => setPreview(null)}>
                    Close
                  </button>
                  {(shown.hit.chunk.kind !== "note" || shown.hit.chunk.documentId) && (
                    <button
                      type="button"
                      onClick={() => {
                        setPreview(null);
                        onOpen(shown.hit);
                      }}
                    >
                      Go there
                    </button>
                  )}
                </div>
              </div>
            )}
            <div className="ask-actions">
              {(x.state === "thinking" || x.state === "streaming") && (
                <button type="button" className="link" onClick={onStop}>
                  Stop
                </button>
              )}
              {x.state === "done" &&
                (x.savedTo ? (
                  <span className="ask-saved">Saved to {x.savedTo}</span>
                ) : (
                  <button type="button" className="link" onClick={() => onSave(x)} title={`Adds the question and answer to ${saveLabel}`}>
                    Save to note
                  </button>
                ))}
            </div>
          </article>
        );
      })}
    </section>
  );
}
