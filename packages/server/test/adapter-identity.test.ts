/**
 * Identity propagation to EXISTING project services.
 *
 * FAKE UPSTREAM: everything here runs against a local Fastify server that imitates a project's search service and
 * backend. It verifies the chatbot's assertion with real cryptography and applies its own per-user permissions, but it
 * is NOT a real Digital Twin / Law Agent integration (that needs each project's real search and identity contract;
 * see docs/SECURITY.md "Information still required for real integrations").
 */
import Fastify, { type FastifyInstance } from "fastify";
import { exportPKCS8, exportSPKI, generateKeyPair, importSPKI, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectConfig } from "../src/projects.js";
import { USERS, bearer, makeKey, secureProject, signToken } from "./auth-helpers.js";
import { recordingProvider, streamChat, testApp } from "./helpers.js";

let upstream: FastifyInstance;
let base = "";
let assertionPublic = "";
const calls: { path: string; headers: Record<string, unknown>; body: unknown; claims?: Record<string, unknown> }[] = [];
const tokens: Record<string, Record<string, string>> = {};
let browserTokenAlice = "";

/** The fake upstream's own document ACL (fictional). */
const UPSTREAM_DOCS = [
  { id: "u-shared", title: "Upstream shared note", body: "Everyone in acme may read this.", tenant: "acme", readers: "*" },
  { id: "u-alice", title: "Upstream note for Alice", body: "UPSTREAM-ALICE-ONLY-9090", tenant: "acme", readers: "alice" },
];

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  process.env.TEST_ASSERTION_KEY = await exportPKCS8(privateKey);
  assertionPublic = await exportSPKI(publicKey);
  const key = await makeKey("adp-1");
  process.env.TEST_ADP_PUBKEY = key.spki;
  for (const [name, u] of Object.entries(USERS)) tokens[name] = bearer(await signToken({ key, ...u }));
  browserTokenAlice = tokens.alice.authorization.slice(7);

  const verifyKey = await importSPKI(assertionPublic, "ES256");
  upstream = Fastify();
  const verify = async (req: { headers: Record<string, unknown> }, audience: string) => {
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ")) return null;
    try {
      return (await jwtVerify(auth.slice(7), verifyKey, { issuer: "triple-h-chatbot", audience, algorithms: ["ES256"] })).payload as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const visible = (claims: Record<string, unknown>) => UPSTREAM_DOCS.filter((d) => d.tenant === claims.tenant && (d.readers === "*" || d.readers === claims.sub));
  upstream.post("/search", async (req, reply) => {
    const claims = await verify(req, "project-search");
    calls.push({ path: "/search", headers: req.headers, body: req.body, claims: claims ?? undefined });
    if (!claims) return reply.code(401).send({ detail: "assertion required" });
    return { results: visible(claims).map((d) => ({ id: d.id, title: d.title, snippet: d.body })) };
  });
  upstream.post("/access-check", async (req, reply) => {
    const claims = await verify(req, "project-search");
    calls.push({ path: "/access-check", headers: req.headers, body: req.body, claims: claims ?? undefined });
    if (!claims) return reply.code(401).send({});
    const ids = new Set(visible(claims).map((d) => d.id));
    return { accessible: ((req.body as { source_ids: string[] }).source_ids ?? []).filter((id) => ids.has(id)) };
  });
  upstream.post("/answer", async (req, reply) => {
    const claims = await verify(req, "project-backend");
    calls.push({ path: "/answer", headers: req.headers, body: req.body, claims: claims ?? undefined });
    if (!claims) return reply.code(401).send({});
    return { reply: `Backend answer for ${claims.sub}` };
  });
  upstream.post("/forbidden-search", async (req, reply) => {
    calls.push({ path: "/forbidden-search", headers: req.headers, body: req.body });
    return reply.code(403).send({ detail: "no" });
  });
  upstream.post("/openai/v1/chat/completions", async (req, reply) => {
    calls.push({ path: "/openai", headers: req.headers, body: req.body });
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream" });
    reply.raw.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "gateway" } }] })}\n\ndata: [DONE]\n\n`);
    reply.raw.end();
  });
  base = await upstream.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  await upstream.close();
});

const searchRag = (over: object = {}): ProjectConfig["rag"] => ({
  kind: "http",
  url: `${base}/search`,
  resultsPath: "results",
  identity: { mode: "signed-assertion", audience: "project-search", alg: "ES256", signingKey: "env:TEST_ASSERTION_KEY" },
  ...over,
});

describe("FAKE upstream: signed assertion to a project's search service", () => {
  it("carries the verified user and project, signed for that upstream only; the browser token is never forwarded", async () => {
    const rec = recordingProvider([{ type: "text", delta: "ok" }]);
    const { app } = await testApp({ projects: [secureProject("TEST_ADP_PUBKEY", { rag: searchRag() })], providerFor: () => rec.provider });
    const r = await streamChat(app, "secure", { message: "notes?" }, tokens.alice);
    const call = calls.filter((c) => c.path === "/search").at(-1)!;
    expect(call.claims).toMatchObject({ sub: "alice", tenant: "acme", project: "secure", aud: "project-search", iss: "triple-h-chatbot", groups: ["team-orion"], purpose: "search" });
    expect(Number(call.claims!.exp) - Number(call.claims!.iat)).toBeLessThanOrEqual(60);
    expect(JSON.stringify(call.headers) + JSON.stringify(call.body)).not.toContain(browserTokenAlice);
    expect(rec.payload()).toContain("UPSTREAM-ALICE-ONLY-9090");
    expect(r.events.find((e) => e.event === "citations")).toBeTruthy();
  });

  it("the upstream applies its own permissions: Bob never receives Alice's upstream note, and neither does the model", async () => {
    const rec = recordingProvider([{ type: "text", delta: "ok" }]);
    const { app } = await testApp({ projects: [secureProject("TEST_ADP_PUBKEY", { rag: searchRag() })], providerFor: () => rec.provider });
    await streamChat(app, "secure", { message: "notes?" }, tokens.bob);
    expect(calls.filter((c) => c.path === "/search").at(-1)!.claims!.sub).toBe("bob");
    expect(rec.payload()).not.toContain("UPSTREAM-ALICE-ONLY-9090");
    expect(rec.payload()).toContain("Upstream shared note");
  });

  it("fails closed when the upstream refuses or is unreachable: no answer, no project-wide fallback, no model call", async () => {
    for (const url of [`${base}/forbidden-search`, "http://127.0.0.1:9/unreachable"]) {
      const rec = recordingProvider([{ type: "text", delta: "should not happen" }]);
      const { app } = await testApp({ projects: [secureProject("TEST_ADP_PUBKEY", { rag: searchRag({ url }) })], providerFor: () => rec.provider });
      const r = await streamChat(app, "secure", { message: "notes?" }, tokens.alice);
      expect(r.events.at(-1)).toMatchObject({ event: "error", data: { code: "knowledge_unavailable" } });
      expect(rec.seen).toHaveLength(0);
      const search = await app.inject({ method: "POST", url: "/v1/projects/secure/search", payload: { query: "x" }, headers: tokens.alice });
      expect(search.statusCode).toBe(503);
    }
  });

  it("fails closed when the assertion cannot be signed (missing key)", async () => {
    const rec = recordingProvider([{ type: "text", delta: "x" }]);
    const p = secureProject("TEST_ADP_PUBKEY", { rag: searchRag({ identity: { mode: "signed-assertion", audience: "project-search", alg: "ES256", signingKey: "env:TEST_KEY_THAT_IS_NOT_SET" } }) });
    const { app } = await testApp({ projects: [p], providerFor: () => rec.provider });
    const r = await streamChat(app, "secure", { message: "notes?" }, tokens.alice);
    expect(r.events.at(-1)).toMatchObject({ event: "error", data: { code: "knowledge_unavailable" } });
    expect(rec.seen).toHaveLength(0);
  });

  it("refuses to start a verified project whose upstream identity is not declared", async () => {
    const noIdentity = secureProject("TEST_ADP_PUBKEY", { rag: { kind: "http", url: `${base}/search` } });
    await expect(testApp({ projects: [noIdentity] })).rejects.toThrow(/identity is required/);
    const authHeader = secureProject("TEST_ADP_PUBKEY", { rag: searchRag({ headers: { Authorization: "env:X" } }) });
    await expect(testApp({ projects: [authHeader] })).rejects.toThrow(/must not set authorization/);
  });

  it("re-checks upstream access for history: an earlier answer from a source the user lost is withheld", async () => {
    const rec = recordingProvider([{ type: "text", delta: "UPSTREAM-ALICE-ONLY-9090 quoted" }]);
    const p = secureProject("TEST_ADP_PUBKEY", { rag: searchRag({ accessCheckUrl: `${base}/access-check` }) });
    const { app } = await testApp({ projects: [p], providerFor: () => rec.provider });
    const first = await streamChat(app, "secure", { message: "notes?" }, tokens.alice);
    const cid = (first.events[0].data as { conversationId: string }).conversationId;
    // still accessible: kept
    await streamChat(app, "secure", { message: "again", conversationId: cid, useKnowledge: false }, tokens.alice);
    expect(JSON.stringify(rec.seen.at(-1)!.history)).toContain("UPSTREAM-ALICE-ONLY-9090");
    // the upstream revokes Alice's access to u-alice
    UPSTREAM_DOCS[1].readers = "nobody";
    try {
      await streamChat(app, "secure", { message: "and now?", conversationId: cid, useKnowledge: false }, tokens.alice);
      expect(JSON.stringify(rec.seen.at(-1)!.history)).not.toContain("UPSTREAM-ALICE-ONLY-9090");
    } finally {
      UPSTREAM_DOCS[1].readers = "alice";
    }
  });
});

describe("FAKE upstream: project backend provider and unrelated upstreams", () => {
  it("a backend provider gets its own assertion (its own audience); the search assertion is not valid for it", async () => {
    const p = secureProject("TEST_ADP_PUBKEY", {
      provider: { kind: "http", url: `${base}/answer`, format: "legacy-talk", identity: { mode: "signed-assertion", audience: "project-backend", alg: "ES256", signingKey: "env:TEST_ASSERTION_KEY" } },
      rag: searchRag(),
    });
    const { app } = await testApp({ projects: [p] });
    const r = await streamChat(app, "secure", { message: "hi" }, tokens.carol);
    expect(r.text).toBe("Backend answer for carol");
    const backend = calls.filter((c) => c.path === "/answer").at(-1)!;
    const search = calls.filter((c) => c.path === "/search").at(-1)!;
    expect(backend.claims!.aud).toBe("project-backend");
    expect(search.claims!.aud).toBe("project-search");
    expect(backend.headers.authorization).not.toBe(search.headers.authorization);
  });

  it("an unrelated upstream (model gateway) receives neither the browser token nor an assertion", async () => {
    process.env.TEST_GATEWAY_KEY = "gateway-key-not-a-user-credential";
    const p = secureProject("TEST_ADP_PUBKEY", { provider: { kind: "openai-compatible", baseUrl: `${base}/openai/v1`, model: "m", apiKey: "env:TEST_GATEWAY_KEY" }, rag: searchRag() });
    const { app } = await testApp({ projects: [p] });
    await streamChat(app, "secure", { message: "hi" }, tokens.alice);
    const gw = calls.filter((c) => c.path === "/openai").at(-1)!;
    expect(gw.headers.authorization).toBe("Bearer gateway-key-not-a-user-credential");
    expect(JSON.stringify(gw.headers)).not.toContain(browserTokenAlice);
    const searchAuth = String(calls.filter((c) => c.path === "/search").at(-1)!.headers.authorization);
    expect(JSON.stringify(gw.headers)).not.toContain(searchAuth.slice(7));
  });
});
