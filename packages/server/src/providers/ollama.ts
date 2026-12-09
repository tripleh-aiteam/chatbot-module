/** Ollama native chat API (local models on the same machine or a company model server). */
import { ensureOk, fetchWithTimeout, readNDJSON } from "./http-util.js";
import { functionTools } from "./openai-compatible.js";
import { ProviderError, type ChatProvider, type ProviderChunk, type ProviderInput } from "./types.js";

export class OllamaProvider implements ChatProvider {
  readonly kind = "ollama";

  constructor(
    private readonly baseUrl: string,
    readonly model: string,
    private readonly options: Record<string, unknown> = {},
    private readonly timeoutMs = 300_000,
  ) {}

  async *stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const res = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/+$/, "")}/api/chat`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, messages: input.messages, stream: true, options: input.maxOutputTokens ? { ...this.options, num_predict: input.maxOutputTokens } : this.options, ...functionTools(input.tools) }),
      },
      this.timeoutMs,
      signal,
    );
    await ensureOk(res, "Ollama");
    for await (const line of readNDJSON(res)) {
      const obj = line as { message?: { content?: string; tool_calls?: { function?: { name?: unknown; arguments?: unknown } }[] }; done?: boolean; done_reason?: string; error?: string; prompt_eval_count?: number; eval_count?: number };
      if (obj.error) throw new ProviderError(`Ollama: ${obj.error}`, "upstream_error", false);
      if (obj.message?.content) yield { type: "text", delta: obj.message.content };
      for (const tc of obj.message?.tool_calls ?? []) {
        const name = tc?.function?.name;
        if (typeof name === "string" && name) yield { type: "tool_call", name, arguments: tc.function?.arguments ?? {} };
      }
      if (obj.done) {
        yield { type: "usage", inputTokens: obj.prompt_eval_count, outputTokens: obj.eval_count };
        yield { type: "finish", reason: obj.done_reason === "length" ? "length" : "stop" };
      }
    }
  }
}
