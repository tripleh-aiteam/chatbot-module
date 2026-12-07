import { describe, expect, it, vi } from "vitest";
import { ChatClient, ChatbotError } from "../src/client/index";
import { formatSSE, type StreamEvent } from "../src/protocol/index";

/** A fetch that answers with an SSE body delivered in awkward pieces. */
function sseFetch(events: StreamEvent[], opts: { split?: number; status?: number; extra?: string } = {}) {
  const wire = events.map(formatSSE).join("") + (opts.extra ?? "");
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const bytes = new TextEncoder().encode(wire);
    const size = opts.split ?? 7;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
        controller.close();
      },
    });
    return new Response(body, { status: opts.status ?? 200, headers: { "content-type": "text/event-stream" } });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const start: StreamEvent = { event: "start", data: { conversationId: "c1", userMessageId: "u1", messageId: "m1", provider: "mock" } };
const done: StreamEvent = { event: "done", data: { messageId: "m1", finishReason: "stop" } };

describe("ChatClient.stream", () => {
  it("streams tokens in order, reports citations, and sends the user header", async () => {
    const { fetchImpl, calls } = sseFetch([
      start,
      { event: "citations", data: { citations: [{ index: 1, sourceId: "s", title: "T", snippet: "S" }] } },
      { event: "token", data: { delta: "Hello " } },
      { event: "token", data: { delta: "안녕 " } },
      { event: "token", data: { delta: "world" } },
      done,
    ]);
    const client = new ChatClient({ baseUrl: "http://api.test/", projectId: "p1", userId: "u-42", fetch: fetchImpl, headers: () => ({ authorization: "Bearer host-session" }) });
    const tokens: string[] = [];
    const r = await client.stream({ message: "hi" }, { onToken: (d) => tokens.push(d) });
    expect(tokens).toEqual(["Hello ", "안녕 ", "world"]);
    expect(r).toMatchObject({ conversationId: "c1", messageId: "m1", text: "Hello 안녕 world", finishReason: "stop" });
    expect(r.citations).toHaveLength(1);
    expect(calls[0].url).toBe("http://api.test/v1/projects/p1/chat/stream");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["x-chatbot-user"]).toBe("u-42");
    expect(headers.authorization).toBe("Bearer host-session");
  });

  it("drops unsafe actions and keeps safe ones", async () => {
    const { fetchImpl } = sseFetch([
      start,
      { event: "action", data: { action: { type: "script", code: "steal()" } as never } },
      { event: "action", data: { action: { type: "navigate", to: "/home" } } },
      done,
    ]);
    const r = await new ChatClient({ baseUrl: "http://x", projectId: "p", fetch: fetchImpl }).stream({ message: "go" });
    expect(r.actions).toEqual([{ type: "navigate", to: "/home", label: undefined }]);
  });

  it("throws a ChatbotError for an error event and for a stream that ends early", async () => {
    const failing = sseFetch([start, { event: "error", data: { code: "upstream_timeout", message: "slow", retryable: true } }]);
    await expect(new ChatClient({ baseUrl: "http://x", projectId: "p", fetch: failing.fetchImpl }).stream({ message: "q" })).rejects.toMatchObject({
      code: "upstream_timeout",
      retryable: true,
    });
    const cut = sseFetch([start, { event: "token", data: { delta: "par" } }]);
    await expect(new ChatClient({ baseUrl: "http://x", projectId: "p", fetch: cut.fetchImpl }).stream({ message: "q" })).rejects.toBeInstanceOf(ChatbotError);
  });

  it("turns HTTP errors with a JSON body into ChatbotError", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: "project_not_found", message: "Unknown project." } }), { status: 404 })) as unknown as typeof fetch;
    await expect(new ChatClient({ baseUrl: "http://x", projectId: "nope", fetch: fetchImpl }).project()).rejects.toMatchObject({
      code: "project_not_found",
      status: 404,
    });
  });

  it("resolves as cancelled when aborted", async () => {
    const controller = new AbortController();
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(formatSSE(start) + formatSSE({ event: "token", data: { delta: "partial" } })));
          init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const p = new ChatClient({ baseUrl: "http://x", projectId: "p", fetch: fetchImpl }).stream({ message: "q" }, { onToken: () => controller.abort() }, controller.signal);
    await expect(p).resolves.toMatchObject({ finishReason: "cancelled", text: "partial" });
  });
});
