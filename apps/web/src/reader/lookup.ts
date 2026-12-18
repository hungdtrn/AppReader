// Look up: what a word means (Wiktionary) and what a passage says in another
// language (the AI provider you set up). Nothing here needs a key of its own.

/** Languages to translate into: code → name (the name is what the AI is asked for). */
export const LANGUAGES: Record<string, string> = {
  en: "English",
  vi: "Vietnamese",
  zh: "Chinese",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  de: "German",
  es: "Spanish",
};

export interface LookupSettings {
  /** Language code to translate into. */
  target: string;
  /** Wiktionary's address; a test stand-in can replace it. */
  dictionaryUrl: string;
}

const KEY = "appreader.lookup";
export const WIKTIONARY = "https://en.wiktionary.org";

/** Your language from the system (if listed), else English. */
function systemLanguage(): string {
  const code = (navigator.language || "en").slice(0, 2).toLowerCase();
  return code in LANGUAGES ? code : "en";
}

export function loadLookupSettings(): LookupSettings {
  let saved: Partial<LookupSettings> = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {}
  return {
    target: typeof saved.target === "string" && saved.target in LANGUAGES ? saved.target : systemLanguage(),
    dictionaryUrl: typeof saved.dictionaryUrl === "string" && saved.dictionaryUrl ? saved.dictionaryUrl : WIKTIONARY,
  };
}

export function saveLookupSettings(s: LookupSettings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
}

/**
 * The language to translate a book into by default: your saved choice, unless
 * the book is already in it (a Vietnamese book read by a Vietnamese reader is
 * translated into English instead).
 */
export function defaultTarget(settings: LookupSettings, bookLanguage?: string): string {
  const book = bookLanguage?.slice(0, 2).toLowerCase();
  if (book && book === settings.target) return book === "en" ? "vi" : "en";
  return settings.target;
}

/** Short enough to be a dictionary word or phrase ("bản đồ", "status quo"). */
export function isWordLike(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 40 && t.split(/\s+/).length <= 3;
}

/** One meaning group from the dictionary: a language and part of speech, with its senses. */
export interface DictionaryEntry {
  language: string;
  partOfSpeech: string;
  definitions: string[];
}

interface WiktionaryDefinition {
  definition?: string;
}
interface WiktionaryUsage {
  partOfSpeech?: string;
  language?: string;
  definitions?: WiktionaryDefinition[];
}

/** Text of a Wiktionary HTML snippet. DOMParser documents never run scripts. */
function plainText(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  doc.querySelectorAll("script, style").forEach((el) => el.remove());
  return (doc.body.textContent ?? "").replace(/\s+/g, " ").trim();
}

const MAX_ENTRIES = 4;
const MAX_SENSES = 3;

/**
 * Looks a word up in Wiktionary. Entries in the book's language come first,
 * then English, then the rest. Returns [] when there is no entry; throws when
 * the dictionary can't be reached.
 */
export async function lookupWord(word: string, opts: { bookLanguage?: string; dictionaryUrl?: string; signal?: AbortSignal } = {}): Promise<DictionaryEntry[]> {
  const base = (opts.dictionaryUrl ?? WIKTIONARY).replace(/\/+$/, "");
  const tries = [...new Set([word.trim(), word.trim().toLowerCase()])];
  let data: Record<string, WiktionaryUsage[]> | null = null;
  for (const w of tries) {
    const res = await fetch(`${base}/api/rest_v1/page/definition/${encodeURIComponent(w.replace(/ /g, "_"))}`, { signal: opts.signal });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`The dictionary answered ${res.status}.`);
    data = await res.json();
    break;
  }
  if (!data) return [];
  const book = opts.bookLanguage?.slice(0, 2).toLowerCase();
  const rank = (code: string) => (code === book ? 0 : code === "en" ? 1 : 2);
  const entries: DictionaryEntry[] = [];
  for (const code of Object.keys(data).sort((a, b) => rank(a) - rank(b))) {
    for (const usage of data[code] ?? []) {
      const definitions = (usage.definitions ?? [])
        .map((d) => plainText(d.definition ?? ""))
        .filter(Boolean)
        .slice(0, MAX_SENSES);
      if (definitions.length) entries.push({ language: usage.language ?? code, partOfSpeech: usage.partOfSpeech ?? "", definitions });
    }
  }
  return entries.slice(0, MAX_ENTRIES);
}

/** Wiktionary's page for a word, to read more. */
export function wiktionaryPage(word: string, dictionaryUrl = WIKTIONARY): string {
  return `${dictionaryUrl.replace(/\/+$/, "")}/wiki/${encodeURIComponent(word.trim().replace(/ /g, "_"))}`;
}

export const TRANSLATE_SYSTEM =
  "You translate text from a book. Translate the text inside <translate> into the language it names, keeping its meaning and tone. Reply with the translation only: no notes, no quotes, no explanations.";

export function translateRequest(text: string, target: string): string {
  return `<translate to="${LANGUAGES[target] ?? target}">\n${text.trim()}\n</translate>`;
}
