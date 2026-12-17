// AI settings: which provider, model and key to use. Kept on this device only
// (localStorage), never in the vault, so your key is not synced or shared.

export type Provider = "anthropic" | "openai";

export interface AiSettings {
  provider: Provider;
  /** API key (optional for local servers such as Ollama). */
  apiKey: string;
  model: string;
  /** Server address; empty for the provider's default. */
  baseURL: string;
}

const KEY = "appreader.ai";

export const DEFAULT_MODEL: Record<Provider, string> = {
  anthropic: "claude-opus-5-5",
  openai: "llama3.1",
};

export const DEFAULT_BASE_URL: Record<Provider, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "http://localhost:11434/v1",
};

export function loadAiSettings(): AiSettings | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<AiSettings>;
    const provider: Provider = s.provider === "openai" ? "openai" : "anthropic";
    return {
      provider,
      apiKey: typeof s.apiKey === "string" ? s.apiKey : "",
      model: typeof s.model === "string" && s.model.trim() ? s.model.trim() : DEFAULT_MODEL[provider],
      baseURL: typeof s.baseURL === "string" ? s.baseURL.trim() : "",
    };
  } catch {
    return null;
  }
}

export function saveAiSettings(s: AiSettings | null): void {
  if (s) localStorage.setItem(KEY, JSON.stringify(s));
  else localStorage.removeItem(KEY);
}

/** Ready to ask: Claude needs a key; an OpenAI-compatible server needs an address or key. */
export function isConfigured(s: AiSettings | null): s is AiSettings {
  if (!s) return false;
  return s.provider === "anthropic" ? !!s.apiKey : !!(s.baseURL || s.apiKey);
}
