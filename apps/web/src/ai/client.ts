// Streams an answer from the AI provider you chose, with your own key:
// Claude through the official Anthropic SDK, or any OpenAI-compatible server
// (Ollama, LM Studio, OpenAI…) through its /chat/completions endpoint.

import Anthropic from "@anthropic-ai/sdk";
import { ASK_SYSTEM, type AskSource, type AskTurn, WEB_SYSTEM, webSource } from "@appreader/core";
import { netFetch } from "../platform/net";
import { type AiSettings, DEFAULT_BASE_URL } from "./settings";

export interface StreamHandlers {
  onText: (delta: string) => void;
  signal: AbortSignal;
  /** Instructions other than the learning buddy's (e.g. translating, for Look up). */
  system?: string;
  /** Search internet: Claude may search the web; cited pages are numbered from `firstNumber`. */
  web?: {
    firstNumber: number;
    onSource: (source: AskSource) => void;
    onSearching: (query: string) => void;
  };
}

/** Web search tool, at most this many searches per question (each is billed). */
const WEB_SEARCHES = 5;
/** A long web search can pause the turn; resume it at most this many times. */
const MAX_RESUMES = 3;

export class AskError extends Error {}

/** Sends the conversation (the last user turn holds the sources) and streams the answer. */
export async function streamAnswer(settings: AiSettings, turns: AskTurn[], h: StreamHandlers): Promise<void> {
  if (settings.provider === "anthropic") return streamClaude(settings, turns, h);
  if (h.web) throw new AskError("Ask AI with web needs Claude. Choose Claude (Anthropic API key) in AI settings.");
  return streamOpenAI(settings, turns, h);
}

async function streamClaude(settings: AiSettings, turns: AskTurn[], h: StreamHandlers): Promise<void> {
  const client = new Anthropic({
    apiKey: settings.apiKey,
    baseURL: settings.baseURL || undefined,
    // The key is yours, typed into this app on your own device, and requests
    // go straight from the app to Anthropic.
    dangerouslyAllowBrowser: true,
  });
  const messages: Anthropic.Beta.BetaMessageParam[] = turns.map((t) => ({ role: t.role, content: t.text }));
  // Web pages cited so far, by address, with their number in the answer.
  const pages = new Map<string, number>();
  let next = h.web?.firstNumber ?? 1;
  try {
    for (let resume = 0; ; resume++) {
      const stream = client.beta.messages.stream(
        {
          model: settings.model,
          max_tokens: 16000,
          system: h.system ?? (h.web ? WEB_SYSTEM : ASK_SYSTEM),
          // Chat: answers should come quickly.
          output_config: { effort: "low" },
          // If Claude declines (a safety classifier false positive), let the API
          // retry on a fallback model instead of stopping.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          ...(h.web ? { tools: [{ type: "web_search_20260318" as const, name: "web_search" as const, max_uses: WEB_SEARCHES }] } : {}),
          messages,
        },
        { signal: h.signal },
      );
      // Citations arrive while a text block streams; their numbers go after it.
      let cited: number[] = [];
      for await (const event of stream) {
        if (event.type === "content_block_start") {
          cited = [];
          const block = event.content_block;
          if (block.type === "server_tool_use" && block.name === "web_search") h.web?.onSearching("");
        } else if (event.type === "content_block_delta") {
          if (event.delta.type === "text_delta") h.onText(event.delta.text);
          else if (event.delta.type === "citations_delta" && h.web) {
            const c = event.delta.citation;
            if (c.type !== "web_search_result_location") continue;
            let n = pages.get(c.url);
            if (n === undefined) {
              n = next++;
              pages.set(c.url, n);
              h.web.onSource(webSource(n, { url: c.url, title: c.title, citedText: c.cited_text }));
            }
            if (!cited.includes(n)) cited.push(n);
          }
        } else if (event.type === "content_block_stop" && cited.length) {
          h.onText(cited.map((n) => ` [${n}]`).join(""));
          cited = [];
        }
      }
      const final = await stream.finalMessage();
      if (final.stop_reason === "pause_turn" && resume < MAX_RESUMES) {
        // A long search paused the turn: send it back unchanged and the server carries on.
        messages.push({ role: "assistant", content: final.content });
        continue;
      }
      if (final.stop_reason === "refusal") throw new AskError("The model declined to answer this question.");
      if (final.stop_reason === "max_tokens") h.onText("\n\n[The answer was cut off.]");
      if (final.stop_reason === "pause_turn") h.onText("\n\n[The web search took too long and was stopped.]");
      for (const block of final.content) {
        if (block.type === "web_search_tool_result" && !Array.isArray(block.content)) {
          const code = block.content.error_code;
          if (pages.size === 0) h.onText(`\n\n[Web search failed: ${code === "max_uses_exceeded" ? "too many searches" : code.replace(/_/g, " ")}.]`);
        }
      }
      return;
    }
  } catch (e) {
    if (e instanceof AskError || h.signal.aborted) throw e;
    if (e instanceof Anthropic.AuthenticationError) throw new AskError("Anthropic rejected the API key. Check it in AI settings.");
    if (e instanceof Anthropic.PermissionDeniedError) throw new AskError("This API key may not use that model.");
    if (e instanceof Anthropic.NotFoundError) throw new AskError(`Model “${settings.model}” was not found. Check it in AI settings.`);
    if (e instanceof Anthropic.RateLimitError) throw new AskError("Too many requests right now. Try again in a moment.");
    if (e instanceof Anthropic.APIConnectionError) throw new AskError("Couldn’t reach the AI service. Check your connection.");
    if (e instanceof Anthropic.APIError) throw new AskError(`The AI service returned an error (${e.status ?? "?"}): ${e.message}`);
    throw e;
  }
}

async function streamOpenAI(settings: AiSettings, turns: AskTurn[], h: StreamHandlers): Promise<void> {
  const base = (settings.baseURL || DEFAULT_BASE_URL.openai).replace(/\/+$/, "");
  let res: Response;
  try {
    res = await netFetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: settings.model,
        stream: true,
        messages: [{ role: "system", content: h.system ?? ASK_SYSTEM }, ...turns.map((t) => ({ role: t.role, content: t.text }))],
      }),
      signal: h.signal,
    });
  } catch (e) {
    if (h.signal.aborted) throw e;
    throw new AskError(`Couldn’t reach ${base}. Is the server running?`);
  }
  if (!res.ok || !res.body) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new AskError(`The AI server returned an error (${res.status})${detail ? `: ${detail}` : ""}`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const data = line.match(/^data:\s*(.*)$/)?.[1]?.trim();
      if (!data || data === "[DONE]") continue;
      try {
        const delta = (JSON.parse(data) as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta?.content;
        if (delta) h.onText(delta);
      } catch {
        // A partial or non-JSON line: skip it.
      }
    }
  }
}
