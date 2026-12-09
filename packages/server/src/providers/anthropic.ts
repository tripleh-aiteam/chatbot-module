/**
 * Anthropic Messages API (native), streamed. Server side only; the key comes from the server environment ("env:NAME").
 *
 * POST {baseUrl}/v1/messages with x-api-key and anthropic-version; SSE events:
 *   message_start (usage.input_tokens), content_block_delta (delta.type "text_delta"), message_delta (stop_reason,
 *   usage.output_tokens), message_stop, error.
 * Tools (2.8.1): `tools: [{ name, description, input_schema }]`. A call arrives as content_block_start
 *   (content_block.type "tool_use", name), then content_block_delta "input_json_delta" pieces (partial_json), then
 *   content_block_stop; the joined JSON must be an object, otherwise the call is dropped. The server then checks it.
 * Tested against a fake server only (see docs/PROVIDERS.md): never marked verified against the real service.
 */
import { resolveSecret } from "../config.js";
import { ensureOk, fetchWithTimeout, readSSE } from "./http-util.js";
import { ProviderError, type ChatProvider, type PromptMessage, type ProviderChunk, type ProviderInput, type ToolSpec } from "./types.js";

/** Anthropic's tool format. */
export function anthropicTools(tools: ToolSpec[] | undefined) {
  return tools?.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {};
}

/** A tool call's arguments as a plain object, or null (malformed or not an object). */
export function argsObject(v: unknown): Record<string, unknown> | null {
  let x = v;
  if (typeof x === "string") {
    if (!x.trim()) return {};
    try {
      x = JSON.parse(x);
    } catch {
      return null;
    }
  }
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
}

export const ANTHROPIC_VERSION = "2023-06-01";

/** System text apart; the rest as alternating user/assistant turns starting with a user turn (merged when repeated). */
export function splitSystem(messages: PromptMessage[]): { system: string; turns: { role: "user" | "assistant"; content: string }[] } {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const turns: { role: "user" | "assistant"; content: string }[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const last = turns[turns.length - 1];
    if (last && last.role === m.role) last.content += `\n\n${m.content}`;
    else turns.push({ role: m.role, content: m.content });
  }
  while (turns.length && turns[0].role !== "user") turns.shift();
  return { system, turns };
}

export class AnthropicProvider implements ChatProvider {
  readonly kind = "anthropic";

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = "https://api.anthropic.com",
    private readonly maxOutputTokens = 1024,
    private readonly timeoutMs = 60_000,
  ) {}

  async *stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const key = resolveSecret(this.apiKey);
    if (!key) throw new ProviderError("Anthropic: no API key is configured", "provider_not_configured", false);
    const { system, turns } = splitSystem(input.messages);
    const res = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/+$/, "")}/v1/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
        body: JSON.stringify({ model: this.model, max_tokens: input.maxOutputTokens ?? this.maxOutputTokens, ...(system ? { system } : {}), messages: turns, ...anthropicTools(input.tools), stream: true }),
      },
      this.timeoutMs,
      signal,
    );
    await ensureOk(res, "Anthropic");
    let inputTokens: number | undefined;
    // tool_use blocks being received, by content block index
    const calls = new Map<number, { name: string; json: string; start: unknown }>();
    for await (const { data } of readSSE(res)) {
      let obj: any;
      try {
        obj = JSON.parse(data);
      } catch {
        continue;
      }
      switch (obj?.type) {
        case "message_start":
          inputTokens = obj.message?.usage?.input_tokens;
          break;
        case "content_block_start":
          if (obj.content_block?.type === "tool_use" && typeof obj.content_block.name === "string") calls.set(obj.index, { name: obj.content_block.name, json: "", start: obj.content_block.input });
          break;
        case "content_block_delta":
          if (obj.delta?.type === "text_delta" && typeof obj.delta.text === "string" && obj.delta.text) yield { type: "text", delta: obj.delta.text };
          else if (obj.delta?.type === "input_json_delta" && typeof obj.delta.partial_json === "string") {
            const c = calls.get(obj.index);
            if (c) c.json += obj.delta.partial_json;
          }
          break;
        case "content_block_stop": {
          const c = calls.get(obj.index);
          if (c) {
            calls.delete(obj.index);
            const args = c.json ? argsObject(c.json) : argsObject(c.start ?? {});
            if (args) yield { type: "tool_call", name: c.name, arguments: args };
          }
          break;
        }
        case "message_delta":
          if (obj.usage) yield { type: "usage", inputTokens: obj.usage.input_tokens ?? inputTokens, outputTokens: obj.usage.output_tokens };
          if (obj.delta?.stop_reason === "max_tokens") yield { type: "finish", reason: "length" };
          break;
        case "error": {
          const t = String(obj.error?.type ?? "error");
          // overloaded and rate limits are worth trying again (or on a fallback); other errors are not
          throw new ProviderError(`Anthropic: ${t}`, `upstream_${t}`, t === "overloaded_error" || t === "rate_limit_error" || t === "api_error");
        }
      }
    }
  }
}
