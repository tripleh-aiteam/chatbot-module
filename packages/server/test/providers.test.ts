/**
 * Stage D (2.7): provider chain, cloud adapters, budgets and usage.
 *
 * Everything here runs against in-process fakes: a scripted provider for the chain rules, and small local HTTP servers
 * that speak the Anthropic Messages and Gemini streamGenerateContent formats. Passing these tests means the adapters
 * build the documented request and read the documented stream; it does NOT mean they were checked against the real
 * services (no credentials or spending approval exist for that; see docs/PROVIDERS.md).
 *
 * Usage storage also runs against PostgreSQL when TEST_DATABASE_URL is set (random project ids, shared database).
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrator.js";
import { ProjectRegistry, type ProjectConfig, type ProviderConfig } from "../src/projects.js";
import {
  AnthropicProvider,
  GeminiProvider,
  ProviderChain,
  ProviderError,
  createProviderChain,
  type ChatProvider,
  type ProviderChunk,
  type ProviderInput,
} from "../src/providers/index.js";
import { splitSystem } from "../src/providers/anthropic.js";
import { utcDay } from "../src/chat-service.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import type { Storage, UsageEntry } from "../src/storage/types.js";
import { estimateTokens, estimateToolTokens, planContext } from "../src/context-budget.js";
import { toolCalling } from "../src/app-registry.js";
import { principal, project, streamChat, testApp } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function input(over: Partial<ProviderInput> = {}): ProviderInput {
  return {
    project: project(),
    conversationId: "c1",
    userId: "alice",
    principal: principal(),
    query: "hello",
    language: "en",
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "hello" },
    ],
    history: [],
    citations: [],
    ...over,
  };
}

/** A provider that follows a script per call: "ok" answers, "fail" fails before text, "fail-after-text", "hang". */
function scripted(kind: string, plan: ("ok" | "fail" | "fatal" | "fail-after-text" | "hang" | "stall-after-text")[]) {
  let calls = 0;
  const provider: ChatProvider = {
    kind,
    model: `${kind}-model`,
    async *stream(_input, signal) {
      const step = plan[Math.min(calls, plan.length - 1)];
      calls++;
      if (step === "fail") throw new ProviderError(`${kind} down`, "upstream_unavailable", true);
      if (step === "fatal") throw new ProviderError(`${kind} refused`, "upstream_bad_request", false);
      if (step === "hang") {
        await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
        return;
      }
      yield { type: "text", delta: `${kind} says hi` };
      if (step === "fail-after-text") throw new ProviderError(`${kind} broke`, "upstream_reset", true);
      if (step === "stall-after-text") {
        await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
        return;
      }
      yield { type: "usage", inputTokens: 11, outputTokens: 3 };
      yield { type: "finish", reason: "stop" };
    },
  };
  return { provider, calls: () => calls };
}

const entry = (provider: ChatProvider, over: Partial<ConstructorParameters<typeof ProviderChain>[0][number]> = {}) => ({
  provider,
  location: "local" as const,
  firstTokenMs: 2_000,
  idleMs: 2_000,
  ...over,
});
const policy = (over: Partial<ConstructorParameters<typeof ProviderChain>[1] & object> = {}) => ({
  retries: 0,
  remoteFallbackWithContext: false,
  cooldownFailures: 3,
  cooldownMs: 30_000,
  ...over,
});

async function collect(it: AsyncIterable<ProviderChunk>) {
  const out: ProviderChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}
const textOf = (chunks: ProviderChunk[]) => chunks.flatMap((c) => (c.type === "text" ? [c.delta] : [])).join("");
const routeOf = (chunks: ProviderChunk[]) => chunks.find((c) => c.type === "route") as Extract<ProviderChunk, { type: "route" }> | undefined;
const signal = () => new AbortController().signal;

// ------------------------------------------------------------------------------------------------ chain rules
describe("provider chain", () => {
  it("a lone provider behaves as before: answers, says who answered, and is never retried on its own", async () => {
    const a = scripted("a", ["fail"]);
    const chain = new ProviderChain([entry(a.provider)]);
    await expect(collect(chain.stream(input(), signal()))).rejects.toMatchObject({ code: "upstream_unavailable" });
    expect(a.calls()).toBe(1);
    const b = scripted("b", ["ok"]);
    const out = await collect(new ProviderChain([entry(b.provider)]).stream(input(), signal()));
    expect(textOf(out)).toBe("b says hi");
    expect(routeOf(out)).toMatchObject({ provider: "b", index: 0, fallback: false, skipped: [] });
    // the route comes before the first text
    expect(out.findIndex((c) => c.type === "route")).toBeLessThan(out.findIndex((c) => c.type === "text"));
  });

  it("falls back to the next provider when the first fails before any text", async () => {
    const a = scripted("a", ["fail"]);
    const b = scripted("b", ["ok"]);
    const out = await collect(new ProviderChain([entry(a.provider), entry(b.provider)]).stream(input(), signal()));
    expect(textOf(out)).toBe("b says hi");
    expect(routeOf(out)).toMatchObject({ provider: "b", index: 1, fallback: true, skipped: [{ index: 0, reason: "upstream_unavailable" }] });
  });

  it("never splices two models: a failure after text ends the answer, the fallback is not called", async () => {
    const a = scripted("a", ["fail-after-text"]);
    const b = scripted("b", ["ok"]);
    const chunks: ProviderChunk[] = [];
    await expect(
      (async () => {
        for await (const c of new ProviderChain([entry(a.provider), entry(b.provider)]).stream(input(), signal())) chunks.push(c);
      })(),
    ).rejects.toMatchObject({ code: "upstream_reset" });
    expect(textOf(chunks)).toBe("a says hi");
    expect(b.calls()).toBe(0);
  });

  it("retries the same provider only when the project asks, and only for retryable errors", async () => {
    const a = scripted("a", ["fail", "ok"]);
    const out = await collect(new ProviderChain([entry(a.provider)], policy({ retries: 1 })).stream(input(), signal()));
    expect(textOf(out)).toBe("a says hi");
    expect(a.calls()).toBe(2);

    const fatal = scripted("f", ["fatal", "ok"]);
    const b = scripted("b", ["ok"]);
    const out2 = await collect(new ProviderChain([entry(fatal.provider), entry(b.provider)], policy({ retries: 2 })).stream(input(), signal()));
    expect(fatal.calls()).toBe(1); // not retried: the same request would be refused again
    expect(routeOf(out2)).toMatchObject({ provider: "b", skipped: [{ index: 0, reason: "upstream_bad_request" }] });
  });

  it("cools a failing provider down, skips it while another can answer, and tries it again afterwards", async () => {
    let now = 1_000_000;
    const a = scripted("a", ["fail", "fail", "ok"]);
    const b = scripted("b", ["ok"]);
    const chain = new ProviderChain([entry(a.provider), entry(b.provider)], policy({ cooldownFailures: 2, cooldownMs: 10_000 }), () => now);
    await collect(chain.stream(input(), signal()));
    await collect(chain.stream(input(), signal()));
    expect(a.calls()).toBe(2);
    expect(chain.status()[0]).toMatchObject({ failures: 2, coolingDownUntil: now + 10_000 });

    const skipped = await collect(chain.stream(input(), signal()));
    expect(a.calls()).toBe(2); // not even tried
    expect(routeOf(skipped)).toMatchObject({ provider: "b", skipped: [{ index: 0, reason: "cooling_down" }] });

    now += 10_001;
    const back = await collect(chain.stream(input(), signal()));
    expect(routeOf(back)).toMatchObject({ provider: "a", fallback: false });
    expect(chain.status()[0]).toMatchObject({ failures: 0, coolingDownUntil: 0 });
  });

  it("a lone provider that is cooling down is still tried (there is nobody else)", async () => {
    let now = 0;
    const a = scripted("a", ["fail", "ok"]);
    const chain = new ProviderChain([entry(a.provider)], policy({ cooldownFailures: 1 }), () => now);
    await expect(collect(chain.stream(input(), signal()))).rejects.toThrow();
    const out = await collect(chain.stream(input(), signal()));
    expect(textOf(out)).toBe("a says hi");
  });

  it("does not send retrieved knowledge or attachments to a remote fallback unless the project allows it", async () => {
    const a = scripted("a", ["fail"]);
    const remote = scripted("cloud", ["ok"]);
    const carries = { evidence: true, attachments: false };
    const chain = new ProviderChain([entry(a.provider), entry(remote.provider, { location: "remote" })]);
    await expect(collect(chain.stream(input({ carries }), signal()))).rejects.toMatchObject({ code: "upstream_unavailable" });
    expect(remote.calls()).toBe(0);

    // with only the typed message, the remote fallback may answer
    const out = await collect(chain.stream(input({ carries: { evidence: false, attachments: false } }), signal()));
    expect(routeOf(out)).toMatchObject({ provider: "cloud", fallback: true });

    // attachments count too
    const chain2 = new ProviderChain([entry(scripted("a", ["fail"]).provider), entry(scripted("cloud", ["ok"]).provider, { location: "remote" })]);
    await expect(collect(chain2.stream(input({ carries: { evidence: false, attachments: true } }), signal()))).rejects.toThrow();

    // explicitly allowed
    const allowed = new ProviderChain([entry(scripted("a", ["fail"]).provider), entry(scripted("cloud", ["ok"]).provider, { location: "remote" })], policy({ remoteFallbackWithContext: true }));
    expect(routeOf(await collect(allowed.stream(input({ carries }), signal())))).toMatchObject({ provider: "cloud" });

    // the primary provider is the project's own choice: a remote primary still gets the context
    const primary = new ProviderChain([entry(scripted("cloud", ["ok"]).provider, { location: "remote" })]);
    expect(routeOf(await collect(primary.stream(input({ carries }), signal())))).toMatchObject({ provider: "cloud" });
  });

  it("skips a provider whose context window is too small for the prompt", async () => {
    const small = scripted("small", ["ok"]);
    const big = scripted("big", ["ok"]);
    const long = input({ messages: [{ role: "user", content: "word ".repeat(400) }] });
    const out = await collect(new ProviderChain([entry(small.provider, { contextWindow: 100 }), entry(big.provider, { contextWindow: 32_000 })]).stream(long, signal()));
    expect(small.calls()).toBe(0);
    expect(routeOf(out)).toMatchObject({ provider: "big", skipped: [{ index: 0, reason: "context_too_small" }] });

    await expect(collect(new ProviderChain([entry(scripted("s", ["ok"]).provider, { contextWindow: 100 })]).stream(long, signal()))).rejects.toMatchObject({ code: "no_eligible_provider" });
  });

  it("gives up on a provider that sends nothing before the first-token deadline, then falls back", async () => {
    const slow = scripted("slow", ["hang"]);
    const b = scripted("b", ["ok"]);
    const t0 = Date.now();
    const out = await collect(new ProviderChain([entry(slow.provider, { firstTokenMs: 80 }), entry(b.provider)]).stream(input(), signal()));
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(routeOf(out)).toMatchObject({ provider: "b", skipped: [{ index: 0, reason: "upstream_first_token_timeout" }] });
  });

  it("ends an answer that stops arriving for longer than the idle deadline", async () => {
    const stall = scripted("stall", ["stall-after-text"]);
    const chunks: ProviderChunk[] = [];
    await expect(
      (async () => {
        for await (const c of new ProviderChain([entry(stall.provider, { idleMs: 80 })]).stream(input(), signal())) chunks.push(c);
      })(),
    ).rejects.toMatchObject({ code: "upstream_idle_timeout", retryable: true });
    expect(textOf(chunks)).toBe("stall says hi");
  });

  it("stops at once when the caller cancels (no fallback, no retry)", async () => {
    const ctl = new AbortController();
    const slow = scripted("slow", ["hang"]);
    const b = scripted("b", ["ok"]);
    const run = collect(new ProviderChain([entry(slow.provider), entry(b.provider)], policy({ retries: 2 })).stream(input(), ctl.signal));
    await sleep(30);
    ctl.abort();
    await run.catch(() => undefined);
    expect(b.calls()).toBe(0);
    expect(slow.calls()).toBe(1);
  });

  it("sends tools only to models that can call them, and counts them when checking a context window (2.8.1)", async () => {
    const seen: (unknown[] | undefined)[] = [];
    const spy = (kind: string, fail: boolean): ChatProvider => ({
      kind,
      async *stream(i) {
        seen.push(i.tools);
        if (fail) throw new ProviderError("down", "upstream_unavailable", true);
        yield { type: "text", delta: "ok" };
      },
    });
    const chain = new ProviderChain([entry(spy("a", true)), entry(spy("b", false), { tools: false })], policy());
    await collect(chain.stream(input({ tools: TICKET_TOOLS }), signal()));
    expect(seen).toEqual([TICKET_TOOLS, undefined]);
    // a window that fits the text but not the text plus the tool definitions
    const text = input().messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    const tight = new ProviderChain([entry(spy("c", false), { contextWindow: text + estimateToolTokens(TICKET_TOOLS) - 1 }), entry(spy("d", false))], policy());
    expect(routeOf(await collect(tight.stream(input({ tools: TICKET_TOOLS }), signal())))?.skipped).toEqual([{ index: 0, reason: "context_too_small" }]);
  });

  it("the context budget includes tool definitions (2.8.1)", () => {
    const limits = { contextWindow: 2_000, answerTokens: 500, evidenceTokens: 1_000 };
    const without = planContext({ fixed: ["system", "question"], evidence: [], attachments: [], history: [] }, limits);
    const withTools = planContext({ fixed: ["system", "question"], tools: TICKET_TOOLS, evidence: [], attachments: [], history: [] }, limits);
    expect(withTools.report.tools).toEqual({ count: 2, tokens: estimateToolTokens(TICKET_TOOLS) });
    expect(withTools.report.totalTokens - without.report.totalTokens).toBe(estimateToolTokens(TICKET_TOOLS));
    // tools that alone exceed the room refuse the call instead of being cut silently
    expect(() => planContext({ fixed: ["q"], tools: Array.from({ length: 200 }, () => TICKET_TOOLS[1]), evidence: [], attachments: [], history: [] }, limits)).toThrow(/do not fit/);
  });

  it("says whether the project's models can call tools: all, some or none (2.8.1)", () => {
    const p = (over: Partial<ProjectConfig>) => project({ ...over });
    expect(toolCalling(p({ provider: { kind: "mock" } }))).toBe("all");
    expect(toolCalling(p({ provider: { kind: "mock" }, fallbacks: [{ kind: "ollama", model: "tiny", tools: false }] }))).toBe("some");
    expect(toolCalling(p({ provider: { kind: "ollama", model: "tiny", tools: false } }))).toBe("none");
    expect(() => new ProjectRegistry([p({ provider: { kind: "http", url: "http://127.0.0.1:9/x", format: "json", tools: true } as ProviderConfig })])).toThrow(/cannot receive tools/);
  });

  it("passes the provider's output limit to the adapter", async () => {
    const seen: (number | undefined)[] = [];
    const p: ChatProvider = {
      kind: "seen",
      async *stream(i) {
        seen.push(i.maxOutputTokens);
        yield { type: "text", delta: "x" };
      },
    };
    await collect(new ProviderChain([entry(p, { maxOutputTokens: 77 })]).stream(input(), signal()));
    expect(seen).toEqual([77]);
  });
});

// ------------------------------------------------------------------------------------------------ config
describe("provider configuration", () => {
  const reg = (over: Partial<ProjectConfig>) => new ProjectRegistry([project(over)]);

  it("accepts anthropic and gemini with a key taken from the environment, and builds a chain", () => {
    const p = project({
      provider: { kind: "ollama", model: "qwen3.5" },
      fallbacks: [
        { kind: "anthropic", model: "claude-test", apiKey: "env:FAKE_ANTHROPIC_KEY" },
        { kind: "gemini", model: "gemini-test", apiKey: "env:FAKE_GEMINI_KEY", timeouts: { firstTokenMs: 5_000 } },
      ],
      providerPolicy: { retries: 1, cooldown: { failures: 2, ms: 5_000 } },
    });
    expect(() => new ProjectRegistry([p])).not.toThrow();
    const chain = createProviderChain(p);
    expect(chain.entries.map((e) => [e.provider.kind, e.location, e.firstTokenMs])).toEqual([
      ["ollama", "local", 120_000],
      ["anthropic", "remote", 120_000],
      ["gemini", "remote", 5_000],
    ]);
    expect(chain.policy).toMatchObject({ retries: 1, cooldownFailures: 2, cooldownMs: 5_000, remoteFallbackWithContext: false });
  });

  it("refuses a key written into the config file", () => {
    expect(() => reg({ provider: { kind: "anthropic", model: "m", apiKey: "sk-ant-literal" } as ProviderConfig })).toThrow(/apiKey/);
    expect(() => reg({ provider: { kind: "gemini", model: "m", apiKey: "AIza-literal" } as ProviderConfig })).toThrow(/apiKey/);
  });

  it("refuses to call a cloud service local", () => {
    expect(() => reg({ provider: { kind: "anthropic", model: "m", apiKey: "env:K", location: "local" } })).toThrow(/remote service/);
  });

  it("localOnly refuses to load when any provider or fallback is remote", () => {
    expect(() =>
      reg({ provider: { kind: "ollama", model: "q" }, fallbacks: [{ kind: "gemini", model: "g", apiKey: "env:K" }], providerPolicy: { localOnly: true } }),
    ).toThrow(/localOnly.*fallbacks\[0\] \(gemini\)/);
    expect(() => reg({ provider: { kind: "openai-compatible", baseUrl: "https://api.example.test/v1", model: "m" }, providerPolicy: { localOnly: true } })).toThrow(/localOnly/);
    // an OpenAI-compatible server on this machine can be marked local
    expect(() =>
      reg({ provider: { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "m", location: "local" }, providerPolicy: { localOnly: true } }),
    ).not.toThrow();
  });

  it("limits fallbacks, retries, cooldown and budgets to sane values", () => {
    const m: ProviderConfig = { kind: "mock" };
    expect(() => reg({ fallbacks: [m, m, m, m, m] })).toThrow(/at most 4/);
    expect(() => reg({ fallbacks: [{ kind: "http", url: "http://127.0.0.1:9/x" } as ProviderConfig] })).toThrow(/http/);
    expect(() => reg({ providerPolicy: { retries: 9 } })).toThrow(/retries/);
    expect(() => reg({ providerPolicy: { cooldown: { failures: 0 } } })).toThrow(/cooldown/);
    expect(() => reg({ budget: { dailyTokensPerUser: 5 } })).toThrow(/dailyTokensPerUser/);
  });

  it("refuses development fault injection in a fallback in production", async () => {
    await expect(
      testApp({ projects: [project({ fallbacks: [{ kind: "mock", faults: true }] })], policy: { environment: "production", allowDemoAuth: false } }),
    ).rejects.toThrow(/fault/i);
  });
});

// ------------------------------------------------------------------------------------------------ cloud adapters (fakes)
interface Seen {
  url: string;
  headers: IncomingMessage["headers"];
  body: any;
}
async function fakeServer(reply: (seen: Seen) => { status?: number; events?: string[]; json?: unknown }) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const s = { url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      seen.push(s);
      const r = reply(s);
      if (r.json !== undefined) {
        res.writeHead(r.status ?? 400, { "content-type": "application/json" });
        res.end(JSON.stringify(r.json));
        return;
      }
      res.writeHead(r.status ?? 200, { "content-type": "text/event-stream" });
      for (const e of r.events ?? []) res.write(e);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, seen, close: () => new Promise((r) => server.close(r)) };
}
const TICKET_TOOLS = [
  { name: "open_page", description: "Open a page.", parameters: { type: "object" as const, properties: { page: { type: "string", enum: ["reports"] } }, required: ["page"], additionalProperties: false as const } },
  { name: "create_ticket", description: "Create a ticket.", parameters: { type: "object" as const, properties: { title: { type: "string", maxLength: 200 } }, required: ["title"], additionalProperties: false as const } },
];
const sse = (event: string | null, data: unknown) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;

describe("Anthropic adapter [fake server]", () => {
  beforeAll(() => {
    process.env.FAKE_ANTHROPIC_KEY = "test-key-anthropic";
  });

  it("splits system text from the turns and starts with a user turn", () => {
    expect(
      splitSystem([
        { role: "system", content: "S1" },
        { role: "assistant", content: "stray" },
        { role: "user", content: "u1" },
        { role: "user", content: "u2" },
        { role: "assistant", content: "a1" },
        { role: "system", content: "S2" },
        { role: "user", content: "u3" },
      ]),
    ).toEqual({ system: "S1\n\nS2", turns: [{ role: "user", content: "u1\n\nu2" }, { role: "assistant", content: "a1" }, { role: "user", content: "u3" }] });
  });

  it("sends the documented request and reads text, usage and a cut-off answer", async () => {
    const srv = await fakeServer(() => ({
      events: [
        sse("message_start", { type: "message_start", message: { usage: { input_tokens: 21 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        sse("ping", { type: "ping" }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there" } }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 2 } }),
        sse("message_stop", { type: "message_stop" }),
      ],
    }));
    try {
      const out = await collect(new AnthropicProvider("claude-test", "env:FAKE_ANTHROPIC_KEY", srv.base, 300).stream(input({ maxOutputTokens: 50 }), signal()));
      expect(textOf(out)).toBe("Hello there");
      expect(out).toContainEqual({ type: "usage", inputTokens: 21, outputTokens: 2 });
      expect(out).toContainEqual({ type: "finish", reason: "length" });
      const s = srv.seen[0];
      expect(s.url).toBe("/v1/messages");
      expect(s.headers["x-api-key"]).toBe("test-key-anthropic");
      expect(s.headers["anthropic-version"]).toBe("2023-06-01");
      expect(s.body).toEqual({ model: "claude-test", max_tokens: 50, system: "You are helpful.", messages: [{ role: "user", content: "hello" }], stream: true });
    } finally {
      await srv.close();
    }
  });

  it("an overloaded stream error is retryable; a refused request is not", async () => {
    const over = await fakeServer(() => ({ events: [sse("error", { type: "error", error: { type: "overloaded_error", message: "busy" } })] }));
    const bad = await fakeServer(() => ({ status: 400, json: { type: "error", error: { type: "invalid_request_error", message: "no" } } }));
    try {
      await expect(collect(new AnthropicProvider("m", "env:FAKE_ANTHROPIC_KEY", over.base).stream(input(), signal()))).rejects.toMatchObject({ code: "upstream_overloaded_error", retryable: true });
      await expect(collect(new AnthropicProvider("m", "env:FAKE_ANTHROPIC_KEY", bad.base).stream(input(), signal()))).rejects.toMatchObject({ retryable: false });
    } finally {
      await over.close();
      await bad.close();
    }
  });

  it("sends tools in Anthropic's format and joins streamed tool input; malformed input is dropped (2.8.1)", async () => {
    const srv = await fakeServer(() => ({
      events: [
        sse("message_start", { type: "message_start", message: { usage: { input_tokens: 40 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Sure." } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "create_ticket", input: {} } }),
        sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"title": "Prin' } }),
        sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'ter jam"}' } }),
        sse("content_block_stop", { type: "content_block_stop", index: 1 }),
        sse("content_block_start", { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_2", name: "create_ticket", input: {} } }),
        sse("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"title": ' } }),
        sse("content_block_stop", { type: "content_block_stop", index: 2 }),
        sse("content_block_start", { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "toolu_3", name: "open_page", input: {} } }),
        sse("content_block_delta", { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '["reports"]' } }),
        sse("content_block_stop", { type: "content_block_stop", index: 3 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } }),
        sse("message_stop", { type: "message_stop" }),
      ],
    }));
    try {
      const out = await collect(new AnthropicProvider("claude-test", "env:FAKE_ANTHROPIC_KEY", srv.base).stream(input({ tools: TICKET_TOOLS }), signal()));
      expect(textOf(out)).toBe("Sure.");
      // one well-formed call; the cut-off JSON and the non-object arguments are dropped
      expect(out.filter((c) => c.type === "tool_call")).toEqual([{ type: "tool_call", name: "create_ticket", arguments: { title: "Printer jam" } }]);
      expect(srv.seen[0].body.tools).toEqual(TICKET_TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })));
    } finally {
      await srv.close();
    }
  });

  it("sends no tools field when the project declares none", async () => {
    const srv = await fakeServer(() => ({ events: [sse("message_stop", { type: "message_stop" })] }));
    try {
      await collect(new AnthropicProvider("m", "env:FAKE_ANTHROPIC_KEY", srv.base).stream(input(), signal()));
      expect(srv.seen[0].body).not.toHaveProperty("tools");
    } finally {
      await srv.close();
    }
  });

  it("refuses to call out without a key", async () => {
    await expect(collect(new AnthropicProvider("m", "env:FAKE_KEY_THAT_IS_NOT_SET", "http://127.0.0.1:9").stream(input(), signal()))).rejects.toMatchObject({ code: "provider_not_configured" });
  });
});

describe("Gemini adapter [fake server]", () => {
  beforeAll(() => {
    process.env.FAKE_GEMINI_KEY = "test-key-gemini";
  });

  it("sends the documented request and reads text, usage and a cut-off answer", async () => {
    const srv = await fakeServer(() => ({
      events: [
        sse(null, { candidates: [{ content: { role: "model", parts: [{ text: "Bon" }] } }] }),
        sse(null, { candidates: [{ content: { role: "model", parts: [{ text: "jour" }] }, finishReason: "MAX_TOKENS" }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2 } }),
      ],
    }));
    try {
      const history = input({
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "again" },
        ],
      });
      const out = await collect(new GeminiProvider("gemini-test", "env:FAKE_GEMINI_KEY", `${srv.base}/v1beta`, 64).stream(history, signal()));
      expect(textOf(out)).toBe("Bonjour");
      expect(out).toContainEqual({ type: "usage", inputTokens: 9, outputTokens: 2 });
      expect(out).toContainEqual({ type: "finish", reason: "length" });
      const s = srv.seen[0];
      expect(s.url).toBe("/v1beta/models/gemini-test:streamGenerateContent?alt=sse");
      expect(s.headers["x-goog-api-key"]).toBe("test-key-gemini");
      expect(s.url).not.toContain("test-key-gemini"); // the key is never put in the URL (logs keep URLs)
      expect(s.body).toEqual({
        system_instruction: { parts: [{ text: "Be brief." }] },
        contents: [
          { role: "user", parts: [{ text: "hi" }] },
          { role: "model", parts: [{ text: "hello" }] },
          { role: "user", parts: [{ text: "again" }] },
        ],
        generationConfig: { maxOutputTokens: 64 },
      });
    } finally {
      await srv.close();
    }
  });

  it("sends tools as function declarations with JSON Schema and reads functionCall parts (2.8.1)", async () => {
    const srv = await fakeServer(() => ({
      events: [
        sse(null, { candidates: [{ content: { role: "model", parts: [{ text: "Opening it." }, { functionCall: { name: "open_page", args: { page: "reports" } } }] } }] }),
        sse(null, { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "create_ticket", args: "not an object" } }] }, finishReason: "STOP" }] }),
      ],
    }));
    try {
      const out = await collect(new GeminiProvider("gemini-test", "env:FAKE_GEMINI_KEY", srv.base).stream(input({ tools: TICKET_TOOLS }), signal()));
      expect(textOf(out)).toBe("Opening it.");
      expect(out.filter((c) => c.type === "tool_call")).toEqual([{ type: "tool_call", name: "open_page", arguments: { page: "reports" } }]);
      expect(srv.seen[0].body.tools).toEqual([{ functionDeclarations: TICKET_TOOLS.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }]);
    } finally {
      await srv.close();
    }
  });

  it("an error object in the stream fails the call (server errors are retryable)", async () => {
    const srv = await fakeServer(() => ({ events: [sse(null, { error: { code: 503, status: "UNAVAILABLE", message: "busy" } })] }));
    try {
      await expect(collect(new GeminiProvider("g", "env:FAKE_GEMINI_KEY", srv.base).stream(input(), signal()))).rejects.toMatchObject({ code: "upstream_unavailable", retryable: true });
    } finally {
      await srv.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ through the app
const URL_PG = process.env.TEST_DATABASE_URL;
const STORES: [string, () => Storage][] = [["memory", () => createMemoryStorage()]];
const pools: { end(): Promise<void> }[] = [];
if (URL_PG) {
  STORES.push([
    "postgres",
    () => {
      const { storage, pool } = createPostgresStorage(URL_PG);
      pools.push(pool);
      return storage;
    },
  ]);
}
beforeAll(async () => {
  if (URL_PG) await migrate(URL_PG, () => {});
}, 60_000);
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

/** Builds providers per config: a mock whose model is "down" always fails before answering. */
function buildFake(c: ProviderConfig): ChatProvider {
  if (c.kind === "mock" && (c as { model?: string }).model === "down") {
    return { kind: "mock", model: "down", stream: async function* () { throw new ProviderError("down", "upstream_unavailable", true); } };
  }
  return {
    kind: c.kind,
    model: (c as { model?: string }).model,
    async *stream() {
      yield { type: "text", delta: `answer from ${c.kind}` };
      yield { type: "usage", inputTokens: 40, outputTokens: 10 };
    },
  };
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() - t0 > ms) return v;
    await sleep(20);
  }
}

describe.each(STORES)("providers through the API (%s store)", (_kind, makeStorage) => {
  const H = (user: string) => ({ "x-chatbot-user": user });

  it("a fallback answers when the main model is down, and the message records who answered", async () => {
    const pid = `pv-${randomUUID().slice(0, 8)}`;
    const { app } = await testApp({
      storage: makeStorage(),
      projects: [project({ id: pid, provider: { kind: "mock", model: "down" } as ProviderConfig, fallbacks: [{ kind: "ollama", model: "backup" }] })],
      providerForConfig: buildFake,
    });
    try {
      const r = await streamChat(app, pid, { message: "hello" }, H("alice"));
      expect(r.text).toBe("answer from ollama");
      const conversationId = (r.events.find((e) => e.event === "start")!.data as { conversationId: string }).conversationId;
      const messages = (await app.inject({ url: `/v1/projects/${pid}/conversations/${conversationId}/messages`, headers: H("alice") })).json().messages;
      const answer = messages.find((m: { role: string }) => m.role === "assistant");
      expect(answer.answeredBy).toEqual({ provider: "ollama", model: "backup", fallback: true });
      // the non-streaming route returns it too (ChatClient.send)
      const direct = await app.inject({ method: "POST", url: `/v1/projects/${pid}/chat`, payload: { message: "again" }, headers: H("alice") });
      expect(direct.statusCode).toBe(200);
      expect(direct.json().message.answeredBy).toEqual({ provider: "ollama", model: "backup", fallback: true });
    } finally {
      await app.close();
    }
  });

  it("counts each user's tokens per day, reports only the caller's own, and refuses past the daily budget", async () => {
    const pid = `pv-${randomUUID().slice(0, 8)}`;
    const storage = makeStorage();
    const { app } = await testApp({
      storage,
      projects: [project({ id: pid, provider: { kind: "ollama", model: "main" }, budget: { dailyTokensPerUser: 1_000 } })],
      providerForConfig: buildFake,
    });
    try {
      expect((await streamChat(app, pid, { message: "first" }, H("alice"))).text).toBe("answer from ollama");
      const usage = await until(
        async () => (await app.inject({ url: `/v1/projects/${pid}/me/usage`, headers: H("alice") })).json(),
        (u) => u.user.requests === 1,
      );
      expect(usage).toEqual({ day: utcDay(), user: { requests: 1, inputTokens: 40, outputTokens: 10, audioSeconds: 0 }, budget: { dailyTokensPerUser: 1_000, remainingForUser: 950 } });
      expect((await app.inject({ url: `/v1/projects/${pid}/me/usage`, headers: H("bob") })).json().user).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0, audioSeconds: 0 });

      // alice reaches the budget (recorded directly, as if earlier calls had used it)
      await storage.usage.add({ tenantId: "demo", projectId: pid, subject: "demo:alice", day: utcDay(), provider: "ollama", model: "main", inputTokens: 900, outputTokens: 100, estimated: false });
      const refused = await streamChat(app, pid, { message: "second" }, H("alice"));
      expect(refused.text).toBe("");
      const err = refused.events.find((e) => e.event === "error");
      if (err) expect(err.data).toMatchObject({ code: "budget_exceeded", retryable: false });
      else expect(refused.res.statusCode).toBe(429), expect(refused.res.json()).toMatchObject({ error: { code: "budget_exceeded" } });
      expect((await app.inject({ url: `/v1/projects/${pid}/me/usage`, headers: H("alice") })).json().budget.remainingForUser).toBe(0);

      // bob is not affected by alice's use
      expect((await streamChat(app, pid, { message: "hi" }, H("bob"))).text).toBe("answer from ollama");
    } finally {
      await app.close();
    }
  });

  it("estimates tokens when the provider reports none, and marks them as estimated", async () => {
    const pid = `pv-${randomUUID().slice(0, 8)}`;
    const storage = makeStorage();
    // record what is written (the totals do not show the estimated flag)
    const written: UsageEntry[] = [];
    const add = storage.usage.add.bind(storage.usage);
    storage.usage.add = async (e) => (written.push(e), add(e));
    const ANSWER = "twelve chars"; // a provider that reports NO usage (the built-in mock does report word counts)
    const silent: ChatProvider = { kind: "ollama", model: "silent", stream: async function* () { yield { type: "text", delta: ANSWER }; } };
    const { app } = await testApp({ storage, projects: [project({ id: pid, provider: { kind: "ollama", model: "silent" } })], providerForConfig: () => silent });
    try {
      await streamChat(app, pid, { message: "When is the beta launch?" }, H("carol"));
      const t = await until(() => storage.usage.totals({ tenantId: "demo", projectId: pid, day: utcDay(), subject: "demo:carol" }), (v) => v.requests === 1);
      expect(t.requests).toBe(1);
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({ estimated: true, provider: "ollama", model: "silent", outputTokens: estimateTokens(ANSWER) });
      expect(written[0].inputTokens).toBeGreaterThan(estimateTokens("When is the beta launch?")); // the whole prompt, system text included
      expect(t).toEqual({ requests: 1, inputTokens: written[0].inputTokens, outputTokens: estimateTokens(ANSWER), audioMs: 0 });
    } finally {
      await app.close();
    }
  });

  it("usage totals add up per user and per project, and stay inside their tenant and project", async () => {
    const storage = makeStorage();
    const pid = `pv-${randomUUID().slice(0, 8)}`;
    const day = utcDay();
    const base = { tenantId: "t1", projectId: pid, day, provider: "ollama", model: "m", estimated: false };
    await storage.usage.add({ ...base, subject: "u1", inputTokens: 10, outputTokens: 5 });
    await storage.usage.add({ ...base, subject: "u1", inputTokens: 1, outputTokens: 1, estimated: true });
    await storage.usage.add({ ...base, subject: "u2", inputTokens: 100, outputTokens: 0, provider: "gemini" });
    await storage.usage.add({ ...base, tenantId: "t2", subject: "u1", inputTokens: 999, outputTokens: 999 });
    await storage.usage.add({ ...base, day: "2000-01-01", subject: "u1", inputTokens: 999, outputTokens: 999 });
    expect(await storage.usage.totals({ tenantId: "t1", projectId: pid, day, subject: "u1" })).toEqual({ requests: 2, inputTokens: 11, outputTokens: 6, audioMs: 0 });
    expect(await storage.usage.totals({ tenantId: "t1", projectId: pid, day })).toEqual({ requests: 3, inputTokens: 111, outputTokens: 6, audioMs: 0 });
    expect(await storage.usage.totals({ tenantId: "t1", projectId: `${pid}-other`, day })).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0, audioMs: 0 });
  });
});
