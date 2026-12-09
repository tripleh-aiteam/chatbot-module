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

describe("ChatClient conversation lifecycle", () => {
  function fixed(status: number, body: string, headers: Record<string, string>) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(body, { status, headers });
    }) as typeof fetch;
    return { fetchImpl, calls };
  }

  it("exports with the server's filename only when it is safe", async () => {
    const ok = fixed(200, "# t", { "content-type": "text/markdown; charset=utf-8", "content-disposition": 'attachment; filename="chatbot-conversation-2026-12-08-abcdef12.md"' });
    const c = new ChatClient({ baseUrl: "http://x", projectId: "p", userId: "u", fetch: ok.fetchImpl });
    const f = await c.exportConversation("abcdef12-0000-4000-8000-000000000000", "markdown");
    expect(f).toEqual({ filename: "chatbot-conversation-2026-12-08-abcdef12.md", contentType: "text/markdown; charset=utf-8", text: "# t" });
    expect(ok.calls[0].url).toBe("http://x/v1/projects/p/conversations/abcdef12-0000-4000-8000-000000000000/export?format=markdown");

    for (const evil of ['attachment; filename="../../etc/passwd"', 'attachment; filename="a/b.json"', 'attachment; filename="a b<x>.json"']) {
      const bad = fixed(200, "{}", { "content-type": "application/json", "content-disposition": evil });
      const c2 = new ChatClient({ baseUrl: "http://x", projectId: "p", userId: "u", fetch: bad.fetchImpl });
      expect((await c2.exportConversation("../weird/id", "json")).filename).toMatch(/^chatbot-conversation-[A-Za-z0-9-]+\.json$/);
    }
  });

  it("deletes with DELETE and maps 404 to a not-found error", async () => {
    const ok = fixed(200, JSON.stringify({ conversationId: "c1", deleted: true, alreadyDeleted: false, stoppedAnswers: 0, attachmentsDeleted: 0, attachmentsKept: 0 }), { "content-type": "application/json" });
    const c = new ChatClient({ baseUrl: "http://x", projectId: "p", userId: "u", fetch: ok.fetchImpl });
    expect((await c.deleteConversation("c1")).deleted).toBe(true);
    expect(ok.calls[0].init.method).toBe("DELETE");
    const gone = fixed(404, JSON.stringify({ error: { code: "conversation_not_found", message: "no" } }), { "content-type": "application/json" });
    const c2 = new ChatClient({ baseUrl: "http://x", projectId: "p", userId: "u", fetch: gone.fetchImpl });
    await expect(c2.deleteConversation("c1")).rejects.toMatchObject({ status: 404 });
  });
});

describe("ChatClient.myUsage (2.7)", () => {
  it("reads the caller's own usage from /me/usage", async () => {
    const report = { day: "2026-12-09", user: { requests: 2, inputTokens: 80, outputTokens: 20 }, budget: { dailyTokensPerUser: 1000, remainingForUser: 900 } };
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const client = new ChatClient({ baseUrl: "http://api.test", projectId: "p1", userId: "u1", fetch: fetchImpl });
    expect(await client.myUsage()).toEqual(report);
    expect(calls).toEqual(["http://api.test/v1/projects/p1/me/usage"]);
  });
});
