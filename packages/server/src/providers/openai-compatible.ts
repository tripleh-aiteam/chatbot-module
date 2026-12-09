/** OpenAI-compatible chat completions (OpenAI, vLLM, OpenClaw Gateway, Ollama's /v1, LM Studio, …). Server side only. */
import { resolveSecret } from "../config.js";
import { ensureOk, fetchWithTimeout, readSSE } from "./http-util.js";
import type { ToolSpec } from "../app-registry.js";
import type { ChatProvider, ProviderChunk, ProviderInput } from "./types.js";

/** Tool definitions in the chat-completions ("function") form; also accepted by Ollama's native API. */
export function functionTools(tools: ToolSpec[] | undefined) {
  return tools?.length ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {};
}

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
        body: JSON.stringify({ ...this.extraBody, model: this.model, messages: input.messages, stream: true, ...(input.maxOutputTokens ? { max_tokens: input.maxOutputTokens } : {}), ...functionTools(input.tools) }),
      },
      this.timeoutMs,
      signal,
    );
    await ensureOk(res, "The OpenAI-compatible service");
    yield* parseOpenAIStream(res);
  }
}

export async function* parseOpenAIStream(res: Response): AsyncIterable<ProviderChunk> {
  // tool calls arrive in pieces (name first, arguments as text fragments), keyed by index; emitted when complete
  const calls = new Map<number, { name: string; args: string }>();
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
    for (const tc of Array.isArray(choice?.delta?.tool_calls) ? choice.delta.tool_calls : []) {
      const i = typeof tc?.index === "number" ? tc.index : 0;
      const c = calls.get(i) ?? { name: "", args: "" };
      if (typeof tc?.function?.name === "string") c.name += tc.function.name;
      if (typeof tc?.function?.arguments === "string") c.args += tc.function.arguments;
      calls.set(i, c);
    }
    if (choice?.finish_reason === "length") yield { type: "finish", reason: "length" };
    if (obj?.usage) yield { type: "usage", inputTokens: obj.usage.prompt_tokens, outputTokens: obj.usage.completion_tokens };
  }
  for (const c of calls.values()) {
    if (!c.name) continue;
    let args: unknown = {};
    try {
      args = c.args ? JSON.parse(c.args) : {};
    } catch {
      continue; // malformed arguments: the proposal is dropped, never guessed
    }
    yield { type: "tool_call", name: c.name, arguments: args };
  }
}
