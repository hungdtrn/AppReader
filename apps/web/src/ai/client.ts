// Streams an answer from the AI provider you chose, with your own key:
// Claude through the official Anthropic SDK, or any OpenAI-compatible server
// (Ollama, LM Studio, OpenAI…) through its /chat/completions endpoint.

import Anthropic from "@anthropic-ai/sdk";
import { ASK_SYSTEM, type AskTurn } from "@appreader/core";
import { type AiSettings, DEFAULT_BASE_URL } from "./settings";

export interface StreamHandlers {
  onText: (delta: string) => void;
  signal: AbortSignal;
}

export class AskError extends Error {}

/** Sends the conversation (the last user turn holds the sources) and streams the answer. */
export async function streamAnswer(settings: AiSettings, turns: AskTurn[], h: StreamHandlers): Promise<void> {
  if (settings.provider === "anthropic") return streamClaude(settings, turns, h);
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
  try {
    const stream = client.beta.messages.stream(
      {
        model: settings.model,
        max_tokens: 16000,
        system: ASK_SYSTEM,
        // Chat: answers should come quickly.
        output_config: { effort: "low" },
        // If Claude declines (a safety classifier false positive), let the API
        // retry on a fallback model instead of stopping.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages,
      },
      { signal: h.signal },
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") h.onText(event.delta.text);
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") throw new AskError("The model declined to answer this question.");
    if (final.stop_reason === "max_tokens") h.onText("\n\n[The answer was cut off.]");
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
    res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: settings.model,
        stream: true,
        messages: [{ role: "system", content: ASK_SYSTEM }, ...turns.map((t) => ({ role: t.role, content: t.text }))],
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
