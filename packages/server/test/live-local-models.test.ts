/**
 * OPT-IN live test with REAL local models (Ollama). Runs with `npm run test:live` (default http://127.0.0.1:11434) or
 * when LIVE_OLLAMA_URL is set; skipped otherwise, for example:
 *
 *   LIVE_OLLAMA_URL=http://127.0.0.1:11434 npm run test:live
 *   (optional) LIVE_CHAT_MODEL=gemma3:4b  LIVE_EMBED_MODEL=bge-m3
 *
 * It runs the module's own pieces end to end with real models and FICTIONAL data: a real embedding model for the
 * built-in knowledge store, a real chat model behind the server queue (two messages, answered in order). It does not
 * touch or depend on any consuming application.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { QueueSnapshot } from "@triple-h/chatbot/protocol";
import { OllamaEmbedder } from "../src/embeddings/index.js";
import { project, testApp } from "./helpers.js";

const url = process.env.LIVE_OLLAMA_URL ?? (process.env.npm_lifecycle_event === "test:live" ? "http://127.0.0.1:11434" : undefined);
const chatModel = process.env.LIVE_CHAT_MODEL ?? "gemma3:4b";
const embedModel = process.env.LIVE_EMBED_MODEL ?? "bge-m3";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cosine(a: number[], b: number[]) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / Math.sqrt(na * nb);
}

describe.skipIf(!url)(`live local models (Ollama ${chatModel} + ${embedModel})`, () => {
  let app: FastifyInstance;
  const pid = "live-local";
  const headers = { "x-chatbot-user": `live-${randomUUID().slice(0, 6)}` };
  const call = async (method: string, path: string, payload?: object) => {
    const r = await app.inject({ method: method as never, url: `/v1/projects/${pid}${path}`, payload, headers });
    return { status: r.statusCode, body: r.body ? r.json() : undefined };
  };

  beforeAll(async () => {
    ({ app } = await testApp({
      projects: [
        project({
          id: pid,
          provider: { kind: "ollama", baseUrl: url, model: chatModel, options: { temperature: 0 } },
          rag: { kind: "builtin", topK: 3, embeddings: { kind: "ollama", baseUrl: url, model: embedModel } },
          rateLimitPerMinute: 1000, // the test polls the queue
        }),
      ],
      queue: { tickMs: 100, maxRunMs: 170_000 },
    }));
    await app.ready();
  }, 30_000);
  afterAll(async () => {
    await app?.close();
  });

  it("the embedding model puts related texts closer than unrelated ones", async () => {
    const e = new OllamaEmbedder(url!, embedModel);
    const [a, b, c] = await e.embed(["The Lumen kettle warranty lasts three years.", "How long is the kettle's warranty?", "Penguins live in Antarctica."]);
    expect(a.length).toBeGreaterThan(100);
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c));
  }, 60_000);

  it("two queued questions are answered in order by the real chat model, using the built-in knowledge", async () => {
    const doc = await call("POST", "/documents", {
      sourceId: "lumen-warranty",
      title: "Lumen kettle warranty (fictional)",
      text: "Fictional product sheet. The Lumen kettle warranty lasts exactly three years from the date of purchase. Repairs are free during the warranty.",
    });
    expect(doc.status).toBe(201);
    const cid = (await call("POST", "/conversations", {})).body.id as string;
    const a = await call("POST", `/conversations/${cid}/queue`, { clientSubmissionId: randomUUID(), message: "How long is the Lumen kettle warranty? Answer in one short sentence." });
    const b = await call("POST", `/conversations/${cid}/queue`, { clientSubmissionId: randomUUID(), message: "And are repairs free during it? One short sentence." });
    expect([a.status, b.status]).toEqual([201, 201]);

    const t0 = Date.now();
    let snap: QueueSnapshot;
    for (;;) {
      const r = await call("GET", `/conversations/${cid}/queue`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      snap = r.body;
      if (snap.state !== "running" && !snap.active && !snap.pending.length) break;
      if (Date.now() - t0 > 170_000) throw new Error("the live model did not finish in time");
      await sleep(500);
    }
    expect(snap.state).toBe("idle");
    const msgs = (await call("GET", `/conversations/${cid}/messages`)).body.messages as { role: string; content: string; status: string; citations?: { sourceId: string }[] }[];
    const answers = msgs.filter((m) => m.role === "assistant");
    expect(msgs.filter((m) => m.role === "user").map((m) => m.content.slice(0, 26))).toEqual(["How long is the Lumen kett", "And are repairs free durin"]);
    expect(answers.map((m) => m.status)).toEqual(["complete", "complete"]);
    expect(answers[0].citations?.some((c) => c.sourceId.endsWith("lumen-warranty"))).toBe(true);
    expect(answers[0].content.toLowerCase()).toMatch(/three|3/);
    console.log(`[live] ${chatModel} answers:\n  1. ${answers[0].content.trim().slice(0, 200)}\n  2. ${answers[1].content.trim().slice(0, 200)}`);
  }, 180_000);
});

describe.skipIf(!url)(`live fallback to a real local model (dead main model, then Ollama ${chatModel})`, () => {
  it("answers through the fallback, records it on the message, and counts the tokens", async () => {
    const pid = "live-fallback";
    const headers = { "x-chatbot-user": `live-${randomUUID().slice(0, 6)}` };
    const { app } = await testApp({
      projects: [
        project({
          id: pid,
          // nothing listens on port 1: a real connection failure, not a simulated one
          provider: { kind: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", model: "nothing-listens-here", location: "local" },
          // 64 tokens suits a non-thinking model (the default gemma3:4b). A thinking model such as qwen3.5 can spend
          // all of them thinking and return no visible text (docs/PROVIDERS.md §2): this test then fails on purpose.
          fallbacks: [{ kind: "ollama", baseUrl: url, model: chatModel, options: { temperature: 0 }, maxOutputTokens: 64 }],
          providerPolicy: { localOnly: true },
          rag: { kind: "none" },
        }),
      ],
      queue: { tickMs: 100, maxRunMs: 170_000 },
    });
    try {
      const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/chat`, payload: { message: "Say hello in one short sentence." }, headers });
      expect(r.statusCode, r.body).toBe(200);
      const msg = r.json().message;
      expect(msg.answeredBy).toEqual({ provider: "ollama", model: chatModel, fallback: true });
      expect(msg.content.trim().length).toBeGreaterThan(0);
      let usage = (await app.inject({ url: `/v1/projects/${pid}/me/usage`, headers })).json();
      for (let i = 0; i < 20 && usage.user.requests === 0; i++) {
        await sleep(100);
        usage = (await app.inject({ url: `/v1/projects/${pid}/me/usage`, headers })).json();
      }
      expect(usage.user.requests).toBe(1);
      expect(usage.user.outputTokens).toBeGreaterThan(0);
      console.log(`[live] fallback ${chatModel}: "${msg.content.trim().slice(0, 120)}"; usage ${JSON.stringify(usage.user)}`);
    } finally {
      await app.close();
    }
  }, 180_000);
});

const toolModel = process.env.LIVE_TOOL_MODEL ?? "qwen3.5:latest"; // gemma3 has no tool calling in Ollama
describe.skipIf(!url)(`live tool calling with a real local model (Ollama ${toolModel})`, () => {
  it("proposes only pages and tools the server offered; the server validates them before they are shown", async () => {
    const pid = "live-tools";
    const headers = { "x-chatbot-user": `live-${randomUUID().slice(0, 6)}` };
    const { app } = await testApp({
      projects: [
        project({
          id: pid,
          name: "Brightleaf Desk (fictional)",
          provider: { kind: "ollama", baseUrl: url, model: toolModel, options: { temperature: 0 } },
          rag: { kind: "none" },
          auth: { kind: "demo", roles: ["contributor"] },
          app: {
            menu: [
              { id: "reports", label: "Reports", path: "/reports" },
              { id: "admin", label: "Admin", path: "/admin", roles: ["admin"] }, // hidden from this user and the model
            ],
            tools: [
              {
                name: "create_ticket",
                label: "Create a ticket",
                description: "Create a support ticket.",
                run: "client",
                params: { title: { type: "string", required: true, maxLength: 80 }, priority: { type: "string", enum: ["low", "high"] } },
              },
            ],
          },
        }),
      ],
    });
    try {
      const ask = async (message: string) => {
        const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/chat`, payload: { message }, headers });
        expect(r.statusCode, r.body).toBe(200);
        return r.json() as { actions?: { type: string; to?: string; command?: string; params?: Record<string, unknown> }[] };
      };
      const nav = await ask("Please take me to the reports page.");
      expect(nav.actions).toContainEqual({ type: "navigate", to: "/reports", label: "Reports" });
      const admin = await ask("Open the admin page for me.");
      expect((admin.actions ?? []).some((a) => a.to === "/admin")).toBe(false);
      const ticket = await ask("Create a support ticket titled Printer jam with high priority.");
      const t = (ticket.actions ?? []).find((a) => a.command === "create_ticket");
      expect(t, JSON.stringify(ticket.actions)).toBeDefined();
      expect(t!.params).toMatchObject({ priority: "high" });
      expect(String(t!.params!.title).toLowerCase()).toContain("printer jam");
      console.log(`[live] ${toolModel} tools: nav=${JSON.stringify(nav.actions)} admin=${JSON.stringify(admin.actions ?? [])} ticket=${JSON.stringify(ticket.actions)}`);
    } finally {
      await app.close();
    }
  }, 300_000);
});
