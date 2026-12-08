/**
 * Adapter to an EXISTING project backend (for example a FastAPI service). The project keeps its own models, prompts
 * and RAG; this server only forwards the conversation and turns the answer into v2 stream events.
 *
 * Generic request body (formats "json" and "sse-text"):
 *   { projectId, conversationId, userId, message, language, history: [{role, content}], citations, context }
 * userId is informational: an upstream that holds per-user data must take identity from the signed assertion in
 * Authorization (provider.identity "signed-assertion"; see auth/assertion.ts), never from the body.
 */
import { upstreamIdentityHeaders } from "../auth/assertion.js";
import type { ProviderConfig } from "../projects.js";
import { chunk } from "./mock.js";
import { ensureOk, fetchWithTimeout, getPath, readSSE, resolveHeaders } from "./http-util.js";
import { parseOpenAIStream } from "./openai-compatible.js";
import { ProviderError, type ChatProvider, type ProviderChunk, type ProviderInput } from "./types.js";

type HttpConfig = Extract<ProviderConfig, { kind: "http" }>;

export class HttpBackendProvider implements ChatProvider {
  readonly kind = "http";
  readonly model?: string;

  constructor(private readonly config: HttpConfig) {
    this.model = config.model;
  }

  async *stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const c = this.config;
    let identity: Record<string, string>;
    try {
      // The upstream learns the user ONLY from this assertion (signed for its audience). The browser's token is never sent.
      identity = await upstreamIdentityHeaders(c.identity, input.principal, "chat");
    } catch (e) {
      throw new ProviderError(`Could not create the upstream identity assertion: ${(e as Error).message}`, "upstream_identity_failed");
    }
    const headers = { "content-type": "application/json", ...resolveHeaders(c.headers), ...identity };
    const timeout = c.timeoutMs ?? 120_000;

    if (c.format === "legacy-talk") {
      // 1.x contract: POST /chatbot/talk { query, language, agentId, history } -> { reply, action?, ... }
      const body = {
        query: input.query,
        language: input.language,
        agentId: input.project.id,
        history: input.history.filter((m) => m.role !== "system").map((m) => ({ role: m.role, text: m.content })),
        currentPath: typeof input.context?.path === "string" ? input.context.path : undefined,
      };
      const res = await fetchWithTimeout(c.url, { method: "POST", headers, body: JSON.stringify(body) }, timeout, signal);
      await ensureOk(res, "The project backend");
      const data = (await res.json()) as { reply?: unknown; action?: unknown };
      if (typeof data.reply !== "string") throw new ProviderError("The project backend returned no reply", "upstream_bad_response");
      for (const piece of chunk(data.reply)) yield { type: "text", delta: piece };
      if (data.action) yield { type: "action", action: data.action };
      yield { type: "finish", reason: "stop" };
      return;
    }

    if (c.format === "openai-stream") {
      const res = await fetchWithTimeout(
        c.url,
        { method: "POST", headers: { ...headers, accept: "text/event-stream" }, body: JSON.stringify({ model: c.model, messages: input.messages, stream: true }) },
        timeout,
        signal,
      );
      await ensureOk(res, "The project backend");
      yield* parseOpenAIStream(res);
      return;
    }

    const body = {
      projectId: input.project.id,
      conversationId: input.conversationId,
      userId: input.userId,
      message: input.query,
      language: input.language,
      history: input.history.filter((m) => m.role !== "system"),
      citations: input.citations,
      context: input.context,
    };

    if (c.format === "sse-text") {
      const res = await fetchWithTimeout(c.url, { method: "POST", headers: { ...headers, accept: "text/event-stream" }, body: JSON.stringify(body) }, timeout, signal);
      await ensureOk(res, "The project backend");
      for await (const { event, data } of readSSE(res)) {
        if (data === "[DONE]" || event === "done") break;
        if (event === "error") throw new ProviderError(`The project backend reported an error: ${data.slice(0, 120)}`, "upstream_error");
        if (event === "action") {
          try {
            yield { type: "action", action: JSON.parse(data) };
          } catch {
            /* ignore malformed action */
          }
          continue;
        }
        yield { type: "text", delta: data };
      }
      yield { type: "finish", reason: "stop" };
      return;
    }

    // "json"
    const res = await fetchWithTimeout(c.url, { method: "POST", headers, body: JSON.stringify(body) }, timeout, signal);
    await ensureOk(res, "The project backend");
    const data = await res.json();
    const reply = getPath(data, c.replyPath ?? "reply");
    if (typeof reply !== "string") throw new ProviderError(`The project backend's response has no string at "${c.replyPath ?? "reply"}"`, "upstream_bad_response");
    for (const piece of chunk(reply)) yield { type: "text", delta: piece };
    const actions = c.actionsPath ? getPath(data, c.actionsPath) : undefined;
    if (Array.isArray(actions)) for (const action of actions) yield { type: "action", action };
    yield { type: "finish", reason: "stop" };
  }
}
