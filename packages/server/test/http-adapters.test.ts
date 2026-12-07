/**
 * Adapters to EXISTING project backends, tested against a real HTTP server that imitates them
 * (a FastAPI-style JSON endpoint, a 1.x /chatbot/talk backend, an SSE text stream, an OpenAI-compatible gateway,
 * and a project search endpoint).
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectConfig } from "../src/projects.js";
import { project, streamChat, testApp } from "./helpers.js";

let upstream: FastifyInstance;
let base = "";
const received: Record<string, { headers: Record<string, unknown>; body: any }[]> = {};

beforeAll(async () => {
  upstream = Fastify();
  const record = (name: string, req: { headers: Record<string, unknown>; body: unknown }) => (received[name] ??= []).push({ headers: req.headers, body: req.body });
  upstream.post("/legacy/chatbot/talk", async (req) => {
    record("legacy", req);
    return { reply: "Legacy backend says hi", action: { type: "navigate", to: "/vip" }, intent: "greet" };
  });
  upstream.post("/fastapi/answer", async (req) => {
    record("json", req);
    return { data: { answer: `FastAPI answer to: ${(req.body as { message: string }).message}` }, actions: [{ type: "suggest_replies", replies: ["More"] }] };
  });
  upstream.post("/sse/answer", async (req, reply) => {
    record("sse", req);
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream" });
    for (const t of ["Streamed ", "from ", "SSE"]) reply.raw.write(`data: ${t}\n\n`);
    reply.raw.write("event: done\ndata: end\n\n");
    reply.raw.end();
  });
  upstream.post("/openai/v1/chat/completions", async (req, reply) => {
    record("openai", req);
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream" });
    for (const t of ["Open", "AI-compatible"]) reply.raw.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
    reply.raw.write("data: [DONE]\n\n");
    reply.raw.end();
  });
  upstream.post("/search", async (req) => {
    record("search", req);
    return { hits: [{ doc_id: "x1", heading: "Existing RAG hit", body: "From the project's own index.", relevance: 0.9 }] };
  });
  upstream.post("/broken", async (_req, reply) => reply.code(500).send({ detail: "Traceback: secret internals" }));
  base = await upstream.listen({ port: 0, host: "127.0.0.1" });
  process.env.TEST_UPSTREAM_KEY = "upstream-secret-123";
});

afterAll(async () => {
  await upstream.close();
});

async function chatWith(p: ProjectConfig, message = "hello") {
  const { app } = await testApp({ projects: [p] });
  return streamChat(app, p.id, { message });
}

describe("HTTP provider adapters", () => {
  it("legacy-talk: forwards a 1.x TalkRequest and keeps the sanitized action", async () => {
    const r = await chatWith(project({ provider: { kind: "http", url: `${base}/legacy/chatbot/talk`, format: "legacy-talk" }, rag: { kind: "none" } }));
    expect(r.text).toBe("Legacy backend says hi");
    expect(r.events.find((e) => e.event === "action")).toMatchObject({ data: { action: { type: "navigate", to: "/vip" } } });
    expect(received.legacy.at(-1)!.body).toMatchObject({ query: "hello", agentId: "demo" });
  });

  it("json: reads the reply and actions at configured paths and sends secret headers resolved on the server", async () => {
    const r = await chatWith(
      project({
        provider: { kind: "http", url: `${base}/fastapi/answer`, format: "json", replyPath: "data.answer", actionsPath: "actions", headers: { "x-api-key": "env:TEST_UPSTREAM_KEY" } },
        rag: { kind: "none" },
      }),
      "what is new?",
    );
    expect(r.text).toBe("FastAPI answer to: what is new?");
    expect(r.events.find((e) => e.event === "action")).toMatchObject({ data: { action: { type: "suggest_replies", replies: ["More"] } } });
    const call = received.json.at(-1)!;
    expect(call.headers["x-api-key"]).toBe("upstream-secret-123");
    expect(call.body).toMatchObject({ projectId: "demo", message: "what is new?", language: "en" });
    expect(JSON.stringify(r.events)).not.toContain("upstream-secret-123");
  });

  it("sse-text: streams text deltas from the project backend", async () => {
    const r = await chatWith(project({ provider: { kind: "http", url: `${base}/sse/answer`, format: "sse-text" }, rag: { kind: "none" } }));
    expect(r.text).toBe("Streamed from SSE");
    expect(r.events.filter((e) => e.event === "token")).toHaveLength(3);
  });

  it("openai-compatible provider streams from a chat-completions gateway", async () => {
    const r = await chatWith(project({ provider: { kind: "openai-compatible", baseUrl: `${base}/openai/v1`, model: "gw-model", apiKey: "env:TEST_UPSTREAM_KEY" }, rag: { kind: "none" } }));
    expect(r.text).toBe("OpenAI-compatible");
    const call = received.openai.at(-1)!;
    expect(call.headers.authorization).toBe("Bearer upstream-secret-123");
    expect(call.body).toMatchObject({ model: "gw-model", stream: true });
    expect(call.body.messages[0].role).toBe("system");
  });

  it("upstream failures become a generic, retryable error without leaking the upstream body", async () => {
    const r = await chatWith(project({ provider: { kind: "http", url: `${base}/broken`, format: "json" }, rag: { kind: "none" } }));
    expect(r.events.at(-1)).toMatchObject({ event: "error", data: { code: "upstream_http_500", retryable: true } });
    expect(JSON.stringify(r.events)).not.toContain("Traceback");
  });
});

describe("HTTP RAG adapter", () => {
  it("maps the project's own search results to citations", async () => {
    const r = await chatWith(
      project({
        rag: { kind: "http", url: `${base}/search`, queryField: "q", topKField: "k", resultsPath: "hits", map: { sourceId: "doc_id", title: "heading", snippet: "body", score: "relevance" } },
      }),
      "anything",
    );
    expect(received.search.at(-1)!.body).toEqual({ q: "anything", k: 4 });
    expect(r.events.find((e) => e.event === "citations")).toMatchObject({
      data: { citations: [{ index: 1, sourceId: "x1", title: "Existing RAG hit", snippet: "From the project's own index.", score: 0.9 }] },
    });
    expect(r.text).toContain("Existing RAG hit");
  });
});
