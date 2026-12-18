import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AskError, streamAnswer } from "../ai/client";
import { isConfigured, loadAiSettings } from "../ai/settings";
import {
  type DictionaryEntry,
  defaultTarget,
  isWordLike,
  LANGUAGES,
  loadLookupSettings,
  lookupWord,
  saveLookupSettings,
  TRANSLATE_SYSTEM,
  translateRequest,
  wiktionaryPage,
} from "./lookup";

interface Props {
  text: string;
  rect: { top: number; bottom: number; left: number; right: number };
  /** The book's language code (from its metadata), if known. */
  bookLanguage?: string;
  /** Opens a web page (the panel's web view on desktop, a new tab on the web). */
  onOpenUrl: (url: string) => void;
  /** Opens AI settings in the side panel. */
  onSetUpAi: () => void;
  onClose: () => void;
}

type Dict = { state: "loading" } | { state: "done"; entries: DictionaryEntry[] } | { state: "error"; message: string };
type Translation = { state: "idle" } | { state: "loading"; text: string } | { state: "done"; text: string } | { state: "error"; message: string } | { state: "no-ai" };

/**
 * Look up selected text without leaving the page: dictionary meanings for a
 * word or short phrase (Wiktionary), and a translation with your AI provider.
 */
export function LookupPopup({ text, rect, bookLanguage, onOpenUrl, onSetUpAi, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const settings = useRef(loadLookupSettings());
  const [target, setTarget] = useState(() => defaultTarget(settings.current, bookLanguage));
  const wordLike = isWordLike(text);
  const [dict, setDict] = useState<Dict>({ state: "loading" });
  const [translation, setTranslation] = useState<Translation>({ state: "idle" });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const below = rect.bottom + 8;
    const top = below + h < window.innerHeight - 8 ? below : Math.max(8, rect.top - h - 8);
    const left = Math.max(8, Math.min((rect.left + rect.right) / 2 - w / 2, window.innerWidth - w - 8));
    setPos({ top, left });
  }, [rect, dict, translation]);

  // Dictionary, for a word or short phrase.
  useEffect(() => {
    if (!wordLike) return;
    const ctl = new AbortController();
    setDict({ state: "loading" });
    lookupWord(text, { bookLanguage, dictionaryUrl: settings.current.dictionaryUrl, signal: ctl.signal })
      .then((entries) => setDict({ state: "done", entries }))
      .catch((e) => {
        if (!ctl.signal.aborted) setDict({ state: "error", message: e instanceof Error && /answered/.test(e.message) ? e.message : "Couldn’t reach the dictionary." });
      });
    return () => ctl.abort();
  }, [text, bookLanguage, wordLike]);

  // Translation, with the AI you set up (streamed as it arrives).
  useEffect(() => {
    const ai = loadAiSettings();
    if (!isConfigured(ai)) {
      setTranslation({ state: "no-ai" });
      return;
    }
    const ctl = new AbortController();
    let out = "";
    setTranslation({ state: "loading", text: "" });
    streamAnswer(ai, [{ role: "user", text: translateRequest(text, target) }], {
      signal: ctl.signal,
      system: TRANSLATE_SYSTEM,
      onText: (d) => {
        out += d;
        setTranslation({ state: "loading", text: out });
      },
    })
      .then(() => setTranslation({ state: "done", text: out.trim() }))
      .catch((e) => {
        if (ctl.signal.aborted) return;
        setTranslation({ state: "error", message: e instanceof AskError ? e.message : "Couldn’t translate just now." });
      });
    return () => ctl.abort();
  }, [text, target]);

  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // Clicks inside the book frame don't reach this document: the reader closes the popup on those.
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="note-popup lookup-popup"
      role="dialog"
      aria-label="Look up"
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }}
    >
      <div className="note-popup-head">
        <span className="lookup-word">{text.length > 80 ? `${text.slice(0, 80)}…` : text}</span>
        <button type="button" className="link" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>

      {wordLike && (
        <section className="lookup-dict" aria-label="Dictionary">
          {dict.state === "loading" && <p className="muted">Looking it up…</p>}
          {dict.state === "error" && <p className="muted">{dict.message}</p>}
          {dict.state === "done" && dict.entries.length === 0 && <p className="muted">No dictionary entry.</p>}
          {dict.state === "done" &&
            dict.entries.map((e, i) => (
              <div className="lookup-entry" key={i}>
                <div className="kind">
                  {e.partOfSpeech}
                  {e.partOfSpeech && e.language ? " · " : ""}
                  {e.language}
                </div>
                <ol>
                  {e.definitions.map((d, j) => (
                    <li key={j}>{d}</li>
                  ))}
                </ol>
              </div>
            ))}
          {dict.state === "done" && dict.entries.length > 0 && (
            <button type="button" className="link" onClick={() => onOpenUrl(wiktionaryPage(text, settings.current.dictionaryUrl))}>
              More on Wiktionary
            </button>
          )}
        </section>
      )}

      <section className="lookup-translate" aria-label="Translation">
        <label className="lookup-target">
          Translate to{" "}
          <select
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
              settings.current = { ...settings.current, target: e.target.value };
              saveLookupSettings(settings.current);
            }}
          >
            {Object.entries(LANGUAGES).map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {translation.state === "no-ai" && (
          <p className="muted">
            Translating uses your AI provider.{" "}
            <button type="button" className="link" onClick={onSetUpAi}>
              Set up AI
            </button>
          </p>
        )}
        {translation.state === "loading" && <p className="lookup-translation">{translation.text || "Translating…"}</p>}
        {translation.state === "done" && <p className="lookup-translation">{translation.text}</p>}
        {translation.state === "error" && <p className="muted">{translation.message}</p>}
      </section>
    </div>
  );
}
