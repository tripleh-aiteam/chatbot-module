/** OpenAI-compatible chat completions (OpenAI, vLLM, OpenClaw Gateway, Ollama's /v1, LM Studio, …). Server side only. */
import { resolveSecret } from "../config.js";
import { ensureOk, fetchWithTimeout, readSSE } from "./http-util.js";
import type { ChatProvider, ProviderChunk, ProviderInput } from "./types.js";

export class OpenAICompatibleProvider implements ChatProvider {
  readonly kind = "openai-compatible";

  constructor(
    private readonly baseUrl: string,
    readonly model: string,
    private readonly apiKey?: string,
    private readonly extraBody: Record<string, unknown> = {},
    private readonly timeoutMs = 120_000,
  ) {}

  async *stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const key = resolveSecret(this.apiKey);
    const res = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ ...this.extraBody, model: this.model, messages: input.messages, stream: true, ...(input.maxOutputTokens ? { max_tokens: input.maxOutputTokens } : {}) }),
      },
      this.timeoutMs,
      signal,
    );
    await ensureOk(res, "The OpenAI-compatible service");
    yield* parseOpenAIStream(res);
  }
}

export async function* parseOpenAIStream(res: Response): AsyncIterable<ProviderChunk> {
  for await (const { data } of readSSE(res)) {
    if (data === "[DONE]") break;
    let obj: any;
    try {
      obj = JSON.parse(data);
    } catch {
      continue;
    }
    const choice = obj?.choices?.[0];
    const delta = choice?.delta?.content;
    if (typeof delta === "string" && delta) yield { type: "text", delta };
    if (choice?.finish_reason === "length") yield { type: "finish", reason: "length" };
    if (obj?.usage) yield { type: "usage", inputTokens: obj.usage.prompt_tokens, outputTokens: obj.usage.completion_tokens };
  }
}
