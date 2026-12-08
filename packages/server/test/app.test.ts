import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/providers/index.js";
import { ORIGIN, project, recordingProvider, seedShared, streamChat, testApp } from "./helpers.js";

describe("health and project info", () => {
  it("reports memory mode honestly as not durable", async () => {
    const { app } = await testApp();
    const health = (await app.inject("/v1/health")).json();
    expect(health).toMatchObject({ status: "ok", protocol: "2", persistence: { mode: "memory", durable: false }, projects: ["demo"], auth: { environment: "development", demoProjects: ["demo"] } });
    const info = (await app.inject("/v1/projects/demo")).json();
    expect(info.features).toMatchObject({ streaming: true, rag: true, attachments: true, persistence: { durable: false } });
    expect(info.auth).toEqual({ mode: "demo", methods: [] });
    expect((await app.inject("/v1/projects/nope")).statusCode).toBe(404);
  });
});

describe("streamed chat", () => {
  it("emits start, citations, tokens, done in order and persists both messages", async () => {
    const { app, storage } = await testApp();
    await seedShared(storage, project(), { sourceId: "d1", title: "Launch plan", text: "The beta launch is on 15 March." });

    const { res, events, text } = await streamChat(app, "demo", { message: "When is the beta launch?" }, { "x-chatbot-user": "alice" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
    const names = events.map((e) => e.event);
    // 2.2: the turn goes through the server's queue, so "queued" comes first
    expect(names[0]).toBe("queued");
    expect(names[1]).toBe("start");
    expect(names[2]).toBe("citations");
    expect(names.at(-1)).toBe("done");
    expect(names.filter((n) => n === "token").length).toBeGreaterThan(3);
    expect(text).toContain("Launch plan");
    expect(text).toContain("[1]");

    const start = events[1].data as { conversationId: string; messageId: string };
    const messages = (await app.inject({ url: `/v1/projects/demo/conversations/${start.conversationId}/messages`, headers: { "x-chatbot-user": "alice" } })).json().messages;
    expect(messages.map((m: { role: string; status: string }) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "complete"],
    ]);
    expect(messages[1].content).toBe(text);
    expect(messages[1].citations[0].title).toBe("Launch plan");
  });

  it("continues a conversation with history, and hides it from other users", async () => {
    const { provider, seen } = recordingProvider([{ type: "text", delta: "ok" }]);
    const { app } = await testApp({ providerFor: () => provider });
    const first = await streamChat(app, "demo", { message: "first question" }, { "x-chatbot-user": "alice" });
    const conversationId = (first.events[0].data as { conversationId: string }).conversationId;
    await streamChat(app, "demo", { message: "second question", conversationId }, { "x-chatbot-user": "alice" });
    const roles = seen[1].messages.map((m) => `${m.role}:${m.content}`);
    expect(roles.slice(1)).toEqual(["user:first question", "assistant:ok", "user:second question"]);

    const bob = await app.inject({ url: `/v1/projects/demo/conversations/${conversationId}/messages`, headers: { "x-chatbot-user": "bob" } });
    expect(bob.statusCode).toBe(404);
    const bobChat = await streamChat(app, "demo", { message: "hi", conversationId }, { "x-chatbot-user": "bob" });
    expect(bobChat.events.at(-1)).toMatchObject({ event: "error", data: { code: "conversation_not_found" } });
    expect((await app.inject({ url: "/v1/projects/demo/conversations", headers: { "x-chatbot-user": "bob" } })).json().conversations).toEqual([]);
  });

  it("drops unsafe provider actions and forwards safe ones", async () => {
    const { provider } = recordingProvider([
      { type: "text", delta: "done" },
      { type: "action", action: { type: "script", code: "steal()" } },
      { type: "action", action: { type: "navigate", to: "javascript:alert(1)" } },
      { type: "action", action: { type: "ui_command", command: "open_settings" } },
    ]);
    const { app } = await testApp({ providerFor: () => provider });
    const { events } = await streamChat(app, "demo", { message: "do it" });
    const actions = events.filter((e) => e.event === "action").map((e) => (e.data as { action: unknown }).action);
    expect(actions).toEqual([{ type: "ui_command", command: "open_settings", params: undefined, label: undefined }]);
  });

  it("reports provider failures as an error event and marks the answer as error", async () => {
    const failing = {
      kind: "failing",
      async *stream() {
        yield { type: "text" as const, delta: "partial " };
        throw new ProviderError("upstream exploded with internal detail", "upstream_http_500", true);
      },
    };
    const { app } = await testApp({ providerFor: () => failing });
    const { events } = await streamChat(app, "demo", { message: "hi" }, { "x-chatbot-user": "u" });
    const err = events.at(-1)!;
    expect(err).toMatchObject({ event: "error", data: { code: "upstream_http_500", retryable: true } });
    expect(JSON.stringify(err)).not.toContain("internal detail");
    const cid = (events[0].data as { conversationId: string }).conversationId;
    const msgs = (await app.inject({ url: `/v1/projects/demo/conversations/${cid}/messages`, headers: { "x-chatbot-user": "u" } })).json().messages;
    expect(msgs[1]).toMatchObject({ status: "error", content: "partial " });
  });

  it("answers bad requests with JSON errors before streaming", async () => {
    const { app } = await testApp();
    const res = await app.inject({ method: "POST", url: "/v1/projects/demo/chat/stream", payload: { message: "  " } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("empty_message");
    const long = await streamChat(app, "demo", { message: "x".repeat(9000) });
    expect(long.events.at(-1)).toMatchObject({ event: "error", data: { code: "message_too_long" } });
  });

  it("single-shot /chat returns the whole answer", async () => {
    const { app } = await testApp();
    const res = await app.inject({ method: "POST", url: "/v1/projects/demo/chat", payload: { message: "hello" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().message.content).toContain("Mock reply from the Demo assistant");
  });
});

describe("origins, auth and limits", () => {
  it("allows listed origins (CORS) and refuses others before any work", async () => {
    const { app } = await testApp();
    const ok = await app.inject({ url: "/v1/projects/demo", headers: { origin: ORIGIN } });
    expect(ok.headers["access-control-allow-origin"]).toBe(ORIGIN);
    const preflight = await app.inject({ method: "OPTIONS", url: "/v1/projects/demo/chat/stream", headers: { origin: ORIGIN, "access-control-request-method": "POST" } });
    expect(preflight.statusCode).toBe(204);
    const bad = await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", headers: { origin: "http://evil.example" } });
    expect(bad.statusCode).toBe(403);
    expect(bad.json().error.code).toBe("origin_not_allowed");
  });

  it("refuses the removed 2.0 auth kinds (none, bearer) at start", async () => {
    await expect(testApp({ projects: [project({ auth: { kind: "bearer", tokens: "env:X" } as never })] })).rejects.toThrow(/removed in 2.1/);
    await expect(testApp({ projects: [project({ auth: { kind: "none" } as never })] })).rejects.toThrow(/removed in 2.1/);
    await expect(testApp({ projects: [project({ auth: undefined as never })] })).rejects.toThrow(/"auth" is required/);
  });

  it("rate-limits per client and project", async () => {
    const { app } = await testApp({ projects: [project({ rateLimitPerMinute: 2 })] });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await app.inject("/v1/projects/demo/conversations")).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it("rejects invalid demo user ids", async () => {
    const { app } = await testApp();
    const res = await app.inject({ url: "/v1/projects/demo/conversations", headers: { "x-chatbot-user": "a b/../c" } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_user");
  });
});

describe("attachments and documents", () => {
  function multipart(name: string, type: string, content: string) {
    const boundary = "----testboundary";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n${content}\r\n--${boundary}--\r\n`;
    return { payload: body, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "x-chatbot-user": "alice" } };
  }

  it("stores a text file, extracts it, and gives it to the model as data", async () => {
    const { provider, seen } = recordingProvider([{ type: "text", delta: "read it" }]);
    const { app } = await testApp({ providerFor: () => provider });
    const up = await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...multipart("notes.txt", "text/plain", "Budget is 3 million won.") });
    expect(up.statusCode).toBe(201);
    const ref = up.json();
    expect(ref).toMatchObject({ name: "notes.txt", contentType: "text/plain", textExtracted: true });
    await streamChat(app, "demo", { message: "What is the budget?", attachmentIds: [ref.id] }, { "x-chatbot-user": "alice" });
    expect(seen[0].messages[0].content).toContain("Budget is 3 million won.");
    // another user cannot use alice's attachment
    const bob = await streamChat(app, "demo", { message: "x", attachmentIds: [ref.id] }, { "x-chatbot-user": "bob" });
    expect(bob.events.at(-1)).toMatchObject({ event: "error", data: { code: "attachment_not_found" } });
  });

  it("refuses disallowed types, oversize files, and projects without attachments", async () => {
    const { app } = await testApp({ projects: [project(), project({ id: "noatt", attachments: { enabled: false } })] });
    expect((await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...multipart("x.exe", "application/x-msdownload", "MZ") })).statusCode).toBe(415);
    expect((await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...multipart("big.txt", "text/plain", "x".repeat(70 * 1024)) })).statusCode).toBe(413);
    expect((await app.inject({ method: "POST", url: "/v1/projects/noatt/attachments", ...multipart("a.txt", "text/plain", "a") })).statusCode).toBe(400);
  });

  it("ingests documents server-to-server only, then finds them", async () => {
    const { app } = await testApp();
    const doc = { sourceId: "faq-1", title: "Refund policy", text: "Refunds are possible within 14 days of purchase." };
    const fromBrowser = await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: doc, headers: { origin: ORIGIN } });
    expect(fromBrowser.statusCode).toBe(403);
    const ok = await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: doc });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ sourceId: "faq-1", chunks: 1 });
    const found = (await app.inject({ method: "POST", url: "/v1/projects/demo/search", payload: { query: "How many days for refunds?" } })).json();
    expect(found.results[0]).toMatchObject({ index: 1, sourceId: "faq-1", title: "Refund policy" });
  });
});

describe("legacy 1.x compatibility routes", () => {
  it("/chatbot/talk answers a 1.x TalkRequest", async () => {
    const { app } = await testApp();
    const res = await app.inject({ method: "POST", url: "/chatbot/talk", payload: { query: "open /reports please", agentId: "demo", language: "en", history: [] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ language: "en", action: { type: "navigate", to: "/reports" } });
    expect(res.json().reply).toContain("Mock reply");
    expect((await app.inject({ method: "POST", url: "/chatbot/talk", payload: { query: "x", agentId: "missing" } })).statusCode).toBe(404);
  });

  it("/chatbot/talk/stream speaks the openai-stream format the 1.x client reads", async () => {
    const { app } = await testApp();
    const res = await app.inject({ method: "POST", url: "/chatbot/talk/stream", payload: { query: "hello", agentId: "demo" } });
    const lines = res.body.split("\n").filter((l) => l.startsWith("data: "));
    expect(lines.at(-1)).toBe("data: [DONE]");
    const text = lines
      .slice(0, -1)
      .map((l) => JSON.parse(l.slice(6)))
      .map((o) => o.choices?.[0]?.delta?.content ?? "")
      .join("");
    expect(text).toContain("Mock reply from the Demo assistant");
  });
});

describe("actions in history (2.2)", () => {
  it("a completed answer keeps its sanitized actions, so a reload or another tab shows the same buttons", async () => {
    const { provider } = recordingProvider([
      { type: "text", delta: "Here." },
      { type: "action", action: { type: "navigate", to: "/reports", label: "Open reports" } },
      { type: "action", action: { type: "script", code: "alert(1)" } }, // dropped by sanitizeAction
    ]);
    const { app, storage } = await testApp({ providerFor: () => provider });
    const r = await streamChat(app, "demo", { message: "reports?" }, { "x-chatbot-user": "u1" });
    const cid = (r.events.find((e) => e.event === "start")!.data as { conversationId: string }).conversationId;
    const read = async () =>
      (await app.inject({ url: `/v1/projects/demo/conversations/${cid}/messages`, headers: { "x-chatbot-user": "u1" } })).json().messages as { role: string; actions?: unknown[] }[];
    expect((await read()).find((m) => m.role === "assistant")!.actions).toEqual([{ type: "navigate", to: "/reports", label: "Open reports" }]);

    // defence in depth: an unsafe action that somehow reached storage is not served
    const answer = (await storage.conversations.listMessages(cid)).find((m) => m.role === "assistant")!;
    await (storage.conversations as unknown as { updateMessageSync: (id: string, p: object) => void }).updateMessageSync(answer.id, {
      actions: [{ type: "navigate", to: "javascript:alert(1)" }, { type: "ui_command", command: "open_settings" }],
    });
    expect((await read()).find((m) => m.role === "assistant")!.actions).toEqual([{ type: "ui_command", command: "open_settings" }]);
    await app.close();
  });
});
