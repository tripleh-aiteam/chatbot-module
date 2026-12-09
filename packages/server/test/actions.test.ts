/**
 * Stage E (2.8): application awareness and actions.
 *
 * Fictional application "Brightleaf Desk": pages reports (everyone) and admin (role admin); tools create_ticket (server,
 * confirmed), open_settings (page) and purge_cache (page, admin only, confirmed). The tool server is a local fake that
 * VERIFIES the signed assertion like a real project endpoint must. The model is the deterministic mock (tool calls by
 * phrase) or a recording provider; the OpenAI-compatible and Ollama tool-calling paths run against fake servers.
 *
 * API scenarios run against the memory store and, when TEST_DATABASE_URL is set, PostgreSQL.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportPKCS8, generateKeyPair, jwtVerify, type CryptoKey } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeAction, checkParams, toolSpecs, type ToolConfig } from "../src/app-registry.js";
import { migrate } from "../src/db/migrator.js";
import { ProjectRegistry, type ProjectConfig } from "../src/projects.js";
import { OllamaProvider, OpenAICompatibleProvider, type ProviderChunk } from "../src/providers/index.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import type { Storage } from "../src/storage/types.js";
import { USERS, bearer, makeKey, secureProject, signToken, type TestKey } from "./auth-helpers.js";
import { principal, project, recordingProvider, testApp } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------------------------------ fake tool server
let assertionPublic: CryptoKey;
let toolServer: Server;
let toolBase = "";
const toolCalls: { sub: string; aud: unknown; purpose: unknown; key: string | undefined; body: any }[] = [];
let jwtKey: TestKey;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  assertionPublic = publicKey;
  process.env.TEST_ACT_ASSERT_KEY = await exportPKCS8(privateKey);
  jwtKey = await makeKey("act-1"); // signs the fictional users' sign-in tokens
  toolServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      try {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        if (!token) return send(401, { error: { message: "no assertion" } });
        const { payload } = await jwtVerify(token, assertionPublic, { issuer: "triple-h-chatbot", audience: "project-tools" });
        const body = JSON.parse(raw);
        toolCalls.push({ sub: payload.sub!, aud: payload.aud, purpose: payload.purpose, key: req.headers["idempotency-key"] as string | undefined, body });
        const title = body.params?.title;
        if (title === "fail") return send(500, { error: { message: "Fictional failure" } });
        if (title === "slow") {
          await sleep(1_500);
          return send(200, { message: "too late" });
        }
        return send(200, { message: `Ticket T-${toolCalls.length} created: ${title}` });
      } catch (e) {
        send(401, { error: { message: (e as Error).message } });
      }
    });
  });
  await new Promise<void>((r) => toolServer.listen(0, "127.0.0.1", r));
  toolBase = `http://127.0.0.1:${(toolServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => toolServer.close(r));
});

const TOOLS = (): ToolConfig[] => [
  {
    name: "create_ticket",
    label: { en: "Create a ticket", ko: "티켓 만들기" },
    description: "Create a support ticket in Brightleaf Desk (fictional).",
    run: "server",
    params: { title: { type: "string", required: true, maxLength: 80 }, priority: { type: "string", enum: ["low", "high"] } },
    server: { url: `${toolBase}/tool`, identity: { mode: "signed-assertion", audience: "project-tools", alg: "ES256", signingKey: "env:TEST_ACT_ASSERT_KEY" }, timeoutMs: 500 },
  },
  { name: "open_settings", label: "Open settings", description: "Open the settings panel of this page.", run: "client" },
  { name: "purge_cache", label: "Purge cache", description: "Clear the fictional cache.", run: "client", roles: ["admin"], confirm: true },
];
const MENU = [
  { id: "reports", label: { en: "Reports", ko: "보고서" }, path: "/reports" },
  { id: "admin", label: "Admin", path: "/admin", roles: ["admin"] },
];
const appProject = (over: Partial<ProjectConfig> = {}): ProjectConfig => project({ id: "desk", name: "Brightleaf Desk", app: { menu: MENU, tools: TOOLS() }, ...over });

// ------------------------------------------------------------------------------------------------ rules
describe("application registry rules", () => {
  it("refuses unsafe or ambiguous declarations at load", () => {
    const reg = (app: unknown) => new ProjectRegistry([project({ app: app as never })]);
    expect(() => reg({ menu: [{ id: "x", label: "X", path: "https://evil.example/x" }] })).toThrow(/internal path/);
    expect(() => reg({ menu: [{ id: "x", label: "X", path: "//evil.example" }] })).toThrow(/internal path/);
    expect(() => reg({ menu: [{ id: "x", label: "X", path: "/a" }, { id: "x", label: "Y", path: "/b" }] })).toThrow(/duplicate/);
    expect(() => reg({ tools: [{ name: "open_page", label: "P", description: "d", run: "client" }] })).toThrow(/reserved/);
    expect(() => reg({ tools: [{ name: "Bad-Name", label: "P", description: "d", run: "client" }] })).toThrow(/name/);
    expect(() => reg({ tools: [{ name: "t", label: "P", description: "d", run: "client", params: { x: { type: "object" } } }] })).toThrow(/type/);
    expect(() => reg({ tools: [{ name: "t", label: "P", description: "d", run: "server", server: { url: "http://127.0.0.1:9/t", identity: { mode: "none" } } }] })).toThrow(/signed-assertion/);
    expect(() => reg({ tools: [{ name: "t", label: "P", description: "d", run: "client", server: { url: "http://x" } }] })).toThrow(/only for run "server"/);
    expect(() => reg({ menu: MENU, tools: TOOLS() })).not.toThrow();
  });

  it("checks parameters exactly: unknown ones are refused, not dropped", () => {
    const t = TOOLS()[0];
    expect(checkParams(t, { title: "Printer jam", priority: "high" })).toEqual({ ok: true, params: { title: "Printer jam", priority: "high" } });
    expect(checkParams(t, { title: "x", owner: "eve" })).toMatchObject({ ok: false, reason: expect.stringMatching(/unknown parameter "owner"/) });
    expect(checkParams(t, { priority: "low" })).toMatchObject({ ok: false, reason: expect.stringMatching(/required/) });
    expect(checkParams(t, { title: "x".repeat(81) })).toMatchObject({ ok: false });
    expect(checkParams(t, { title: "x", priority: "urgent" })).toMatchObject({ ok: false, reason: expect.stringMatching(/allowed values/) });
    expect(checkParams(t, { title: "a\u0007b" })).toMatchObject({ ok: false, reason: expect.stringMatching(/control/) });
    expect(checkParams(t, ["title"])).toMatchObject({ ok: false });
    const n: ToolConfig = { name: "n", label: "N", description: "d", run: "client", params: { count: { type: "integer", minimum: 1, maximum: 5 } } };
    expect(checkParams(n, { count: 2.5 })).toMatchObject({ ok: false });
    expect(checkParams(n, { count: 9 })).toMatchObject({ ok: false });
    expect(checkParams(n, { count: "3" })).toMatchObject({ ok: false });
    expect(checkParams(n, { count: 3 })).toEqual({ ok: true, params: { count: 3 } });
  });

  it("offers only what this user may use; a project without `app` behaves as before", () => {
    const p = appProject();
    const alice = principal({ projectId: "desk", roles: ["contributor"] });
    const carol = principal({ subject: "carol", projectId: "desk", roles: ["contributor", "admin"] });
    expect(authorizeAction(p, alice, { type: "navigate", to: "/reports?q=1" })).toMatchObject({ ok: true, action: { label: "Reports" } });
    expect(authorizeAction(p, alice, { type: "navigate", to: "/admin" })).toMatchObject({ ok: false });
    expect(authorizeAction(p, carol, { type: "navigate", to: "/admin" })).toMatchObject({ ok: true });
    expect(authorizeAction(p, alice, { type: "navigate", to: "/secret" })).toMatchObject({ ok: false });
    expect(authorizeAction(p, alice, { type: "navigate", to: "https://example.com", external: true })).toMatchObject({ ok: false });
    expect(authorizeAction(p, alice, { type: "ui_command", command: "purge_cache" })).toMatchObject({ ok: false });
    expect(authorizeAction(p, carol, { type: "ui_command", command: "purge_cache" }, "ko")).toEqual({ ok: true, action: { type: "ui_command", command: "purge_cache", params: {}, label: "Purge cache", run: "client", confirm: true } });
    expect(authorizeAction(p, alice, { type: "ui_command", command: "create_ticket", params: { title: "x" } }, "ko")).toMatchObject({ ok: true, action: { label: "티켓 만들기", run: "server", confirm: true } });
    expect(authorizeAction(p, alice, { type: "ui_command", command: "delete_everything" })).toMatchObject({ ok: false });
    const plain = project();
    expect(authorizeAction(plain, alice, { type: "ui_command", command: "anything" })).toEqual({ ok: true, action: { type: "ui_command", command: "anything" } });
    expect(authorizeAction(plain, alice, { type: "navigate", to: "https://example.com", external: true })).toMatchObject({ ok: true });
  });

  it("tells the model only this user's pages and tools", () => {
    const p = appProject();
    const names = (roles: string[]) => toolSpecs(p, principal({ projectId: "desk", roles })).map((t) => t.name);
    expect(names(["contributor"])).toEqual(["open_page", "create_ticket", "open_settings"]);
    expect(names(["admin"])).toEqual(["open_page", "create_ticket", "open_settings", "purge_cache"]);
    const open = toolSpecs(p, principal({ projectId: "desk", roles: [] }))[0];
    expect(open.parameters.properties.page).toMatchObject({ enum: ["reports"] });
    expect(toolSpecs(p, principal({ projectId: "desk" }))[1].parameters).toMatchObject({ required: ["title"], additionalProperties: false });
  });
});

// ------------------------------------------------------------------------------------------------ adapters (fake servers)
async function fake(reply: (body: any) => string) {
  const seen: any[] = [];
  const s = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push(body);
      res.writeHead(200, { "content-type": body.stream && req.url?.includes("chat/completions") ? "text/event-stream" : "application/x-ndjson" });
      res.end(reply(body));
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen, close: () => new Promise((r) => s.close(r)) };
}
async function collect(it: AsyncIterable<ProviderChunk>) {
  const out: ProviderChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}
const baseInput = () => ({
  project: appProject(),
  conversationId: "c",
  userId: "alice",
  principal: principal({ projectId: "desk" }),
  query: "make a ticket",
  language: "en" as const,
  messages: [{ role: "user" as const, content: "make a ticket" }],
  history: [],
  citations: [],
  tools: toolSpecs(appProject(), principal({ projectId: "desk" })),
});

describe("tool calling in the adapters [fake servers]", () => {
  it("OpenAI-compatible: sends the tools, joins streamed argument pieces, drops malformed calls", async () => {
    const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const srv = await fake(() =>
      [
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "create_ticket", arguments: '{"title":"Prin' } }] } }] }),
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ter jam"}' } }, { index: 1, function: { name: "open_page", arguments: "{bad json" } }] } }] }),
        sse({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        "data: [DONE]\n\n",
      ].join(""),
    );
    try {
      const out = await collect(new OpenAICompatibleProvider(`${srv.base}/v1`, "m").stream(baseInput(), new AbortController().signal));
      expect(out.filter((c) => c.type === "tool_call")).toEqual([{ type: "tool_call", name: "create_ticket", arguments: { title: "Printer jam" } }]);
      expect(srv.seen[0].tools.map((t: any) => t.function.name)).toEqual(["open_page", "create_ticket", "open_settings"]);
      expect(srv.seen[0].tools[0]).toMatchObject({ type: "function", function: { parameters: { type: "object" } } });
    } finally {
      await srv.close();
    }
  });

  it("OpenAI-compatible: no tools are sent when the project declares none", async () => {
    const srv = await fake(() => `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\ndata: [DONE]\n\n`);
    try {
      await collect(new OpenAICompatibleProvider(`${srv.base}/v1`, "m").stream({ ...baseInput(), tools: undefined }, new AbortController().signal));
      expect(srv.seen[0].tools).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it("Ollama: sends the tools and reads message.tool_calls", async () => {
    const srv = await fake(() =>
      [
        JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "open_page", arguments: { page: "reports" } } }] }, done: false }),
        JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 3 }),
      ].join("\n") + "\n",
    );
    try {
      const out = await collect(new OllamaProvider(srv.base, "m").stream(baseInput(), new AbortController().signal));
      expect(out.filter((c) => c.type === "tool_call")).toEqual([{ type: "tool_call", name: "open_page", arguments: { page: "reports" } }]);
      expect(srv.seen[0].tools).toHaveLength(3);
    } finally {
      await srv.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ through the API
const URL_PG = process.env.TEST_DATABASE_URL;
const pools: { end(): Promise<void> }[] = [];
const STORES: [string, () => Storage][] = [["memory", () => createMemoryStorage()]];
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

describe.each(STORES)("actions through the API (%s store)", (_kind, makeStorage) => {
  async function setup(opts: { recording?: ReturnType<typeof recordingProvider>; over?: Partial<ProjectConfig> } = {}) {
    const pid = `desk-${randomUUID().slice(0, 8)}`;
    process.env.TEST_ACT_JWT_PUB = jwtKey.spki;
    const p = secureProject("TEST_ACT_JWT_PUB", { id: pid, name: "Brightleaf Desk", app: { menu: MENU, tools: TOOLS() }, ...opts.over });
    const storage = makeStorage();
    const { app } = await testApp({ projects: [p], storage, providerFor: opts.recording ? () => opts.recording!.provider : undefined });
    const tok = (user: keyof typeof USERS, over: { roles?: string[] } = {}) => signToken({ key: jwtKey, ...USERS[user], ...over, projects: [pid] });
    const ask = async (user: keyof typeof USERS, message: string, extra: object = {}, over: { roles?: string[] } = {}) => {
      const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/chat`, payload: { message, useKnowledge: false, ...extra }, headers: bearer(await tok(user, over)) });
      expect(r.statusCode, r.body).toBe(200);
      return r.json() as { conversationId: string; message: { id: string }; actions?: any[] };
    };
    const action = async (user: keyof typeof USERS, r: { conversationId: string; message: { id: string } }, op: "check" | "run", body: object = {}, over: { roles?: string[] } = {}, index = 0) =>
      app.inject({ method: "POST", url: `/v1/projects/${pid}/conversations/${r.conversationId}/messages/${r.message.id}/actions/${index}/${op}`, payload: body, headers: bearer(await tok(user, over)) });
    return { app, pid, storage, tok, ask, action };
  }

  it("offers proposals only when they match this user's pages and tools, with validated parameters", async () => {
    const { app, ask } = await setup();
    try {
      const t = await ask("alice", 'use tool create_ticket {"title":"Printer jam","priority":"high"}');
      expect(t.actions).toEqual([{ type: "ui_command", command: "create_ticket", params: { title: "Printer jam", priority: "high" }, label: "Create a ticket", run: "server", confirm: true }]);
      expect((await ask("alice", 'use tool create_ticket {"title":"x","owner":"eve"}')).actions ?? []).toEqual([]);
      expect((await ask("alice", "use tool purge_cache")).actions ?? []).toEqual([]);
      expect((await ask("carol", "use tool purge_cache")).actions).toEqual([{ type: "ui_command", command: "purge_cache", params: {}, label: "Purge cache", run: "client", confirm: true }]);
      expect((await ask("alice", "go to page admin")).actions ?? []).toEqual([]);
      expect((await ask("alice", "go to page reports")).actions).toEqual([{ type: "navigate", to: "/reports", label: "Reports" }]);
      expect((await ask("alice", "open /admin")).actions ?? []).toEqual([]); // a plain action is checked the same way
      expect((await ask("alice", "use tool delete_everything")).actions ?? []).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("the model is told only this user's pages and tools, and the page they are on", async () => {
    const rec = recordingProvider([{ type: "text", delta: "ok" }]);
    const { app, ask } = await setup({ recording: rec });
    try {
      await ask("alice", "where am I?", { context: { path: "/reports", title: "Q3 numbers" } });
      await ask("carol", "and me?");
      const [a, c] = rec.seen as any[];
      expect(a.tools.map((t: any) => t.name)).toEqual(["open_page", "create_ticket", "open_settings"]);
      expect(c.tools.map((t: any) => t.name)).toContain("purge_cache");
      const system = a.messages[0].content as string;
      expect(system).toContain("APPLICATION");
      expect(system).toContain("The user is on: reports (Reports) at /reports");
      expect(system).not.toContain("/admin");
      expect(system).not.toContain("purge_cache");
      expect(c.messages[0].content).toContain("/admin");
    } finally {
      await app.close();
    }
  });

  it("a model that cannot call tools gets none, is told so, and the app info says so (2.8.1)", async () => {
    const rec = recordingProvider([{ type: "text", delta: "Use the Reports page." }]);
    const { app, ask, pid, tok } = await setup({ recording: rec, over: { provider: { kind: "mock", tools: false } } });
    try {
      await ask("alice", "open reports");
      const [a] = rec.seen as any[];
      expect(a.tools).toBeUndefined();
      expect(a.messages[0].content).toContain("You cannot open pages or run tools in this chat");
      const info = await app.inject({ url: `/v1/projects/${pid}/app`, headers: bearer(await tok("alice")) });
      expect(info.json().toolCalling).toBe("none");
    } finally {
      await app.close();
    }
  });

  it("a click is re-checked with the user's CURRENT roles, and only by the conversation's owner", async () => {
    const { app, ask, action } = await setup();
    try {
      const r = await ask("carol", "use tool purge_cache");
      const ok = await action("carol", r, "check");
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ allowed: true, action: { type: "ui_command", command: "purge_cache", params: {}, label: "Purge cache", run: "client", confirm: true } });
      const lost = await action("carol", r, "check", {}, { roles: ["contributor"] }); // carol lost the admin role since
      expect(lost.statusCode).toBe(403);
      expect(lost.json()).toMatchObject({ error: { code: "action_not_allowed" } });
      expect((await action("bob", r, "check")).statusCode).toBe(404); // not bob's conversation
      expect((await action("carol", r, "check", {}, {}, 3)).statusCode).toBe(404); // no such action
      expect((await action("carol", r, "run", { confirmed: true })).json()).toMatchObject({ error: { code: "not_a_server_tool" } });
    } finally {
      await app.close();
    }
  });

  it("a server tool runs only after confirmation, exactly once, as the clicking user", async () => {
    const { app, ask, action } = await setup();
    try {
      const r = await ask("alice", 'use tool create_ticket {"title":"Printer jam","priority":"high"}');
      const before = toolCalls.length;
      const unconfirmed = await action("alice", r, "run", {});
      expect(unconfirmed.statusCode).toBe(409);
      expect(unconfirmed.json()).toMatchObject({ error: { code: "confirmation_required" } });
      expect(toolCalls.length).toBe(before);

      // two tabs click at the same moment: one run
      const [x, y] = await Promise.all([action("alice", r, "run", { confirmed: true }), action("alice", r, "run", { confirmed: true })]);
      const results = [x.json(), y.json()];
      expect(toolCalls.length).toBe(before + 1);
      expect(results.filter((o) => !o.alreadyRun)).toHaveLength(1);
      const first = results.find((o) => !o.alreadyRun);
      expect(first).toMatchObject({ status: "done", message: expect.stringMatching(/^Ticket T-\d+ created: Printer jam$/) });
      const call = toolCalls[toolCalls.length - 1];
      expect(call).toMatchObject({ sub: "alice", aud: "project-tools", purpose: "tool", key: `${r.message.id}:0` });
      expect(call.body).toMatchObject({ tool: "create_ticket", params: { title: "Printer jam", priority: "high" }, conversationId: r.conversationId, messageId: r.message.id, actionIndex: 0 });

      // later clicks and re-checks show the earlier outcome; nothing runs again
      expect((await action("alice", r, "run", { confirmed: true })).json()).toMatchObject({ status: "done", alreadyRun: true });
      expect((await action("alice", r, "check")).json()).toMatchObject({ allowed: true, run: { status: "done", alreadyRun: true } });
      expect(toolCalls.length).toBe(before + 1);
    } finally {
      await app.close();
    }
  });

  it("a failed or timed-out tool is reported honestly and never repeated", async () => {
    const { app, ask, action } = await setup();
    try {
      const f = await ask("alice", 'use tool create_ticket {"title":"fail"}');
      expect((await action("alice", f, "run", { confirmed: true })).json()).toEqual({ status: "failed", error: { code: "tool_failed_500", message: "Fictional failure" } });
      const s = await ask("alice", 'use tool create_ticket {"title":"slow"}');
      const slow = (await action("alice", s, "run", { confirmed: true })).json();
      expect(slow).toMatchObject({ status: "failed", error: { code: "tool_outcome_unknown" } });
      const n = toolCalls.length;
      expect((await action("alice", s, "run", { confirmed: true })).json()).toMatchObject({ alreadyRun: true, error: { code: "tool_outcome_unknown" } });
      expect(toolCalls.length).toBe(n);
    } finally {
      await app.close();
    }
  });

  it("an export records each tool's outcome as inert history: done, failed, unknown, or not run (2.8.1)", async () => {
    const { app, ask, action, storage, tok, pid } = await setup();
    try {
      // one conversation: a done run, a failed run, an unrecorded end (claimed only), and a proposal never run
      const done = await ask("alice", 'use tool create_ticket {"title":"Export me"}');
      const cid = done.conversationId;
      const more = async (m: string) => {
        const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/chat`, payload: { message: m, conversationId: cid, useKnowledge: false }, headers: bearer(await tok("alice")) });
        expect(r.statusCode, r.body).toBe(200);
        return r.json() as { conversationId: string; message: { id: string } };
      };
      const failed = await more('use tool create_ticket {"title":"fail"}');
      const lost = await more('use tool create_ticket {"title":"Lost"}');
      const never = await more('use tool create_ticket {"title":"Never"}');
      await action("alice", done, "run", { confirmed: true });
      await action("alice", failed, "run", { confirmed: true });
      await storage.conversations.claimActionRun(lost.message.id, 0, "alice"); // as if the server stopped mid-run
      const res = await app.inject({ url: `/v1/projects/${pid}/conversations/${cid}/export?format=json`, headers: bearer(await tok("alice")) });
      expect(res.statusCode, res.body).toBe(200);
      const x = res.json();
      const rec = (id: string) => x.messages.find((m: any) => m.id === id).recordedActions[0];
      expect(rec(done.message.id)).toMatchObject({ inert: true, action: { command: "create_ticket" }, outcome: { status: "done", message: expect.stringMatching(/Export me/) } });
      expect(rec(failed.message.id).outcome).toMatchObject({ status: "failed", error: { code: "tool_failed_500" } });
      expect(rec(lost.message.id).outcome).toMatchObject({ status: "unknown" });
      expect(rec(never.message.id)).not.toHaveProperty("outcome");
      expect(JSON.stringify(x)).not.toContain("ranBy"); // who ran it is not exported (only the owner can)
      const md = await app.inject({ url: `/v1/projects/${pid}/conversations/${cid}/export?format=markdown`, headers: bearer(await tok("alice")) });
      expect(md.body).toMatch(/→ done .*Export me/);
      expect(md.body).toContain("outcome unknown (it may or may not have happened)");
    } finally {
      await app.close();
    }
  });

  it("deleting the conversation deletes its tool runs", async () => {
    const { app, ask, action, storage, tok, pid } = await setup();
    try {
      const r = await ask("alice", 'use tool create_ticket {"title":"Desk lamp"}');
      await action("alice", r, "run", { confirmed: true });
      expect(await storage.conversations.getActionRun(r.message.id, 0)).toMatchObject({ status: "done" });
      const del = await app.inject({ method: "DELETE", url: `/v1/projects/${pid}/conversations/${r.conversationId}`, headers: bearer(await tok("alice")) });
      expect(del.statusCode, del.body).toBeLessThan(300);
      expect(await storage.conversations.getActionRun(r.message.id, 0)).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("GET /app lists only this user's pages and tools, in their language", async () => {
    const { app, pid, tok } = await setup();
    try {
      const a = (await app.inject({ url: `/v1/projects/${pid}/app?lang=ko`, headers: bearer(await tok("alice")) })).json();
      expect(a.menu).toEqual([{ id: "reports", label: "보고서", path: "/reports" }]);
      expect(a.tools.map((t: any) => [t.name, t.label, t.run, t.confirm])).toEqual([
        ["create_ticket", "티켓 만들기", "server", true],
        ["open_settings", "Open settings", "client", false],
      ]);
      expect(a.tools[0].params.title).toEqual({ type: "string", required: true });
      const c = (await app.inject({ url: `/v1/projects/${pid}/app`, headers: bearer(await tok("carol")) })).json();
      expect(c.menu.map((m: any) => m.id)).toEqual(["reports", "admin"]);
    } finally {
      await app.close();
    }
  });
});

describe("projects without `app` keep the 2.7 behaviour", () => {
  it("any well-formed action is offered and passes the click check", async () => {
    const { app } = await testApp();
    try {
      const r = await app.inject({ method: "POST", url: "/v1/projects/demo/chat", payload: { message: "run command anything_goes" }, headers: { "x-chatbot-user": "alice" } });
      const body = r.json();
      expect(body.actions).toEqual([{ type: "ui_command", command: "anything_goes", label: "Run anything_goes" }]);
      const check = await app.inject({ method: "POST", url: `/v1/projects/demo/conversations/${body.conversationId}/messages/${body.message.id}/actions/0/check`, payload: {}, headers: { "x-chatbot-user": "alice" } });
      expect(check.json()).toEqual({ allowed: true, action: { type: "ui_command", command: "anything_goes", label: "Run anything_goes" } });
      expect((await app.inject({ url: "/v1/projects/demo/app", headers: { "x-chatbot-user": "alice" } })).json()).toEqual({ menu: [], tools: [], toolCalling: "all" });
    } finally {
      await app.close();
    }
  });
});
