/**
 * Google Gemini API (native generateContent), streamed. Server side only; the key comes from the server environment.
 *
 * POST {baseUrl}/models/{model}:streamGenerateContent?alt=sse with x-goog-api-key. Each SSE data line is a
 * GenerateContentResponse: candidates[0].content.parts[].text, candidates[0].finishReason ("MAX_TOKENS" = cut),
 * usageMetadata.promptTokenCount / candidatesTokenCount.
 * Tools (2.8.1): `tools: [{ functionDeclarations: [{ name, description, parametersJsonSchema }] }]`; a call arrives as
 *   a part `functionCall: { name, args }`. Arguments that are not an object are dropped; the server then checks them.
 * Tested against a fake server only (see docs/PROVIDERS.md): never marked verified against the real service.
 */
import { resolveSecret } from "../config.js";
import { argsObject, splitSystem } from "./anthropic.js";
import { ensureOk, fetchWithTimeout, readSSE } from "./http-util.js";
import { ProviderError, type ChatProvider, type ProviderChunk, type ProviderInput, type ToolSpec } from "./types.js";

/** Gemini's tool format: JSON Schema parameters (parametersJsonSchema). */
export function geminiTools(tools: ToolSpec[] | undefined) {
  return tools?.length ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] } : {};
}

export class GeminiProvider implements ChatProvider {
  readonly kind = "gemini";

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = "https://generativelanguage.googleapis.com/v1beta",
    private readonly maxOutputTokens = 1024,
    private readonly timeoutMs = 60_000,
  ) {}

  async *stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const key = resolveSecret(this.apiKey);
    if (!key) throw new ProviderError("Gemini: no API key is configured", "provider_not_configured", false);
    const { system, turns } = splitSystem(input.messages);
    const body = {
      ...(system ? { system_instruction: { parts: [{ text: system }] } } : {}),
      contents: turns.map((t) => ({ role: t.role === "assistant" ? "model" : "user", parts: [{ text: t.content }] })),
      generationConfig: { maxOutputTokens: input.maxOutputTokens ?? this.maxOutputTokens },
      ...geminiTools(input.tools),
    };
    const res = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`,
      { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body) },
      this.timeoutMs,
      signal,
    );
    await ensureOk(res, "Gemini");
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    let finish: "stop" | "length" = "stop";
    for await (const { data } of readSSE(res)) {
      let obj: any;
      try {
        obj = JSON.parse(data);
      } catch {
        continue;
      }
      if (obj?.error) throw new ProviderError(`Gemini: ${obj.error.status ?? "error"}`, `upstream_${String(obj.error.status ?? "error").toLowerCase()}`, obj.error.code >= 500 || obj.error.code === 429);
      const cand = obj?.candidates?.[0];
      for (const part of cand?.content?.parts ?? []) {
        if (typeof part?.text === "string" && part.text && !part.thought) yield { type: "text", delta: part.text };
        else if (part?.functionCall && typeof part.functionCall.name === "string") {
          const args = argsObject(part.functionCall.args ?? {});
          if (args) yield { type: "tool_call", name: part.functionCall.name, arguments: args };
        }
      }
      if (cand?.finishReason === "MAX_TOKENS") finish = "length";
      if (obj?.usageMetadata) usage = { inputTokens: obj.usageMetadata.promptTokenCount, outputTokens: obj.usageMetadata.candidatesTokenCount };
    }
    if (usage) yield { type: "usage", ...usage };
    if (finish === "length") yield { type: "finish", reason: "length" };
  }
}
