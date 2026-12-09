#!/usr/bin/env node
/**
 * FAKE upstream search service (development only) for the adapter review page.
 *
 * It stands in for a project's own knowledge service (an example service, not a real application) and shows the delegation
 * contract the real one must follow:
 *   - every request carries a short-lived assertion signed by the chatbot server (Authorization: Bearer <jwt>);
 *   - the upstream VERIFIES it (issuer, audience = this upstream, algorithm, expiry) with the chatbot's public key;
 *   - the upstream applies ITS OWN document permissions for that user BEFORE ranking, and never trusts the query text;
 *   - no assertion / bad assertion -> 401, and the chatbot then fails closed (no project-wide fallback).
 *
 *   POST /search   { query, top_k }        -> { results: [{ id, title, snippet, score }] }
 *   POST /access   { source_ids: [] }      -> { accessible: [] }
 *   GET  /_review/state                    -> documents + ACLs + the last calls (claims only, never tokens)
 *   POST /_review/revoke { doc, user }     -> remove a user's access (revocation demo)
 *   POST /_review/mode { mode }          -> "ok" | "down" (500) | "deny" (403): shows the chatbot failing closed
 *   POST /_review/reset
 *   POST /cloud/v1/messages                -> FAKE cloud model in the Anthropic Messages stream format (#providers
 *                                             review). It is not Anthropic and calls nothing; it records the prompts
 *                                             it received so the review can show what a cloud fallback was sent.
 *   POST /tools                            -> FAKE application endpoint for server tools (#actions review): verifies
 *                                             the assertion (purpose "tool"), applies ITS OWN role rule, answers each
 *                                             Idempotency-Key once and records the runs (claims and parameters).
 */
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importSPKI, jwtVerify } from "jose";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pubFile = path.join(root, ".data", "dev-auth", "assertion.public.pem");
if ((process.env.CHATBOT_ENV ?? "").trim() === "production") {
  console.error("fake-upstream refuses to run with CHATBOT_ENV=production.");
  process.exit(1);
}
if (!existsSync(pubFile)) {
  console.error("No development keys. Run: npm run auth:dev-setup");
  process.exit(1);
}
const publicKey = await importSPKI(readFileSync(pubFile, "utf8"), "ES256");
const host = process.env.CHATBOT_HOST || "127.0.0.1";
const port = Number(process.env.CHATBOT_REVIEW_UPSTREAM_PORT || 4312);

// FICTIONAL documents with the upstream's own permissions.
const initial = () => [
  { id: "up-plan", title: "Launch plan (shared with all Acme members)", text: "Fictional launch plan. The launch is planned for the second week of the quarter.", tenant: "acme", users: "*", groups: [] },
  { id: "up-alice", title: "Alice's private launch notes", text: "Fictional private notes. Alice thinks the launch plan needs one more review of the pricing page.", tenant: "acme", users: ["alice"], groups: [] },
  { id: "up-orion", title: "Team Orion launch checklist", text: "Fictional checklist for team Orion. The launch plan depends on the Orion demo build.", tenant: "acme", users: [], groups: ["team-orion"] },
  { id: "up-globex", title: "Globex launch plan", text: "Fictional document of another tenant. The Globex launch plan is confidential.", tenant: "globex", users: "*", groups: [] },
];
let docs = initial();
let mode = "ok";
const calls = [];
const cloudPrompts = [];
const toolRuns = []; // { sub, tool, params, key, status }
const toolAnswers = new Map(); // Idempotency-Key -> the answer already given

const canRead = (d, c) => d.tenant === c.tenant && (d.users === "*" || d.users.includes(c.sub) || d.groups.some((g) => (c.groups ?? []).includes(g)));

async function verify(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
  if (!m) throw new Error("missing assertion");
  const { payload } = await jwtVerify(m[1], publicKey, { issuer: "triple-h-chatbot", audience: "review-upstream", algorithms: ["ES256"], maxTokenAge: "120s", requiredClaims: ["exp", "sub", "jti"] });
  return payload;
}

const loopback = (o) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o ?? "");
function send(res, status, body, origin) {
  const h = { "content-type": "application/json", "cache-control": "no-store" };
  if (loopback(origin)) Object.assign(h, { "access-control-allow-origin": origin, vary: "origin" });
  res.writeHead(status, h).end(JSON.stringify(body));
}
async function body(req) {
  let raw = "";
  for await (const c of req) {
    raw += c;
    if (raw.length > 64_000) throw new Error("too large");
  }
  return raw ? JSON.parse(raw) : {};
}
function record(entry) {
  calls.unshift({ at: new Date().toISOString(), ...entry });
  calls.length = Math.min(calls.length, 40);
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const url = new URL(req.url ?? "/", `http://${host}`);
  try {
    if (req.method === "OPTIONS") {
      if (!loopback(origin)) return res.writeHead(403).end();
      return res.writeHead(204, { "access-control-allow-origin": origin, "access-control-allow-methods": "GET,POST", "access-control-allow-headers": "content-type" }).end();
    }
    if (url.pathname === "/search" || url.pathname === "/access") {
      if (mode !== "ok") {
        record({ path: url.pathname, status: mode === "down" ? 500 : 403, reason: `review mode ${mode}` });
        return send(res, mode === "down" ? 500 : 403, { error: `fake upstream is in "${mode}" mode` });
      }
      let claims;
      try {
        claims = await verify(req);
      } catch (e) {
        record({ path: url.pathname, status: 401, reason: e.code ?? e.message });
        return send(res, 401, { error: "invalid or missing assertion" });
      }
      const who = { sub: claims.sub, tenant: claims.tenant, groups: claims.groups, purpose: claims.purpose, method: claims.method };
      const input = await body(req);
      if (url.pathname === "/access") {
        const ids = Array.isArray(input.source_ids) ? input.source_ids.map(String) : [];
        const accessible = ids.filter((id) => docs.some((d) => d.id === id && canRead(d, claims)));
        record({ path: "/access", status: 200, ...who, asked: ids, accessible });
        return send(res, 200, { accessible });
      }
      // permissions FIRST, then rank, then top-k
      const words = String(input.query ?? "").toLowerCase().split(/\W+/).filter((w) => w.length > 2);
      const readable = docs.filter((d) => canRead(d, claims));
      const results = readable
        .map((d) => ({ d, score: words.filter((w) => (d.title + " " + d.text).toLowerCase().includes(w)).length }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(1, Math.min(Number(input.top_k) || 4, 10)))
        .map(({ d, score }) => ({ id: d.id, title: d.title, snippet: d.text, score }));
      record({ path: "/search", status: 200, ...who, returned: results.map((r) => r.id) });
      return send(res, 200, { results });
    }
    if (url.pathname === "/_review/state") {
      return send(res, 200, { kind: "FAKE upstream (development only)", mode, documents: docs.map(({ text: _t, ...d }) => d), calls, cloudPrompts, toolRuns }, origin);
    }
    if (url.pathname === "/_review/revoke" && req.method === "POST") {
      const { doc, user } = await body(req);
      const d = docs.find((x) => x.id === doc);
      if (!d) return send(res, 404, { error: "no such document" }, origin);
      if (d.users === "*") d.users = [];
      else d.users = d.users.filter((u) => u !== user);
      d.groups = [];
      return send(res, 200, { revoked: doc, user }, origin);
    }
    if (url.pathname === "/_review/mode" && req.method === "POST") {
      const next = (await body(req)).mode;
      if (!["ok", "down", "deny"].includes(next)) return send(res, 400, { error: "mode must be ok, down or deny" }, origin);
      mode = next;
      return send(res, 200, { mode }, origin);
    }
    if (url.pathname === "/_review/reset" && req.method === "POST") {
      docs = initial();
      mode = "ok";
      calls.length = 0;
      cloudPrompts.length = 0;
      toolRuns.length = 0;
      toolAnswers.clear();
      return send(res, 200, { reset: true }, origin);
    }
    if (url.pathname === "/tools" && req.method === "POST") {
      let claims;
      try {
        claims = await verify(req);
        if (claims.purpose !== "tool") throw new Error("not a tool assertion");
      } catch (e) {
        record({ path: "/tools", status: 401, reason: e.code ?? e.message });
        return send(res, 401, { error: { message: "invalid or missing assertion" } });
      }
      const key = String(req.headers["idempotency-key"] ?? "");
      if (key && toolAnswers.has(key)) return send(res, 200, toolAnswers.get(key)); // the same action: the same answer, done once
      const input = await body(req);
      const run = { sub: claims.sub, tool: input.tool, params: input.params, key };
      // the application's OWN rule, whatever the chatbot offered: closing a ticket needs the admin role
      if (input.tool === "close_ticket" && !(claims.roles ?? []).includes("admin")) {
        toolRuns.push({ ...run, status: 403 });
        return send(res, 403, { error: { message: "FAKE application: only admins may close tickets." } });
      }
      const answer = { message: input.tool === "close_ticket" ? `FAKE ticket ${input.params?.id} closed.` : `FAKE ticket T-${toolRuns.length + 1} created: ${input.params?.title} (${input.params?.priority ?? "low"}).` };
      toolRuns.push({ ...run, status: 200 });
      if (key) toolAnswers.set(key, answer);
      return send(res, 200, answer);
    }
    if (url.pathname === "/health") return send(res, 200, { ok: true, kind: "FAKE upstream" }, origin);
    // FAKE OCR for the #files review: answers every image with the same fictional text. No real recognition.
    if (url.pathname === "/ocr" && req.method === "POST") {
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 5_000_000) throw new Error("too large");
      }
      record({ path: "/ocr", status: 200, reason: `${req.headers["content-type"]} ${size} bytes` });
      return send(res, 200, { text: "FAKE OCR: fictional receipt, total 12 coins" }, origin);
    }
    if (url.pathname === "/cloud/v1/messages" && req.method === "POST") {
      if (req.headers["x-api-key"] !== "not-a-real-key") return send(res, 401, { type: "error", error: { type: "authentication_error", message: "FAKE cloud: wrong key" } });
      const b = await body(req);
      const prompt = [b.system ?? "", ...(b.messages ?? []).map((m) => m.content)].join("\n");
      cloudPrompts.push(prompt.slice(0, 4000));
      if (cloudPrompts.length > 20) cloudPrompts.shift();
      record({ path: "/cloud/v1/messages", status: 200, reason: `${prompt.length} characters` });
      const ev = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(ev("message_start", { type: "message_start", message: { usage: { input_tokens: Math.ceil(prompt.length / 4) } } }));
      res.write(ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "FAKE cloud answer (development only)." } }));
      res.write(ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } }));
      res.end(ev("message_stop", { type: "message_stop" }));
      return;
    }
    send(res, 404, { error: "not found" }, origin);
  } catch (e) {
    send(res, 500, { error: e.message }, origin);
  }
});
server.listen(port, host, () => console.log(`FAKE upstream search on http://${host}:${port} (development only)`));
