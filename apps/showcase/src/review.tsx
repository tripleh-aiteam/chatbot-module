/**
 * Local review page (development only). Sections: #auth, #isolation, #documents, #revocation, #adapter, #queue, #lifecycle,
 * #messages, #layouts, #rag, #files, #providers, #actions, #voice.
 *
 * Every check calls the REAL chatbot API. Identities are FICTIONAL users whose tokens are signed by the local
 * development identity provider (scripts/dev-idp.mjs, keys from `npm run auth:dev-setup`). Choosing a user here does
 * not grant anything by itself: the API verifies each token (issuer, audience, algorithm, expiry, key id).
 */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ChatClient, ChatbotError, checkCitations } from "@triple-h/chatbot/client";
import { ChatPanel, ChatWidget, parseMarkdown, type ChatTheme } from "@triple-h/chatbot/react";
import { prepareSpeechText, type AudioCapture, type CaptureOptions } from "@triple-h/chatbot/voice";
import { TINY_PNG, makeDocx, makePdf, makePptx, makeXlsx } from "../../../packages/server/test/fixtures/files";

const API = (import.meta.env.VITE_CHATBOT_API_URL ?? "http://127.0.0.1:4311").replace(/\/$/, "");
const IDP = (import.meta.env.VITE_DEV_IDP_URL ?? "").replace(/\/$/, "");
const UPSTREAM = (import.meta.env.VITE_REVIEW_UPSTREAM_URL ?? "").replace(/\/$/, "");
const RUN = Math.random().toString(36).slice(2, 8); // keeps each page load's fictional documents apart

type User = "alice" | "bob" | "carol" | "dana" | "mallory";
type Variant = "valid" | "short" | "expired" | "wrong-aud" | "wrong-iss" | "tampered" | "unknown-key" | "hs256";

async function token(user: User, variant: Variant = "valid"): Promise<string> {
  const r = await fetch(`${IDP}/token?user=${user}&variant=${variant}`);
  if (!r.ok) throw new Error(`dev IdP: ${r.status}`);
  return (await r.json()).token;
}

const clients = new Map<string, ChatClient>();
function as(user: User, project = "review"): ChatClient {
  const key = `${user}:${project}`;
  if (!clients.has(key)) clients.set(key, new ChatClient({ baseUrl: API, projectId: project, getToken: () => token(user) }));
  return clients.get(key)!;
}

interface Raw {
  status: number;
  body: any;
  headers: Headers | null;
  networkError?: string;
}
async function raw(path: string, init: { auth?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Raw> {
  try {
    const r = await fetch(`${API}${path}`, {
      method: init.method ?? "GET",
      headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...(init.auth ? { authorization: init.auth } : {}), ...init.headers },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    const text = await r.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: r.status, body, headers: r.headers };
  } catch (e) {
    return { status: 0, body: null, headers: null, networkError: (e as Error).message };
  }
}
const statusOf = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p;
    return 200;
  } catch (e) {
    return e instanceof ChatbotError ? (e.status ?? 0) : 0;
  }
};

interface Check {
  id: string;
  title: string;
  expect: string;
  run: () => Promise<{ pass: boolean; detail: string }>;
}
type Result = { state: "idle" | "running" | "pass" | "fail"; detail?: string };

function ok(pass: boolean, detail: string) {
  return { pass, detail };
}

// ----------------------------------------------------------------------------------------------------------- checks
const AUTH: Check[] = [
  {
    id: "auth-none",
    title: "No credential",
    expect: "401 unauthenticated with WWW-Authenticate: Bearer",
    run: async () => {
      const r = await raw("/v1/projects/review/me");
      return ok(r.status === 401 && /Bearer/.test(r.headers?.get("www-authenticate") ?? ""), `${r.status} ${r.body?.error?.code ?? ""} www-authenticate=${r.headers?.get("www-authenticate")}`);
    },
  },
  {
    id: "auth-malformed",
    title: "Malformed token",
    expect: "401",
    run: async () => {
      const r = await raw("/v1/projects/review/me", { auth: "Bearer not.a.jwt" });
      return ok(r.status === 401, `${r.status} ${r.body?.error?.code ?? ""}`);
    },
  },
  {
    id: "auth-valid",
    title: "Valid token for Alice",
    expect: "200, subject alice, tenant acme, method jwt",
    run: async () => {
      const r = await raw("/v1/projects/review/me", { auth: `Bearer ${await token("alice")}` });
      return ok(r.status === 200 && r.body.subject === "alice" && r.body.tenantId === "acme" && r.body.method === "jwt", `${r.status} ${JSON.stringify(r.body)}`);
    },
  },
  ...(["expired", "tampered", "wrong-aud", "wrong-iss", "unknown-key", "hs256"] as Variant[]).map(
    (v): Check => ({
      id: `auth-${v}`,
      title: { expired: "Expired token", tampered: "Tampered token (payload edited to claim carol/admin)", "wrong-aud": "Wrong audience", "wrong-iss": "Wrong issuer", "unknown-key": "Signed with an untrusted key", hs256: "HS256 (algorithm not on the allowlist)" }[v as string]!,
      expect: v === "expired" ? "401 token_expired" : "401 unauthenticated",
      run: async () => {
        const r = await raw("/v1/projects/review/me", { auth: `Bearer ${await token("alice", v)}` });
        const code = r.body?.error?.code;
        return ok(r.status === 401 && (v !== "expired" || code === "token_expired"), `${r.status} ${code ?? ""}`);
      },
    }),
  ),
  {
    id: "auth-spoof-header",
    title: "Spoofed x-chatbot-user header with Alice's token",
    expect: "header ignored: still alice",
    run: async () => {
      const r = await raw("/v1/projects/review/me", { auth: `Bearer ${await token("alice")}`, headers: { "x-chatbot-user": "carol" } });
      return ok(r.status === 200 && r.body.subject === "alice", `${r.status} subject=${r.body?.subject}`);
    },
  },
  {
    id: "auth-non-member",
    title: "Dana: valid token, not a member of the project",
    expect: "403 not_a_member",
    run: async () => {
      const r = await raw("/v1/projects/review/me", { auth: `Bearer ${await token("dana")}` });
      return ok(r.status === 403 && r.body?.error?.code === "not_a_member", `${r.status} ${r.body?.error?.code ?? ""}`);
    },
  },
  {
    id: "auth-other-tenant",
    title: "Mallory: valid token from another tenant (globex)",
    expect: "401/403, never 200",
    run: async () => {
      const r = await raw("/v1/projects/review/me", { auth: `Bearer ${await token("mallory")}` });
      return ok(r.status === 401 || r.status === 403, `${r.status} ${r.body?.error?.code ?? ""}`);
    },
  },
  {
    id: "auth-browser-delegation",
    title: "Browser tries server-to-server delegation headers",
    expect: "blocked (CORS refuses the header, or 401)",
    run: async () => {
      const r = await raw("/v1/projects/review/me", { auth: "Bearer guessed-service-key-000000000000", headers: { "x-chatbot-on-behalf-of": "carol" } });
      return ok(r.status === 0 || r.status === 401, r.networkError ? `request blocked by the browser: ${r.networkError}` : `${r.status} ${r.body?.error?.code ?? ""}`);
    },
  },
  {
    id: "auth-backend-delegation",
    title: "Trusted host backend acts for Bob (server-to-server, fictional host)",
    expect: "API 200 from the host backend",
    run: async () => {
      const r = await (await fetch(`${IDP}/backend/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: "bob", message: "office hours?" }) })).json();
      return ok(r.apiStatus === 200, `apiStatus ${r.apiStatus}, acting for ${r.actingFor}`);
    },
  },
  {
    id: "auth-cross-project",
    title: "Same backend key used on another project (review-adapter)",
    expect: "API 401: service keys are project-scoped",
    run: async () => {
      const r = await (await fetch(`${IDP}/backend/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: "bob", project: "review-adapter" }) })).json();
      return ok(r.apiStatus === 401, `apiStatus ${r.apiStatus} ${r.response?.error?.code ?? ""}`);
    },
  },
  {
    id: "auth-rotation",
    title: "Key rotation: the IdP starts signing with a new key",
    expect: "new-key token accepted without restarting the API",
    run: async () => {
      const before = await token("alice");
      const rot = await (await fetch(`${IDP}/rotate`, { method: "POST" })).json();
      await new Promise((r) => setTimeout(r, 1100)); // the API refetches the JWKS at most once per second (cooldown)
      const after = await raw("/v1/projects/review/me", { auth: `Bearer ${await token("alice")}` });
      const old = await raw("/v1/projects/review/me", { auth: `Bearer ${before}` });
      return ok(after.status === 200, `active key ${rot.activeKey}; new token ${after.status}; token from the previous key during overlap ${old.status}`);
    },
  },
  {
    id: "auth-health-labels",
    title: "Health and project info label demo vs verified",
    expect: "environment development; demo projects listed; review is verified",
    run: async () => {
      const h = await raw("/v1/health");
      const p = await raw("/v1/projects/review");
      return ok(h.body?.auth?.environment === "development" && Array.isArray(h.body?.auth?.demoProjects) && p.body?.auth?.mode === "verified", `health.auth=${JSON.stringify(h.body?.auth)}; review.auth=${JSON.stringify(p.body?.auth)}`);
    },
  },
];

const ISOLATION: Check[] = [
  {
    id: "iso-conversations",
    title: "Alice's conversation is invisible to Bob, even with its id",
    expect: "Bob gets 404 for Alice's messages and does not see it in his list",
    run: async () => {
      const a = await as("alice").send({ message: `isolation check ${RUN}` });
      const s = await statusOf(as("bob").messages(a.conversationId));
      const bobList = await as("bob").listConversations();
      return ok(s === 404 && !bobList.some((c) => c.id === a.conversationId), `Alice conversation ${a.conversationId}; Bob read -> ${s}; in Bob's list: ${bobList.some((c) => c.id === a.conversationId)}`);
    },
  },
  {
    id: "iso-private-doc",
    title: "Alice's private document: Bob cannot list, search, open or get it in answers",
    expect: "not listed, 0 search hits, open -> 404, no citation",
    run: async () => {
      const word = `quokka${RUN}`;
      const doc = await as("alice").addDocument({ title: `Alice private ${RUN}`, text: `The ${word} budget is 12 fictional coins.` });
      const listed = (await as("bob").listDocuments()).some((d) => d.id === doc.id);
      const results = await as("bob").search(`${word} budget`);
      // other documents Bob may read can match (the mock embedder hashes words into 256 slots); only Alice's counts
      const hits = results.filter((r) => r.documentId === doc.id).length;
      const others = results.length - hits;
      const open = await statusOf(as("bob").openDocument(doc.id));
      const answer = await as("bob").send({ message: `What is the ${word} budget?` });
      const cited = (answer.message.citations ?? []).some((c) => c.documentId === doc.id);
      return ok(doc.visibility === "private" && !listed && hits === 0 && open === 404 && !cited, `visibility=${doc.visibility}; listed=${listed}; hits=${hits} (other readable results: ${others}); open=${open}; cited=${cited}`);
    },
  },
  {
    id: "iso-tenant",
    title: "Another tenant cannot reach the project at all",
    expect: "Mallory (globex) refused",
    run: async () => {
      const s = await statusOf(as("mallory").listDocuments());
      return ok(s === 401 || s === 403, `Mallory documents -> ${s}`);
    },
  },
];

const DOCS: Check[] = [
  {
    id: "doc-default-private",
    title: "New documents are private by default",
    expect: "visibility private, owned",
    run: async () => {
      const d = await as("bob").addDocument({ title: `Bob note ${RUN}`, text: "Fictional note." });
      return ok(d.visibility === "private" && d.owned, JSON.stringify({ visibility: d.visibility, owned: d.owned }));
    },
  },
  {
    id: "doc-publish-needs-role",
    title: "A contributor cannot publish project-wide",
    expect: "403",
    run: async () => {
      const s = await statusOf(as("alice").addDocument({ title: `Alice wants public ${RUN}`, text: "Fictional.", visibility: "project" }));
      return ok(s === 403, `status ${s}`);
    },
  },
  {
    id: "doc-restricted-user",
    title: "Restricted to a user: Bob yes, Carol no",
    expect: "Bob opens it, Carol gets 404",
    run: async () => {
      const d = await as("alice").addDocument({ title: `For Bob ${RUN}`, text: `Bob-only fictional memo ${RUN}.`, visibility: "restricted", users: ["bob"] });
      const bob = await statusOf(as("bob").openDocument(d.id));
      const carol = await statusOf(as("carol").openDocument(d.id));
      return ok(bob === 200 && carol === 404, `bob ${bob}, carol ${carol}`);
    },
  },
  {
    id: "doc-restricted-group",
    title: "Restricted to group team-orion: Carol (orion) yes, Bob (nova) no",
    expect: "Carol 200, Bob 404",
    run: async () => {
      const d = await as("alice").addDocument({ title: `Orion ${RUN}`, text: "Fictional Orion memo.", visibility: "restricted", groups: ["team-orion"] });
      const carol = await statusOf(as("carol").openDocument(d.id));
      const bob = await statusOf(as("bob").openDocument(d.id));
      return ok(carol === 200 && bob === 404, `carol ${carol}, bob ${bob}`);
    },
  },
  {
    id: "doc-same-source-id",
    title: "Bob reuses Alice's source id",
    expect: "Bob gets his own document; Alice's text is unchanged",
    run: async () => {
      const sourceId = `shared-id-${RUN}`;
      const a = await as("alice").addDocument({ sourceId, title: "Alice original", text: `ORIGINAL by Alice ${RUN}` });
      const b = await as("bob").addDocument({ sourceId, title: "Bob attempt", text: `OVERWRITE by Bob ${RUN}` });
      const again = await as("alice").openDocument(a.id);
      return ok(a.id !== b.id && (again.preview ?? "").includes("ORIGINAL"), `alice ${a.id}, bob ${b.id}, alice preview: ${again.preview}`);
    },
  },
  {
    id: "doc-manage-others",
    title: "Bob tries to change, share or delete Alice's document",
    expect: "404 each time (existence not revealed)",
    run: async () => {
      const a = await as("alice").addDocument({ title: `Alice keep ${RUN}`, text: "Fictional." });
      const patch = await statusOf(as("bob").setDocumentAccess(a.id, { visibility: "project" }));
      const del = await statusOf(as("bob").deleteDocument(a.id));
      return ok(patch === 404 && del === 404, `patch ${patch}, delete ${del}`);
    },
  },
  {
    id: "doc-admin-publish",
    title: "Carol (admin) publishes project-wide; Bob can read it; Carol cannot manage Alice's private doc",
    expect: "Bob 200; Carol on Alice's private doc 404",
    run: async () => {
      const c = await as("carol").addDocument({ title: `Company FAQ ${RUN}`, text: "Fictional FAQ.", visibility: "project" });
      const bob = await statusOf(as("bob").openDocument(c.id));
      const a = await as("alice").addDocument({ title: `Alice secret ${RUN}`, text: "Fictional." });
      const carol = await statusOf(as("carol").setDocumentAccess(a.id, { visibility: "project" }));
      return ok(bob === 200 && carol === 404, `bob reads FAQ ${bob}; carol manages alice private ${carol}`);
    },
  },
];

const REVOCATION: Check[] = [
  {
    id: "rev-history",
    title: "Alice shares with Bob, Bob asks, Alice revokes, Bob asks again",
    expect: "open -> 404; earlier answer withheld from the model; earlier citation marked unavailable; text kept",
    run: async () => {
      const word = `axolotl${RUN}`;
      const d = await as("alice").addDocument({ title: `Shared ${RUN}`, text: `The ${word} deadline is Friday (fictional).`, visibility: "restricted", users: ["bob"] });
      const first = await as("bob").send({ message: `When is the ${word} deadline?` });
      const citedBefore = (first.message.citations ?? []).some((c) => c.documentId === d.id);
      await as("alice").setDocumentAccess(d.id, { visibility: "private" });
      const open = await statusOf(as("bob").openDocument(d.id));
      const second = await as("bob").send({ conversationId: first.conversationId, message: "And what did you say before?" });
      const withheld = /withheld because a source is no longer available: 1/.test(second.message.content);
      const history = await as("bob").messages(first.conversationId);
      const old = history.find((m) => m.id === first.message.id);
      const marked = (old?.citations ?? []).some((c) => c.documentId === d.id && c.available === false && !c.snippet);
      return ok(
        citedBefore && open === 404 && withheld && marked && !!old?.content,
        `cited before=${citedBefore}; open after=${open}; withheld note=${withheld}; old citation unavailable=${marked}; old text kept=${!!old?.content}`,
      );
    },
  },
  {
    id: "rev-delete",
    title: "Owner deletes a shared document",
    expect: "Bob open -> 404, no longer in search",
    run: async () => {
      const word = `narwhal${RUN}`;
      const d = await as("alice").addDocument({ title: `Temp ${RUN}`, text: `The ${word} code is 7 (fictional).`, visibility: "restricted", users: ["bob"] });
      const before = (await as("bob").search(`${word} code`)).filter((c) => c.documentId === d.id).length;
      await as("alice").deleteDocument(d.id);
      const after = (await as("bob").search(`${word} code`)).filter((c) => c.documentId === d.id).length;
      const open = await statusOf(as("bob").openDocument(d.id));
      return ok(before > 0 && after === 0 && open === 404, `hits before ${before}, after ${after}, open ${open}`);
    },
  },
];

const up = (path: string, body?: unknown) =>
  fetch(`${UPSTREAM}${path}`, { method: body ? "POST" : "GET", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());

const ADAPTER: Check[] = [
  {
    id: "ad-permissions",
    title: "FAKE upstream applies its own permissions per verified user",
    expect: "Alice: plan + her notes + Orion checklist; Bob: plan only; never Globex",
    run: async () => {
      await up("/_review/reset", {});
      const a = (await as("alice", "review-adapter").search("launch plan")).map((c) => c.sourceId).sort();
      const b = (await as("bob", "review-adapter").search("launch plan")).map((c) => c.sourceId).sort();
      const pass = a.join() === ["up-alice", "up-orion", "up-plan"].join() && b.join() === "up-plan";
      return ok(pass, `alice ${a.join(", ")} | bob ${b.join(", ")}`);
    },
  },
  {
    id: "ad-assertion",
    title: "Upstream received a verified assertion (claims only, no browser token)",
    expect: "last call: sub bob, tenant acme, purpose search",
    run: async () => {
      await as("bob", "review-adapter").search("launch plan");
      const state = await up("/_review/state");
      const last = state.calls.find((c: any) => c.path === "/search");
      return ok(last?.sub === "bob" && last?.tenant === "acme" && last?.purpose === "search", JSON.stringify(last));
    },
  },
  {
    id: "ad-fail-closed",
    title: "Upstream down or refusing: the chat fails closed",
    expect: "503 knowledge_unavailable (down) and an error (deny); no answer without permissions",
    run: async () => {
      await up("/_review/mode", { mode: "down" });
      const down = await raw("/v1/projects/review-adapter/chat", { auth: `Bearer ${await token("alice")}`, method: "POST", body: { message: "launch plan?" } });
      await up("/_review/mode", { mode: "deny" });
      const deny = await raw("/v1/projects/review-adapter/chat", { auth: `Bearer ${await token("alice")}`, method: "POST", body: { message: "launch plan?" } });
      await up("/_review/mode", { mode: "ok" });
      return ok(down.status === 503 && deny.status >= 400, `down -> ${down.status} ${down.body?.error?.code}; deny -> ${deny.status} ${deny.body?.error?.code}`);
    },
  },
  {
    id: "ad-revocation",
    title: "Revocation at the upstream reaches the chat history",
    expect: "after the upstream revokes Alice's notes, the earlier answer is withheld",
    run: async () => {
      await up("/_review/reset", {});
      const first = await as("alice", "review-adapter").send({ message: "What do my private launch notes say about the launch plan?" });
      const citedAlice = (first.message.citations ?? []).some((c) => c.sourceId === "up-alice");
      await up("/_review/revoke", { doc: "up-alice", user: "alice" });
      const second = await as("alice", "review-adapter").send({ conversationId: first.conversationId, message: "Repeat that." });
      const withheld = /withheld because a source is no longer available: 1/.test(second.message.content);
      return ok(citedAlice && withheld, `first cited up-alice=${citedAlice}; follow-up withheld=${withheld}`);
    },
  },
];

// ------------------------------------------------------------------------------------------------- message queue (2.2)
const QP = "review-queue";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A client for the queue project. A fixed token (for the expiry check) is used as-is and never refreshed. */
function qc(user: User = "alice", fixedToken?: string): ChatClient {
  return new ChatClient({ baseUrl: API, projectId: QP, getToken: () => fixedToken ?? token(user) });
}
async function until<T>(fn: () => Promise<T | false | undefined | null>, what: string, ms = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}
const settled = (c: ChatClient, cid: string) =>
  until(async () => {
    const s = await c.queue(cid);
    return s.state === "idle" && !s.active && !s.pending.length && s;
  }, "the queue to finish");
const turns = async (c: ChatClient, cid: string) => (await c.messages(cid)).map((m) => `${m.role}:${m.status}:${m.role === "user" ? m.content : ""}`);
async function fresh(c: ChatClient) {
  return (await c.createConversation(`Queue review ${RUN}`)).id;
}
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof ChatbotError ? `${e.status} ${e.code}` : `error ${(e as Error).message}`;
  }
};

const QUEUE: Check[] = [
  {
    id: "q-sequential",
    title: "Sequential: three messages submitted at once",
    expect: "answered one at a time, in submission order; each answer starts only after the previous one finished",
    run: async () => {
      const c = qc();
      const cid = await fresh(c);
      const log: string[] = [];
      const w = c.watch(cid, { onEvent: (e) => (e.event === "run.started" || e.event === "run.finished") && log.push(`${e.event}:${e.data.itemId}`) });
      try {
        const items = [];
        for (const m of ["[slow] first", "second", "third"]) items.push((await c.submit(cid, { message: m })).item.id);
        await settled(c, cid);
        await sleep(300);
        const expected = items.flatMap((id) => [`run.started:${id}`, `run.finished:${id}`]);
        const t = await turns(c, cid);
        const order = t.filter((x) => x.startsWith("user")).map((x) => x.split(":").slice(2).join(":"));
        const allComplete = t.every((x) => x.includes(":complete:"));
        return ok(JSON.stringify(log) === JSON.stringify(expected) && JSON.stringify(order) === JSON.stringify(["[slow] first", "second", "third"]) && allComplete && t.length === 6, `events in order=${JSON.stringify(log) === JSON.stringify(expected)}; user order=${order.join(" → ")}; all complete=${allComplete}; messages=${t.length}`);
      } finally {
        w.close();
      }
    },
  },
  {
    id: "q-stop-resume",
    title: "Stop, then Resume",
    expect: "partial answer kept as cancelled; the next message does NOT start until Resume; after Resume it is answered",
    run: async () => {
      const c = qc();
      const cid = await fresh(c);
      await c.submit(cid, { message: "[slow] a long answer to stop" });
      await c.submit(cid, { message: "waits for Resume" });
      await until(async () => ((await c.queue(cid)).active?.text.length ?? 0) > 0 && true, "partial text");
      const stopped = await c.stopQueue(cid);
      await sleep(1500);
      const after = await c.queue(cid);
      const held = after.state === "paused" && after.pauseReason === "stopped" && !after.active && after.pending.length === 1;
      const partial = (await c.messages(cid)).find((m) => m.role === "assistant");
      await c.resumeQueue(cid);
      await settled(c, cid);
      const t = await turns(c, cid);
      return ok(
        held && partial?.status === "cancelled" && !!partial.content && t.join() === ["user:complete:[slow] a long answer to stop", "assistant:cancelled:", "user:complete:waits for Resume", "assistant:complete:"].join(),
        `after Stop: state=${after.state}/${after.pauseReason ?? ""} (Stop returned ${stopped.state}), waiting=${after.pending.length}, active=${!!after.active}; partial=${partial?.status} "${partial?.content.slice(0, 30)}…"; final=${t.join(" | ")}`,
      );
    },
  },
  {
    id: "q-failure-retry",
    title: "Failure, then Retry ([fail-once])",
    expect: "pauses with reason failed, nothing is retried automatically; Retry answers it; then the waiting message is answered",
    run: async () => {
      const c = qc();
      const cid = await fresh(c);
      await c.submit(cid, { message: `[fail-once] flaky ${RUN}` });
      await c.submit(cid, { message: "after the failure" });
      const p = await until(async () => {
        const s = await c.queue(cid);
        return s.state === "paused" && s;
      }, "the failure pause");
      await sleep(800);
      const still = await c.queue(cid);
      const a = still.attention[0];
      const noAuto = still.state === "paused" && a?.attempts === 1 && still.pending.length === 1;
      await c.retryQueued(cid, a.id, a.version);
      await settled(c, cid);
      const t = await turns(c, cid);
      const answered = t.filter((x) => x === "assistant:complete:").length === 2;
      return ok(p.pauseReason === "failed" && a?.error?.code === "injected_failure" && noAuto && answered, `paused=${p.pauseReason}; error=${a?.error?.code}; no automatic retry=${noAuto}; final=${t.join(" | ")}`);
    },
  },
  {
    id: "q-failure-skip",
    title: "Failure, then Skip ([fail])",
    expect: "Skip leaves the failed answer failed and continues with the next message",
    run: async () => {
      const c = qc();
      const cid = await fresh(c);
      await c.submit(cid, { message: "[fail] always fails" });
      await c.submit(cid, { message: "answered after Skip" });
      const p = await until(async () => {
        const s = await c.queue(cid);
        return s.attention.length > 0 && s;
      }, "the failure");
      await c.skipQueued(cid, p.attention[0].id, p.attention[0].version);
      await settled(c, cid);
      const t = await turns(c, cid);
      return ok(t.includes("assistant:error:") && t[t.length - 1] === "assistant:complete:" && t.includes("user:complete:answered after Skip"), t.join(" | "));
    },
  },
  {
    id: "q-edit-remove",
    title: "Edit and remove waiting messages",
    expect: "edit applies; a stale version is refused (409 stale_version); the running message cannot be edited (409 not_pending); a removed message is never answered",
    run: async () => {
      const c = qc();
      const cid = await fresh(c);
      await c.submit(cid, { message: "[slow] busy" });
      const e1 = (await c.submit(cid, { message: "edit me" })).item;
      const r1 = (await c.submit(cid, { message: "remove me" })).item;
      const s = await until(async () => {
        const x = await c.queue(cid);
        return x.active && x;
      }, "the first answer to start");
      const edited = await c.editQueued(cid, e1.id, "edited ✓", e1.version);
      const stale = await codeOf(c.editQueued(cid, e1.id, "stale", e1.version));
      const running = await codeOf(c.editQueued(cid, s.active!.item.id, "too late", s.active!.item.version));
      await c.removeQueued(cid, r1.id, r1.version);
      await settled(c, cid);
      const users = (await c.messages(cid)).filter((m) => m.role === "user").map((m) => m.content);
      return ok(
        edited.content === "edited ✓" && stale === "409 stale_version" && running === "409 not_pending" && users.join("|") === "[slow] busy|edited ✓",
        `edit=${edited.content}; stale=${stale}; running=${running}; answered=${users.join(" → ")}`,
      );
    },
  },
  {
    id: "q-idempotent",
    title: "Duplicate submission (same key) and key reuse",
    expect: "the same key returns the original (200, created=false, same id); the same key with other text is 409 idempotency_conflict",
    run: async () => {
      const c = qc();
      const cid = await fresh(c);
      const key = `review-${RUN}-${Date.now()}`;
      const [a, b] = await Promise.all([c.submit(cid, { clientSubmissionId: key, message: "once" }), c.submit(cid, { clientSubmissionId: key, message: "once" })]);
      const conflict = await codeOf(c.submit(cid, { clientSubmissionId: key, message: "different" }));
      await settled(c, cid);
      const users = (await c.messages(cid)).filter((m) => m.role === "user").length;
      return ok(a.item.id === b.item.id && a.created !== b.created && conflict === "409 idempotency_conflict" && users === 1, `same id=${a.item.id === b.item.id}; created=${a.created}/${b.created}; reuse=${conflict}; user messages=${users}`);
    },
  },
  {
    id: "q-refresh",
    title: "Refresh: a new client (like a reloaded page) continues from the server",
    expect: "the new client sees the running answer and the waiting message; nothing is generated twice",
    run: async () => {
      const tab = qc();
      const cid = await fresh(tab);
      await tab.submit(cid, { message: "[slow] survives a reload" });
      await tab.submit(cid, { message: "still waiting after the reload" });
      const reloaded = qc(); // the old tab is gone; nothing was stopped
      const s = await until(async () => {
        const x = await reloaded.queue(cid);
        return x.active && x;
      }, "the answer to be running");
      await settled(reloaded, cid);
      const t = await turns(reloaded, cid);
      return ok(!!s.active && s.pending.length === 1 && t.length === 4 && t.every((x) => x.includes(":complete:")), `reload saw active=${!!s.active} waiting=${s.pending.length}; final=${t.join(" | ")}`);
    },
  },
  {
    id: "q-two-tabs",
    title: "Two tabs submit to the same conversation at the same time",
    expect: "one order for both tabs; each message answered exactly once; never two answers at once",
    run: async () => {
      const t1 = qc();
      const t2 = qc();
      const cid = await fresh(t1);
      let active = 0;
      let maxActive = 0;
      const w = t2.watch(cid, {
        onEvent: (e) => {
          if (e.event === "run.started") maxActive = Math.max(maxActive, ++active);
          if (e.event === "run.finished") active--;
        },
      });
      try {
        await sleep(300);
        await Promise.all([t1.submit(cid, { message: "tab 1: a" }), t2.submit(cid, { message: "tab 2: a" }), t1.submit(cid, { message: "tab 1: b" }), t2.submit(cid, { message: "tab 2: b" })]);
        await settled(t1, cid);
        const t = await turns(t2, cid);
        const users = t.filter((x) => x.startsWith("user")).length;
        const answers = t.filter((x) => x === "assistant:complete:").length;
        return ok(users === 4 && answers === 4 && maxActive === 1, `user messages=${users}; answers=${answers}; max answers at once=${maxActive}`);
      } finally {
        w.close();
      }
    },
  },
  {
    id: "q-new-conversation",
    title: "New conversation cancels the old one's waiting messages",
    expect: "what useChat does on New chat: clear(upToPosition) cancels the waiting message; it is never answered in the background",
    run: async () => {
      const c = qc();
      const cid = await fresh(c);
      await c.submit(cid, { message: "[slow] running" });
      const w = (await c.submit(cid, { message: "should be cancelled" })).item;
      const { cancelled } = await c.clearQueue(cid, w.position);
      await settled(c, cid);
      const users = (await c.messages(cid)).filter((m) => m.role === "user").map((m) => m.content);
      return ok(cancelled === 1 && users.join("|") === "[slow] running", `cancelled=${cancelled}; answered=${users.join(" → ")}`);
    },
  },
  {
    id: "q-isolation",
    title: "Another user cannot see or control Alice's queue",
    expect: "Bob gets 404 for read, submit, stop, resume and clear on Alice's conversation",
    run: async () => {
      const alice = qc();
      const cid = await fresh(alice);
      const bob = qc("bob");
      const codes = [
        await codeOf(bob.queue(cid)),
        await codeOf(bob.submit(cid, { message: "intrude" })),
        await codeOf(bob.stopQueue(cid)),
        await codeOf(bob.resumeQueue(cid)),
        await codeOf(bob.clearQueue(cid)),
      ];
      return ok(codes.every((x) => x.startsWith("404")), codes.join(", "));
    },
  },
  {
    id: "q-permission-change",
    title: "Permission change while a message waits",
    expect: "evidence is checked when the message STARTS: Bob unshares the document before Alice's waiting question runs, so it is not cited",
    run: async () => {
      const word = `wombat${RUN}`;
      const bob = qc("bob");
      const doc = await bob.addDocument({ title: `Queue share ${RUN}`, text: `The ${word} code is 42 (fictional).`, visibility: "restricted", users: ["alice"] });
      const alice = qc();
      const visible = (await alice.search(`${word} code`)).length;
      const cid = await fresh(alice);
      await alice.submit(cid, { message: "[slow] something first" });
      await alice.submit(cid, { message: `What is the ${word} code?` });
      await bob.setDocumentAccess(doc.id, { visibility: "private" }); // while the question waits
      await settled(alice, cid);
      const last = (await alice.messages(cid)).filter((m) => m.role === "assistant").pop();
      const cited = (last?.citations ?? []).some((x) => x.documentId === doc.id);
      return ok(visible > 0 && !cited && last?.status === "complete", `visible before=${visible > 0}; cited after unshare=${cited}; answer=${last?.status}`);
    },
  },
  {
    id: "q-auth-expiry",
    title: "Sign-in expires while messages wait (takes about 30 seconds)",
    expect: "a 20-second token submits [hold] + one more; the next message pauses with auth_required; Resume with the expired token is 401; a fresh sign-in + Resume continues",
    run: async () => {
      const short = await token("alice", "short");
      const c = qc("alice", short);
      const cid = await fresh(c);
      await c.submit(cid, { message: "[hold] started while signed in" });
      await c.submit(cid, { message: "must not start after the sign-in expired" });
      await sleep(29_000); // no requests meanwhile: any request with a valid token would extend the sign-in window
      const resumeExpired = await codeOf(c.resumeQueue(cid));
      const signedIn = qc();
      const s = await signedIn.queue(cid);
      const paused = s.state === "paused" && s.pauseReason === "auth_required" && s.pending.length === 1;
      await signedIn.resumeQueue(cid);
      await settled(signedIn, cid);
      const t = await turns(signedIn, cid);
      return ok(paused && resumeExpired.startsWith("401") && t.filter((x) => x === "assistant:complete:").length === 2, `paused=${s.state}/${s.pauseReason ?? ""} waiting=${s.pending.length}; Resume with expired token=${resumeExpired}; final=${t.join(" | ")}`);
    },
  },
];

// ------------------------------------------------------------------------------------------- conversation lifecycle (2.3)
const LP = "review-lifecycle";
const lc = (user: User = "alice") => new ChatClient({ baseUrl: API, projectId: LP, getToken: () => token(user) });
/** Development-only controls (the API registers them only with CHATBOT_ENV=development and devLifecycleControls). */
async function dev(path: string, body?: unknown, user: User = "alice"): Promise<Raw> {
  return raw(`/v1/projects/${LP}/dev/lifecycle${path}`, { method: body === undefined ? "GET" : "POST", body: body ?? undefined, auth: `Bearer ${await token(user)}` });
}
async function lcConversation(c: ChatClient, messages: string[]): Promise<string> {
  const cid = (await c.createConversation(`Lifecycle review ${RUN}`)).id;
  for (const m of messages) await c.submit(cid, { message: m });
  return cid;
}

const LIFECYCLE: Check[] = [
  {
    id: "lc-export",
    title: "Export JSON and Markdown",
    expect: "JSON has the messages, statuses and notices (files not included, actions inert, export ≠ model input) and no tokens or storage paths; Markdown is a readable transcript; filenames are safe; Bob gets 404",
    run: async () => {
      const c = lc();
      const cid = await lcConversation(c, ["What are the office hours?"]);
      await settled(c, cid);
      const json = await c.exportConversation(cid, "json");
      const md = await c.exportConversation(cid, "markdown");
      const doc = JSON.parse(json.text);
      const shape = doc.format === "triple-h-chatbot.conversation-export" && doc.messages.length === 2 && doc.messages.every((m: { status: string }) => m.status === "complete");
      const notices = /not included/.test(doc.notices.attachments) && /inert|not run/i.test(doc.notices.actions) && /does not make/i.test(doc.notices.modelInput);
      const clean = !/Bearer|storageKey|extractedText|eyJ[A-Za-z0-9_-]{10,}/.test(json.text + md.text);
      const names = /^chatbot-conversation-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.json$/.test(json.filename) && /\.md$/.test(md.filename);
      const bob = await codeOf(lc("bob").exportConversation(cid, "json"));
      return ok(shape && notices && clean && names && md.text.includes("office hours") && bob.startsWith("404"), `shape=${shape} notices=${notices} no secrets=${clean} names=${json.filename}, ${md.filename}; Bob=${bob}`);
    },
  },
  {
    id: "lc-delete-queued",
    title: "Delete a conversation with queued messages",
    expect: "the running answer is stopped, the two waiting messages are never answered; messages, queue and export are 404 at once; repeating is safe; Bob's delete is 404",
    run: async () => {
      const c = lc();
      const cid = await lcConversation(c, ["[slow] long answer", "waiting one", "waiting two"]);
      await until(async () => (await c.queue(cid)).active, "the first answer to start");
      const bob = await codeOf(lc("bob").deleteConversation(cid));
      const r = await c.deleteConversation(cid);
      const again = await c.deleteConversation(cid);
      await sleep(1500);
      const after = [await codeOf(c.messages(cid)), await codeOf(c.queue(cid)), await codeOf(c.exportConversation(cid))];
      return ok(
        bob.startsWith("404") && r.deleted && !r.alreadyDeleted && r.stoppedAnswers === 1 && again.alreadyDeleted && after.every((x) => x.startsWith("404")),
        `Bob=${bob}; delete=${JSON.stringify(r)}; repeat alreadyDeleted=${again.alreadyDeleted}; afterwards=${after.join(", ")}`,
      );
    },
  },
  {
    id: "lc-delete-generating",
    title: "Delete while an answer is being generated",
    expect: "a watching tab receives conversation.deleted and stops (no reconnect); the late worker cannot write the answer back (still 404 after the answer would have finished)",
    run: async () => {
      const c = lc();
      const cid = await lcConversation(c, ["[slow] generating now"]);
      const events: string[] = [];
      let status = "";
      const w = c.watch(cid, { onEvent: (e) => events.push(e.event), onStatus: (s) => (status = s) });
      try {
        await until(async () => events.includes("run.started") || (await c.queue(cid)).active, "the answer to start");
        await c.deleteConversation(cid);
        await until(async () => events.includes("conversation.deleted") && status === "closed", "the stream to end");
        await sleep(4000); // longer than the [slow] answer
        const late = await codeOf(c.messages(cid));
        return ok(late.startsWith("404"), `events=${events.slice(-3).join(",")}; stream=${status}; messages afterwards=${late}`);
      } finally {
        w.close();
      }
    },
  },
  {
    id: "lc-cleanup",
    title: "File clean-up fails, is retried, and recovers",
    expect: "with two simulated file-deletion failures the job stays pending with error code EBUSY (no text recorded); retries finish it; the conversation was gone at once all along",
    run: async () => {
      const c = lc();
      const att = await c.uploadAttachment(new Blob([`Fictional lifecycle note ${RUN}`], { type: "text/plain" }), `lifecycle-${RUN}.txt`);
      const cid = (await c.createConversation(`Lifecycle cleanup ${RUN}`)).id;
      await c.submit(cid, { message: "Here is a note", attachmentIds: [att.id] });
      await settled(c, cid);
      const before = (await dev("")).body;
      await dev("/cleanup-faults", { failNext: 2 });
      await c.deleteConversation(cid);
      const gone = await codeOf(c.messages(cid));
      const failing = await until(async () => {
        const s = (await dev("")).body;
        return s.cleanup.failing > 0 && s.cleanup.lastErrorCode === "EBUSY" && s;
      }, "the first clean-up attempt to fail");
      let s = failing;
      for (let i = 0; i < 5 && s.cleanup.pending > 0; i++) s = (await dev("/cleanup/run", { retryNow: true })).body;
      return ok(
        gone.startsWith("404") && s.cleanup.pending === 0 && s.cleanup.done > before.cleanup.done && s.faults.injected >= before.faults.injected + 2,
        `deleted=${gone}; while failing: pending=${failing.cleanup.pending} code=${failing.cleanup.lastErrorCode}; finally pending=${s.cleanup.pending} done=${s.cleanup.done}; injected failures=${s.faults.injected - before.faults.injected}`,
      );
    },
  },
  {
    id: "lc-retention",
    title: "Retention: dry run, then explicit apply",
    expect: "a conversation back-dated 40 days is counted by the dry run but NOT deleted until activated; a wrong confirmation count is refused (409); after activation the run deletes it and leaves a recent one alone",
    run: async () => {
      const c = lc();
      await dev("/retention/deactivate", {});
      const old = await lcConversation(c, ["An old fictional question"]);
      await settled(c, old);
      const recent = await lcConversation(c, ["A recent fictional question"]);
      await settled(c, recent);
      await dev("/backdate", { conversationId: old, days: 40 });
      const plan = (await dev("")).body.plan;
      const dry = (await dev("/retention/run", {})).body;
      const stillThere = (await codeOf(c.messages(old))) === "ok";
      const wrong = await dev("/retention/activate", { confirm: plan.total + 1 });
      const act = await dev("/retention/activate", { confirm: plan.total });
      const run = (await dev("/retention/run", {})).body;
      const oldGone = await codeOf(c.messages(old));
      const recentKept = (await codeOf(c.messages(recent))) === "ok";
      await dev("/retention/deactivate", {}); // leave the review server in the safe state
      return ok(
        plan.status === "not_activated" && plan.counts.conversations >= 1 && dry.sweep.status === "not_activated" && stillThere && wrong.status === 409 && act.status === 200 && run.sweep.conversationsDeleted >= 1 && oldGone.startsWith("404") && recentKept,
        `dry run: status=${plan.status} would delete ${plan.counts.conversations} conversation(s), total ${plan.total}; run before activation=${dry.sweep.status}, old kept=${stillThere}; wrong count=${wrong.status} ${wrong.body?.error?.code ?? ""}; activate=${act.status}; run deleted=${run.sweep.conversationsDeleted}; old=${oldGone}; recent kept=${recentKept}`,
      );
    },
  },
];


// ------------------------------------------------------------------------------------- messages and branches (2.4)
const MP = "review-messages";
const mc = (user: User = "alice") => new ChatClient({ baseUrl: API, projectId: MP, getToken: () => token(user) });
async function mConversation(c: ChatClient, messages: string[], title = `Messages review ${RUN}`): Promise<string> {
  const cid = (await c.createConversation(title)).id;
  for (const m of messages) {
    await c.submit(cid, { message: m });
    await settled(c, cid);
  }
  return cid;
}
const blockKinds = (text: string) => parseMarkdown(text).map((b) => b.t);

const MESSAGES: Check[] = [
  {
    id: "msg-markdown",
    title: "Markdown answer (mock model)",
    expect: "the stored answer parses into a heading, paragraphs, a table, a code block, a list and a quote with the SAME renderer the panel uses; the <script>, javascript: link and external image stay text",
    run: async () => {
      const c = mc();
      const cid = await mConversation(c, ["Show me markdown"]);
      const answer = (await c.messages(cid)).find((m) => m.role === "assistant")!.content;
      const kinds = blockKinds(answer);
      const needed = ["h", "table", "code", "list", "quote"].every((k) => kinds.includes(k as never));
      const blocks = JSON.stringify(parseMarkdown(answer));
      const inert = !/"href":"javascript/.test(blocks) && /"t":"image"/.test(blocks) && /<script>/.test(blocks);
      return ok(needed && inert, `blocks=${kinds.join(",")}; javascript link not a link=${!/"href":"javascript/.test(blocks)}; script kept as text=${/<script>/.test(blocks)}`);
    },
  },
  {
    id: "msg-edit-branch",
    title: "Edit a sent message = new branch",
    expect: "a new conversation with the 2 messages before the edited one (branchedFrom: edit); the edited text is answered there; the original keeps all 6 messages unchanged",
    run: async () => {
      const c = mc();
      const cid = await mConversation(c, ["first question", "second question", "third question"]);
      const before = await c.messages(cid);
      const r = await c.branchConversation(cid, { fromMessageId: before[2].id, kind: "edit" });
      await c.submit(r.conversation.id, { message: "second question, edited" });
      await settled(c, r.conversation.id);
      const branch = await c.messages(r.conversation.id);
      const after = await c.messages(cid);
      const same = JSON.stringify(after) === JSON.stringify(before);
      return ok(
        r.copiedMessages === 2 && r.conversation.branchedFrom?.kind === "edit" && branch.length === 4 && branch[2].content === "second question, edited" && same,
        `copied=${r.copiedMessages}; branch=${branch.map((m) => m.role[0] + ":" + m.content.slice(0, 18)).join(" | ")}; original unchanged=${same} (${after.length} messages)`,
      );
    },
  },
  {
    id: "msg-pending-decision",
    title: "Waiting messages never move silently",
    expect: "while an answer runs and one message waits: branching without a decision is 409 source_has_pending; 'keep' leaves it waiting in the original; the branch has an empty queue",
    run: async () => {
      const c = mc();
      const cid = (await c.createConversation(`Messages review ${RUN}`)).id;
      await c.submit(cid, { message: "[slow] long answer please" });
      await until(async () => (await c.queue(cid)).active, "the answer to start");
      await c.submit(cid, { message: "waiting message" });
      const q1 = (await c.messages(cid)).find((m) => m.role === "user")!;
      const refused = await codeOf(c.branchConversation(cid, { fromMessageId: q1.id, kind: "regenerate" }));
      const kept = await c.branchConversation(cid, { fromMessageId: q1.id, kind: "regenerate", sourcePending: "keep" });
      const source = await c.queue(cid);
      const branchQueue = await c.queue(kept.conversation.id);
      await c.clearQueue(cid);
      await c.stopQueue(cid).catch(() => undefined);
      return ok(
        refused === "409 source_has_pending" && source.pending.map((i) => i.content).join() === "waiting message" && branchQueue.pending.length === 0,
        `without decision=${refused}; original still waiting=${source.pending.map((i) => i.content).join(",")}; branch waiting=${branchQueue.pending.length}`,
      );
    },
  },
  {
    id: "msg-regenerate",
    title: "New answer = branch at the question",
    expect: "branchedFrom: regenerate with 0 copied messages; the same question is answered again in the branch; the first answer stays in the original",
    run: async () => {
      const c = mc();
      const cid = await mConversation(c, ["only question"]);
      const [q, a] = await c.messages(cid);
      const r = await c.branchConversation(cid, { fromMessageId: q.id, kind: "regenerate" });
      await c.submit(r.conversation.id, { message: r.source.content });
      await settled(c, r.conversation.id);
      const branch = await c.messages(r.conversation.id);
      const original = await c.messages(cid);
      return ok(
        r.copiedMessages === 0 && r.conversation.branchedFrom?.kind === "regenerate" && branch.length === 2 && branch[0].content === "only question" && original[1].id === a.id,
        `copied=${r.copiedMessages}; branch=${branch.length} messages; original answer kept=${original[1].id === a.id}`,
      );
    },
  },
  {
    id: "msg-list-search-rename",
    title: "List, search, rename; other users see nothing",
    expect: "search finds the conversation by a word in a message (any case); rename works for Alice; Bob's rename and branch are 404 and his search finds nothing",
    run: async () => {
      const c = mc();
      const word = `zebra${RUN}`;
      const cid = await mConversation(c, [`Tell me about the ${word.toUpperCase()} project`]);
      const found = (await c.listConversations({ query: word })).map((x) => x.id);
      const renamed = await c.renameConversation(cid, `Renamed ${RUN}`);
      const bob = mc("bob");
      const bobRename = await codeOf(bob.renameConversation(cid, "mine"));
      const bobSearch = await bob.listConversations({ query: word });
      const first = (await c.messages(cid))[0];
      const bobBranch = await codeOf(bob.branchConversation(cid, { fromMessageId: first.id, kind: "edit" }));
      return ok(
        found.includes(cid) && renamed.title === `Renamed ${RUN}` && bobRename.startsWith("404") && bobBranch.startsWith("404") && bobSearch.length === 0,
        `found=${found.includes(cid)}; title=${renamed.title}; Bob rename=${bobRename}, branch=${bobBranch}, search=${bobSearch.length}`,
      );
    },
  },
];

// --------------------------------------------------------------------------------------------------- layouts (2.4)
const LAYOUTS: Check[] = [
  {
    id: "lay-rendered",
    title: "Inline, full page, sidebar and dark panels are on this page",
    expect: "four panels below with data-layout inline / fullpage / sidebar and data-theme dark for the dark one; each has its own scoped tokens",
    run: async () => {
      const panels = [...document.querySelectorAll<HTMLElement>("#layouts [data-testid='chatbot-panel']")];
      const layouts = panels.map((p) => p.dataset.layout).sort().join(",");
      const dark = panels.filter((p) => p.dataset.theme === "dark").length;
      const scoped = panels.every((p) => p.style.getPropertyValue("--thcb-bg") !== "");
      return ok(layouts === "fullpage,inline,inline,sidebar" && dark === 1 && scoped, `layouts=${layouts}; dark=${dark}; scoped tokens=${scoped}`);
    },
  },
  {
    id: "lay-a11y-css",
    title: "Focus, reduced motion and responsive rules",
    expect: "the panel's scoped CSS has :focus-visible outlines, a prefers-reduced-motion rule, container queries and the phone rule for the floating widget; no selector outside .thcb-",
    run: async () => {
      const css = document.querySelector("#layouts [data-testid='chatbot-panel'] style")?.textContent ?? "";
      const rules = css.split("}").map((r) => r.trim()).filter((r) => r && !r.startsWith("@") && !r.startsWith("{"));
      const selectors = rules.map((r) => r.split("{")[0]).flatMap((sel) => sel.split(",")).map((x) => x.trim()).filter((x) => x && !/^\d|^from|^to|^50%/.test(x));
      const outside = selectors.filter((x) => !x.startsWith(".thcb-"));
      const has = [":focus-visible", "prefers-reduced-motion", "@container", "@media (max-width: 480px)"].map((k) => css.includes(k));
      return ok(has.every(Boolean) && outside.length === 0, `focus/motion/container/phone=${has.join("/")}; selectors outside the panel=${outside.join(" ") || "none"}`);
    },
  },
];

// ------------------------------------------------------------------------------------ knowledge evidence (2.5)
const RP = "review-rag";
const rc = (user: User = "alice") => new ChatClient({ baseUrl: API, projectId: RP, getToken: () => token(user) });
const GUIDE_TEXT = (tag: string) =>
  [
    `# Kettle care ${tag}`,
    "",
    "## Daily care",
    "",
    "Empty the kettle after use and leave the lid open so it dries.",
    "",
    "## Descaling",
    "",
    "Descale every four weeks in hard-water areas. Use equal parts white vinegar and water, boil once, leave it for one hour, then rinse three times.",
  ].join("\n");
const CATALOGUE_TEXT = (tag: string) =>
  `Catalogue ${tag}\n\nKettle K-200: 1.7 litres, 59,000 won.\fWater filter F-10: about two months, 9,000 won.\fKettle K-300 ${tag}: glass body with temperature presets, price 89,000 won.`;
let ragDocs: Promise<{ guide: string; catalogue: string; tag: string }> | null = null;
/** Alice's two fictional documents (private to her), added once per page load. */
function ragSetup() {
  ragDocs ??= (async () => {
    const tag = `rv${RUN}`;
    const guide = await rc().addDocument({ title: `Kettle care guide ${tag}`, text: GUIDE_TEXT(tag), effectiveAt: "2026-01-01" });
    const catalogue = await rc().addDocument({ title: `Product catalogue ${tag}`, text: CATALOGUE_TEXT(tag) });
    return { guide: guide.sourceId, catalogue: catalogue.sourceId, tag };
  })();
  return ragDocs;
}
async function ragAnswer(c: ChatClient, messages: string[]) {
  const cid = (await c.createConversation(`Knowledge review ${RUN}`)).id;
  for (const m of messages) {
    await c.submit(cid, { message: m });
    await settled(c, cid);
  }
  return (await c.messages(cid)).filter((m) => m.role === "assistant");
}

const RAG: Check[] = [
  {
    id: "rag-location",
    title: "Sources say where the passage is",
    expect: "the descaling passage carries section \"Kettle care … › Descaling\" and effective date 2026-01-01; the K-300 passage carries page 3 (pages come from form feeds)",
    run: async () => {
      const { guide, catalogue, tag } = await ragSetup();
      const a = (await rc().search(`How often should I descale the kettle ${tag}?`)).find((c) => c.sourceId === guide && c.location?.section?.endsWith("Descaling"));
      const b = (await rc().search(`K-300 ${tag} price`)).find((c) => c.sourceId === catalogue && c.location?.page === 3);
      return ok(!!a && a.effectiveAt === "2026-01-01" && !!b, `descaling: ${a ? `${a.location?.section}; effective ${a.effectiveAt}` : "not found"}; K-300: ${b ? `page ${b.location?.page}` : "not found"}`);
    },
  },
  {
    id: "rag-cited",
    title: "The answer's citation numbers match its sources",
    expect: "the stored answer cites [n] for sources that were given with it; no unknown numbers",
    run: async () => {
      const { tag } = await ragSetup();
      const [answer] = await ragAnswer(rc(), [`How often should I descale the kettle ${tag}?`]);
      const check = checkCitations(answer.content, answer.citations);
      return ok(check.cited.length > 0 && check.unknown.length === 0, `cited=${check.cited.join(",")}; unknown=${check.unknown.join(",") || "none"}; sources=${answer.citations?.length ?? 0}`);
    },
  },
  {
    id: "rag-unknown",
    title: "A citation number with no source is caught ([badcite], mock fault)",
    expect: "checkCitations reports exactly one unknown number; the panel shows it as [n?] with a warning (try the suggestion in the chat below)",
    run: async () => {
      const { tag } = await ragSetup();
      const [answer] = await ragAnswer(rc(), [`[badcite] How often should I descale the kettle ${tag}?`]);
      const check = checkCitations(answer.content, answer.citations);
      return ok(check.unknown.length === 1, `unknown=${check.unknown.join(",")}; cited=${check.cited.join(",")}`);
    },
  },
  {
    id: "rag-followup",
    title: "A follow-up is searched with the question before it",
    expect: "\"How much does it cost?\" after a question about the K-300 gets the catalogue as a source",
    run: async () => {
      const { catalogue, tag } = await ragSetup();
      const answers = await ragAnswer(rc(), [`Tell me about the K-300 ${tag} kettle.`, "How much does it cost?"]);
      const second = answers[1]?.citations ?? [];
      return ok(second.some((c) => c.sourceId === catalogue), `second answer's sources: ${second.map((c) => `${c.title}${c.location?.page ? ` p.${c.location.page}` : ""}`).join("; ") || "none"}`);
    },
  },
  {
    id: "rag-private",
    title: "Evidence stays permission-filtered",
    expect: "Bob searching for Alice's private passages gets none of them",
    run: async () => {
      const { guide, catalogue, tag } = await ragSetup();
      const hits = await rc("bob").search(`descale kettle K-300 ${tag}`);
      const leaked = hits.filter((c) => c.sourceId === guide || c.sourceId === catalogue);
      return ok(leaked.length === 0, `Bob's results: ${hits.length}; Alice's among them: ${leaked.length}`);
    },
  },
];

// ------------------------------------------------------------------------------------------------ reading files (2.6)
const FP = "review-files";
const fc = (user: User = "alice") => new ChatClient({ baseUrl: API, projectId: FP, getToken: () => token(user) });
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const fileOf = (bytes: Uint8Array, name: string, type: string) => new File([bytes as BlobPart], name, { type });
const readingOf = (r: { reading?: { status: string; reason?: string; pages?: number; format?: string; ocr?: string } }) => JSON.stringify(r.reading ?? null);

const FILES: Check[] = [
  {
    id: "files-pdf",
    title: "A two-page PDF is read page by page, and knowledge made from it cites page 2",
    expect: "reading status read, 2 pages; a search for a page-2 fact returns page 2",
    run: async () => {
      const tag = `pdf${RUN}`;
      const ref = await fc().uploadAttachment(fileOf(makePdf([[`Brightleaf catalogue ${tag}`], [`Model Q-77 ${tag} costs 31 fictional coins`]]), `catalogue-${tag}.pdf`, "application/pdf"));
      const doc = await fc().addDocument({ attachmentId: ref.id });
      const hit = (await fc().search(`Q-77 ${tag} coins`)).find((c) => c.sourceId === doc.sourceId);
      return ok(ref.reading?.status === "read" && ref.reading.pages === 2 && hit?.location?.page === 2, `upload ${readingOf(ref)}; document "${doc.title}"; hit page ${hit?.location?.page ?? "none"}`);
    },
  },
  {
    id: "files-office",
    title: "Word, Excel and PowerPoint files are read; Word headings and Excel sheets become sections",
    expect: "all three read; a search finds the Word passage under its heading and the sheet by name",
    run: async () => {
      const tag = `off${RUN}`;
      const docx = await fc().uploadAttachment(fileOf(makeDocx([{ heading: 1, text: `Care guide ${tag}` }, { heading: 2, text: "Descaling" }, { text: `Descale ${tag} every four weeks.` }]), "care.docx", DOCX_TYPE));
      const xlsx = await fc().uploadAttachment(fileOf(makeXlsx([{ name: `Prices ${tag}`, rows: [["Model", "Price"], ["K-300", 89000]] }]), "prices.xlsx", XLSX_TYPE));
      const pptx = await fc().uploadAttachment(fileOf(makePptx([["Launch plan"], [`Timeline ${tag}`]]), "plan.pptx", PPTX_TYPE));
      const d1 = await fc().addDocument({ attachmentId: docx.id });
      const d2 = await fc().addDocument({ attachmentId: xlsx.id });
      const h1 = (await fc().search(`Descale ${tag} weeks`)).find((c) => c.sourceId === d1.sourceId);
      const h2 = (await fc().search(`K-300 price ${tag}`)).find((c) => c.sourceId === d2.sourceId);
      const read = [docx, xlsx, pptx].every((r) => r.reading?.status === "read");
      return ok(
        read && pptx.reading?.pages === 2 && !!h1?.location?.section?.endsWith("Descaling") && !!h2?.location?.section?.includes(`Prices ${tag}`),
        `docx ${readingOf(docx)}; xlsx ${readingOf(xlsx)}; pptx ${readingOf(pptx)}; word section "${h1?.location?.section ?? "none"}"; sheet section "${h2?.location?.section ?? "none"}"`,
      );
    },
  },
  {
    id: "files-mismatch",
    title: "A file that is not what it claims is refused and not stored",
    expect: "415 type_mismatch for text renamed to .pdf",
    run: async () => {
      try {
        await fc().uploadAttachment(fileOf(new TextEncoder().encode("MZ fictional program, not a PDF"), "invoice.pdf", "application/pdf"));
        return ok(false, "the upload was accepted");
      } catch (e) {
        const err = e as ChatbotError;
        return ok(err.status === 415 && err.code === "type_mismatch", `${err.status} ${err.code}`);
      }
    },
  },
  {
    id: "files-unreadable",
    title: "A password-protected PDF and a PDF without text are stored but reported as not read",
    expect: "failed/encrypted and not_read/no_text; neither can become knowledge (422)",
    run: async () => {
      const enc = await fc().uploadAttachment(fileOf(makePdf([["secret"]], { encrypt: true }), "locked.pdf", "application/pdf"));
      const scan = await fc().uploadAttachment(fileOf(makePdf([[], []]), "scan.pdf", "application/pdf"));
      const s1 = await statusOf(fc().addDocument({ attachmentId: enc.id }));
      const s2 = await statusOf(fc().addDocument({ attachmentId: scan.id }));
      return ok(
        enc.reading?.status === "failed" && enc.reading.reason === "encrypted" && scan.reading?.status === "not_read" && scan.reading.reason === "no_text" && s1 === 422 && s2 === 422,
        `locked ${readingOf(enc)} -> ${s1}; scan ${readingOf(scan)} -> ${s2}`,
      );
    },
  },
  {
    id: "files-ocr",
    title: "An image goes to the project's OCR service (here the FAKE upstream, declared local)",
    expect: "reading read with ocr=local",
    run: async () => {
      const ref = await fc().uploadAttachment(fileOf(TINY_PNG, "receipt.png", "image/png"));
      return ok(ref.reading?.status === "read" && ref.reading.ocr === "local", readingOf(ref));
    },
  },
  {
    id: "files-private",
    title: "Only the uploader can turn an upload into knowledge, and the result stays private",
    expect: "Bob -> 404 for Alice's attachment; Bob finds none of Alice's file passages",
    run: async () => {
      const tag = `prv${RUN}`;
      const ref = await fc().uploadAttachment(fileOf(makePdf([[`Private memo ${tag}: the code is 4471`]]), "memo.pdf", "application/pdf"));
      const doc = await fc().addDocument({ attachmentId: ref.id });
      const bob = await statusOf(fc("bob").addDocument({ attachmentId: ref.id }));
      const leaked = (await fc("bob").search(`memo ${tag} code`)).filter((c) => c.sourceId === doc.sourceId).length;
      return ok(doc.visibility === "private" && bob === 404 && leaked === 0, `visibility ${doc.visibility}; Bob from Alice's upload -> ${bob}; Alice's passages in Bob's search: ${leaked}`);
    },
  },
];

// ------------------------------------------------------------------------------------------------ models: fallback and budgets (2.7)
const PP = "review-providers";
const pc = (user: User = "alice") => new ChatClient({ baseUrl: API, projectId: PP, getToken: () => token(user) });
const BP = "review-budget";
const bc = (user: User = "bob") => new ChatClient({ baseUrl: API, projectId: BP, getToken: () => token(user) });

const PROVIDERS: Check[] = [
  {
    id: "prov-fallback",
    title: "The main model is down; a fallback answers, and the stored answer records which model it was",
    expect: "answer from the FAKE cloud model; answeredBy = anthropic (fake-cloud-model), fallback true",
    run: async () => {
      const r = await pc().send({ message: `Hello, who is answering? ${RUN}`, useKnowledge: false });
      const by = r.message.answeredBy;
      return ok(
        by?.provider === "anthropic" && by.fallback === true && r.message.content.includes("FAKE cloud answer"),
        `answeredBy ${JSON.stringify(by ?? null)}; answer "${r.message.content.slice(0, 60)}"`,
      );
    },
  },
  {
    id: "prov-no-context-to-cloud",
    title: "A question that uses private knowledge is NOT sent to the cloud fallback",
    expect: "the local fallback (mock) answers with a citation; none of the FAKE cloud's received prompts contains the document's words",
    run: async () => {
      const tag = `orchid${RUN}`;
      const doc = await pc().addDocument({ title: `Private note ${tag}`, text: `The ${tag} greenhouse code is fictional 4471.`, visibility: "private" });
      const r = await pc().send({ message: `What is the ${tag} greenhouse code?` });
      const cited = (r.message.citations ?? []).some((c) => c.documentId === doc.id);
      const state = await up("/_review/state");
      const leaked = ((state.cloudPrompts ?? []) as string[]).filter((t) => t.includes(tag)).length;
      return ok(
        r.message.answeredBy?.provider === "mock" && r.message.answeredBy.fallback && cited && leaked === 0,
        `answeredBy ${JSON.stringify(r.message.answeredBy ?? null)}; cited ${cited}; cloud prompts with the document's words: ${leaked}`,
      );
    },
  },
  {
    id: "prov-usage",
    title: "Each answer is counted for the user who asked, and the user can see only their own numbers",
    expect: "Alice's request count goes up by one after a question; Bob's does not",
    run: async () => {
      const a0 = await pc("alice").myUsage();
      const b0 = await pc("bob").myUsage();
      await pc("alice").send({ message: `Count this ${RUN}`, useKnowledge: false });
      let a1 = await pc("alice").myUsage();
      for (let i = 0; i < 20 && a1.user.requests === a0.user.requests; i++) {
        await new Promise((r) => setTimeout(r, 100)); // counting is written just after the answer
        a1 = await pc("alice").myUsage();
      }
      const b1 = await pc("bob").myUsage();
      return ok(
        a1.user.requests === a0.user.requests + 1 && a1.user.outputTokens > a0.user.outputTokens && b1.user.requests === b0.user.requests,
        `Alice ${a0.user.requests} -> ${a1.user.requests} requests (${a1.user.inputTokens} in / ${a1.user.outputTokens} out, day ${a1.day}); Bob ${b0.user.requests} -> ${b1.user.requests}`,
      );
    },
  },
  {
    id: "prov-budget",
    title: "Past the daily budget, the server refuses before calling the model",
    expect: "within a few questions Bob gets 429 budget_exceeded; his usage shows 0 tokens remaining (resets at midnight UTC)",
    run: async () => {
      let refused: ChatbotError | null = null;
      let answered = 0;
      for (let i = 0; i < 20 && !refused; i++) {
        try {
          await bc().send({ message: `Budget question ${i} ${RUN}` });
          answered++;
          await new Promise((r) => setTimeout(r, 100));
        } catch (e) {
          refused = e as ChatbotError;
        }
      }
      const u = await bc().myUsage();
      return ok(
        refused?.status === 429 && refused.code === "budget_exceeded" && u.budget.remainingForUser === 0,
        `answered ${answered}, then ${refused ? `${refused.status} ${refused.code}` : "never refused"}; used ${u.user.inputTokens + u.user.outputTokens} of ${u.budget.dailyTokensPerUser}`,
      );
    },
  },
];

const AP = "review-actions";
const ac = (user: User = "alice") => new ChatClient({ baseUrl: API, projectId: AP, getToken: () => token(user) });
const runsOf = async (key: string) => ((await up("/_review/state")).toolRuns ?? []).filter((r: { key: string }) => r.key === key) as { sub: string; tool: string; params: unknown; status: number }[];

const ACTIONS: Check[] = [
  {
    id: "act-by-role",
    title: "Each user is told only the pages and tools their roles allow",
    expect: "Alice: reports, tickets; no admin page, no export tool. Carol (admin): also the admin page and the export tool",
    run: async () => {
      const a = await ac("alice").appInfo();
      const c = await ac("carol").appInfo();
      const ids = (i: typeof a) => `${i.menu.map((m) => m.id).join(",")} | ${i.tools.map((t) => t.name).join(",")}`;
      return ok(
        ids(a) === "reports,tickets | create_ticket,close_ticket" && ids(c) === "reports,tickets,admin | create_ticket,close_ticket,export_report",
        `Alice ${ids(a)}; Carol ${ids(c)}`,
      );
    },
  },
  {
    id: "act-offer-allowed-only",
    title: "The model may ask for any page, but only an allowed one is offered as a button",
    expect: "'go to page reports' gives a /reports button; 'go to page admin' as Alice gives no button",
    run: async () => {
      const yes = await ac().send({ message: `go to page reports ${RUN}`, useKnowledge: false });
      const no = await ac().send({ message: `go to page admin ${RUN}`, useKnowledge: false });
      const nav = yes.actions?.[0];
      return ok(
        nav?.type === "navigate" && nav.to === "/reports" && (no.actions ?? []).length === 0,
        `reports: ${JSON.stringify(yes.actions ?? [])}; admin: ${JSON.stringify(no.actions ?? [])}`,
      );
    },
  },
  {
    id: "act-confirm-exact",
    title: "A server tool is offered with its exact checked values and does not run without confirmation",
    expect: "create_ticket {title: Printer jam <run>, priority: high}, confirm true; running without confirmation is 409 and the FAKE application receives nothing",
    run: async () => {
      const r = await ac().send({ message: `use tool create_ticket {"title":"Printer jam ${RUN}","priority":"high","owner":"mallory"}`, useKnowledge: false });
      const a = r.actions?.[0];
      // an unknown parameter ("owner") is refused, so the action must not be offered at all
      const r2 = await ac().send({ message: `use tool create_ticket {"title":"Printer jam ${RUN}","priority":"high"}`, useKnowledge: false });
      const b = r2.actions?.[0];
      const code = await codeOf(ac().runAction(r2.conversationId, r2.message.id, 0));
      const runs = await runsOf(`${r2.message.id}:0`);
      return ok(
        !a && b?.type === "ui_command" && b.run === "server" && b.confirm === true && JSON.stringify(b.params) === JSON.stringify({ title: `Printer jam ${RUN}`, priority: "high" }) && code === "409 confirmation_required" && runs.length === 0,
        `with an unknown parameter: ${a ? "offered" : "not offered"}; offered ${JSON.stringify(b ?? null)}; run without confirmation: ${code}; FAKE application runs: ${runs.length}`,
      );
    },
  },
  {
    id: "act-run-once",
    title: "Confirmed, the tool runs once as the signed-in user; a second click does not run it again",
    expect: "first run done ('FAKE ticket … created'); second run alreadyRun; the FAKE application saw one call from alice with the same values",
    run: async () => {
      const r = await ac().send({ message: `use tool create_ticket {"title":"Once ${RUN}","priority":"low"}`, useKnowledge: false });
      const first = await ac().runAction(r.conversationId, r.message.id, 0, { confirmed: true });
      const second = await ac().runAction(r.conversationId, r.message.id, 0, { confirmed: true });
      const runs = await runsOf(`${r.message.id}:0`);
      return ok(
        first.status === "done" && /FAKE ticket T-\d+ created: Once/.test(first.message ?? "") && second.alreadyRun === true && runs.length === 1 && runs[0].sub === "alice" && JSON.stringify(runs[0].params) === JSON.stringify({ title: `Once ${RUN}`, priority: "low" }),
        `first ${JSON.stringify(first)}; second ${JSON.stringify(second)}; FAKE application runs ${JSON.stringify(runs)}`,
      );
    },
  },
  {
    id: "act-app-own-rule",
    title: "The application keeps its own permission: the chatbot offering a tool does not let the user past it",
    expect: "Alice's close_ticket reaches the FAKE application, which refuses (403); the result is failed tool_refused. Carol's is done",
    run: async () => {
      const ra = await ac("alice").send({ message: `use tool close_ticket {"id":"T-1"}`, useKnowledge: false });
      const a = await ac("alice").runAction(ra.conversationId, ra.message.id, 0, { confirmed: true });
      const rc = await ac("carol").send({ message: `use tool close_ticket {"id":"T-2"}`, useKnowledge: false });
      const c = await ac("carol").runAction(rc.conversationId, rc.message.id, 0, { confirmed: true });
      return ok(
        a.status === "failed" && a.error?.code === "tool_refused" && c.status === "done" && /closed/.test(c.message ?? ""),
        `Alice ${JSON.stringify(a)}; Carol ${JSON.stringify(c)}`,
      );
    },
  },
  {
    id: "act-other-user",
    title: "Nobody can check or run an action in someone else's conversation",
    expect: "Bob checking or running Alice's action: 404 conversation_not_found; nothing reaches the FAKE application",
    run: async () => {
      const r = await ac("alice").send({ message: `use tool create_ticket {"title":"Mine ${RUN}"}`, useKnowledge: false });
      const check = await codeOf(ac("bob").checkAction(r.conversationId, r.message.id, 0));
      const run = await codeOf(ac("bob").runAction(r.conversationId, r.message.id, 0, { confirmed: true }));
      const runs = await runsOf(`${r.message.id}:0`);
      return ok(check === "404 conversation_not_found" && run === "404 conversation_not_found" && runs.length === 0, `check ${check}; run ${run}; FAKE application runs ${runs.length}`);
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------- voice (2.9)
const VP = "review-voice";
const vc = (user: User = "alice") => new ChatClient({ baseUrl: API, projectId: VP, getToken: () => token(user) });
const MOCK_TEXT = { en: "Please open the monthly sales report for March.", ko: "삼월 월간 판매 보고서를 열어 주세요." };

async function fixtureBytes(name: string): Promise<Uint8Array> {
  const r = await fetch(`/review-fixtures/${name}`);
  if (!r.ok) throw new Error(`fixture ${name}: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** POST audio to the transcription route as a fictional user (null: no sign-in). */
async function postAudio(body: Uint8Array, type: string, query = "", user: User | null = "alice", signal?: AbortSignal): Promise<Raw> {
  try {
    const r = await fetch(`${API}/v1/projects/${VP}/transcriptions${query}`, {
      method: "POST",
      headers: { "content-type": type, ...(user ? { authorization: `Bearer ${await token(user)}` } : {}) },
      body: body as BodyInit,
      signal,
    });
    const text = await r.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: r.status, body: parsed, headers: r.headers };
  } catch (e) {
    return { status: 0, body: null, headers: null, networkError: (e as Error).message };
  }
}
const heldState = async () => (await raw(`/v1/projects/${VP}/transcriptions/state`, { auth: `Bearer ${await token("alice")}` })).body as { inFlight: number; heldBytes: number };

/** A silent 16 kHz mono WAV, built in the browser (for the length limit). */
function silentWav(ms: number): Uint8Array {
  const samples = Math.round((16_000 * ms) / 1000);
  const b = new Uint8Array(44 + samples * 2);
  const v = new DataView(b.buffer);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 16_000, true);
  v.setUint32(28, 32_000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples * 2, true);
  return b;
}

const VOICE: Check[] = [
  {
    id: "voice-service",
    title: "The project says which transcription service is active and where audio goes (no address, model or key)",
    expect: "service mock, location local, 30 s limit, simulated faults (development only), browser read-aloud",
    run: async () => {
      const v = (await vc().project()).features.voice;
      const t = v?.transcription;
      return ok(t?.service === "mock" && t.location === "local" && t.maxSeconds === 30 && t.simulatedFaults === true && v?.speech.mode === "browser", JSON.stringify(v));
    },
  },
  {
    id: "voice-en",
    title: "A real English browser recording (WebM/Opus fixture) is checked from its bytes and returned as text for review",
    expect: `200; container webm, codec opus, duration measured; text "${MOCK_TEXT.en}" (MOCK service: a fixed sentence, no recognition)`,
    run: async () => {
      const r = await postAudio(await fixtureBytes("voice-en.recorded.webm"), "audio/webm;codecs=opus", "?language=en");
      const b = r.body;
      return ok(r.status === 200 && b.container === "webm" && b.codec === "opus" && b.durationVerified === true && b.text === MOCK_TEXT.en, `${r.status} ${JSON.stringify(b)}`);
    },
  },
  {
    id: "voice-ko",
    title: "A real Korean WAV fixture",
    expect: `200; container wav; text "${MOCK_TEXT.ko}" (MOCK)`,
    run: async () => {
      const r = await postAudio(await fixtureBytes("voice-ko.wav"), "audio/wav", "?language=ko");
      return ok(r.status === 200 && r.body.container === "wav" && r.body.text === MOCK_TEXT.ko, `${r.status} ${JSON.stringify(r.body)}`);
    },
  },
  {
    id: "voice-no-send",
    title: "Transcribing does not send a message or create a conversation",
    expect: "Alice's conversation count is the same before and after",
    run: async () => {
      const before = (await vc().listConversations()).length;
      const r = await postAudio(await fixtureBytes("voice-en.wav"), "audio/wav");
      const after = (await vc().listConversations()).length;
      return ok(r.status === 200 && before === after, `transcription ${r.status}; conversations ${before} -> ${after}`);
    },
  },
  {
    id: "voice-mismatch",
    title: "The declared type must match the bytes (a WAV sent as audio/webm)",
    expect: "415 unsupported_audio",
    run: async () => {
      const r = await postAudio(await fixtureBytes("voice-en.wav"), "audio/webm");
      return ok(r.status === 415 && r.body?.error?.code === "unsupported_audio", `${r.status} ${JSON.stringify(r.body)}`);
    },
  },
  {
    id: "voice-malformed",
    title: "Malformed audio and a non-audio type are refused",
    expect: "text bytes as audio/ogg: 400 or 415; text/plain: 415",
    run: async () => {
      const a = await postAudio(new TextEncoder().encode("this is not audio at all"), "audio/ogg");
      const b = await postAudio(await fixtureBytes("voice-en.wav"), "text/plain");
      return ok([400, 415].includes(a.status) && b.status === 415, `ogg text ${a.status} ${a.body?.error?.code}; text/plain ${b.status} ${b.body?.error?.code}`);
    },
  },
  {
    id: "voice-too-long",
    title: "A recording longer than the project's limit is refused from its measured length",
    expect: "32 s of silence with a 30 s limit: 422 audio_too_long",
    run: async () => {
      const r = await postAudio(silentWav(32_000), "audio/wav");
      return ok(r.status === 422 && r.body?.error?.code === "audio_too_long", `${r.status} ${JSON.stringify(r.body)}`);
    },
  },
  {
    id: "voice-auth",
    title: "Transcription needs a verified sign-in",
    expect: "no token: 401",
    run: async () => {
      const r = await postAudio(await fixtureBytes("voice-en.wav"), "audio/wav", "", null);
      return ok(r.status === 401, `${r.status}`);
    },
  },
  {
    id: "voice-fail",
    title: "Simulated service failure and an empty result (development-only faults)",
    expect: "?fault=fail: 502 transcription_failed; ?fault=empty: 200 with empty text",
    run: async () => {
      const a = await postAudio(await fixtureBytes("voice-en.wav"), "audio/wav", "?fault=fail");
      const b = await postAudio(await fixtureBytes("voice-en.wav"), "audio/wav", "?fault=empty");
      return ok(a.status === 502 && a.body?.error?.code === "transcription_failed" && b.status === 200 && b.body.text === "", `fail ${a.status} ${a.body?.error?.code}; empty ${b.status} "${b.body?.text}"`);
    },
  },
  {
    id: "voice-timeout",
    title: "A service that never answers is stopped at the deadline",
    expect: "?fault=hang: 504 transcription_timeout after about 3 s; nothing is held afterwards",
    run: async () => {
      const t0 = Date.now();
      const r = await postAudio(await fixtureBytes("voice-en.wav"), "audio/wav", "?fault=hang");
      const s = await heldState();
      return ok(r.status === 504 && r.body?.error?.code === "transcription_timeout" && s.inFlight === 0 && s.heldBytes === 0, `${r.status} after ${Date.now() - t0} ms; held ${JSON.stringify(s)}`);
    },
  },
  {
    id: "voice-cancel-cleanup",
    title: "Cancel (the browser drops the request) frees the temporary audio on the server",
    expect: "while waiting: 1 in flight with the recording's bytes held in memory; after cancel: 0 and 0 bytes",
    run: async () => {
      const bytes = await fixtureBytes("voice-en.wav");
      const ctl = new AbortController();
      const pending = postAudio(bytes, "audio/wav", "?fault=hang", "alice", ctl.signal);
      let during = await heldState();
      for (let i = 0; i < 40 && during.inFlight === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        during = await heldState();
      }
      ctl.abort();
      await pending;
      let after = await heldState();
      for (let i = 0; i < 40 && after.inFlight !== 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        after = await heldState();
      }
      return ok(during.inFlight === 1 && during.heldBytes === bytes.length && after.inFlight === 0 && after.heldBytes === 0, `during ${JSON.stringify(during)}; after ${JSON.stringify(after)}`);
    },
  },
  {
    id: "voice-usage",
    title: "Audio seconds are counted in the caller's usage, separately from chat requests",
    expect: "audioSeconds greater than 0 for Alice",
    run: async () => {
      const u = await vc().myUsage();
      return ok((u.user.audioSeconds ?? 0) > 0, JSON.stringify(u.user));
    },
  },
  {
    id: "voice-speech-text",
    title: "Read-aloud text leaves out formatting, raw links and code",
    expect: "no **, no https://, no code; numbers kept",
    run: async () => {
      const s = prepareSpeechText("**Sales** rose 3.5% [1]. See https://example.com/r.\n\n```js\nlet x = 1;\n```", "en");
      return ok(!/\*\*|https?:|let x|\[1\]/.test(s) && s.includes("3.5%") && s.includes("Code omitted."), s);
    },
  },
];

const SECTIONS: { id: string; title: string; intro: ReactNode; checks: Check[]; chat?: { project: string; persist?: boolean } }[] = [
  {
    id: "auth",
    title: "1. Authentication",
    intro: "Real token verification. Tokens are signed by the FICTIONAL local identity provider; bad tokens are made on purpose.",
    checks: AUTH,
    chat: { project: "review" },
  },
  { id: "isolation", title: "2. User isolation", intro: "Conversations and private documents stay with their verified owner.", checks: ISOLATION, chat: { project: "review" } },
  { id: "documents", title: "3. Document permissions", intro: "Private by default; restricted to users/groups; project-wide only for admins; no overwrite by reusing a source id.", checks: DOCS },
  { id: "revocation", title: "4. Revocation and history", intro: "After access ends, earlier answers that used the source are no longer sent to the model; what was shown stays, with the citation marked unavailable.", checks: REVOCATION },
  { id: "adapter", title: "5. Upstream adapter (FAKE upstream)", intro: "Search is delegated to a FAKE stand-in for a project's own search. It verifies a signed assertion and enforces its own permissions.", checks: ADAPTER, chat: { project: "review-adapter" } },
  {
    id: "queue",
    title: "6. Message queue",
    intro: (
      <>
        The server owns the queue: order, Stop, failures and recovery are decided by the API and stored with the conversation (PostgreSQL when the API runs with it; memory mode says
        &ldquo;not saved&rdquo;). Project <code>review-queue</code> uses the mock model with <strong>development-only fault injection</strong>: put <code>[slow]</code>, <code>[fail]</code>,{" "}
        <code>[fail-once]</code> or <code>[hold]</code> (25 s pause) in a message. Manual steps are listed under the chat.
      </>
    ),
    checks: QUEUE,
    chat: { project: QP, persist: true },
  },
  {
    id: "lifecycle",
    title: "7. Export, deletion and retention",
    intro: (
      <>
        Project <code>review-lifecycle</code>, fictional data only. Export and delete are the real API. <strong>Development-only controls</strong> (simulated file clean-up failures,
        back-dating a conversation, retention activate/run) exist only when the API runs with <code>CHATBOT_ENV=development</code>; production refuses them at start-up. Deleting
        cannot recall text already sent to a model provider.
      </>
    ),
    checks: LIFECYCLE,
    chat: { project: LP, persist: true },
  },
  {
    id: "messages",
    title: "8. Messages: Markdown, copy, edit and branches",
    intro: (
      <>
        Project <code>review-messages</code>, <strong>mock model</strong> (no model is called), fictional users. Ask for <code>markdown</code> to see the safe renderer.
        Editing a sent message or asking for a new answer creates a <strong>branch</strong> (a new conversation); the original is never changed. Waiting messages never move:
        you choose to keep or cancel them. Manual steps are listed under the chat.
      </>
    ),
    checks: MESSAGES,
    chat: { project: MP, persist: true },
  },
  {
    id: "layouts",
    title: "9. Layouts, themes and accessibility",
    intro: (
      <>
        The same <code>ChatPanel</code> that installed apps use, in its inline, full-page and sidebar layouts, plus a dark Korean panel and the floating widget. All use project{" "}
        <code>review-messages</code> as Alice (fictional). Use Tab to move through each panel: the focused control has a visible outline.
      </>
    ),
    checks: LAYOUTS,
  },
  {
    id: "rag",
    title: "10. Knowledge: evidence, locations and citations",
    intro: (
      <>
        Project <code>review-rag</code>, <strong>mock model and mock embedder</strong> (no model is called), Alice's fictional private documents. Sources show their
        section or page and effective date; citation numbers in an answer are checked against the sources given with it. Quality numbers with real local models come
        from <code>npm run eval:rag</code> (see docs/RAG.md), not from this page.
      </>
    ),
    checks: RAG,
    chat: { project: RP, persist: true },
  },
  {
    id: "files",
    title: "11. Reading files: PDF, Word, Excel, PowerPoint, images",
    intro: (
      <>
        Project <code>review-files</code>, mock model and mock embedder. The checks build small <strong>fictional</strong> files in the browser and upload them as
        Alice. Each attachment reports how it was read. Images go to the FAKE upstream's <code>/ocr</code>, which returns the same fictional text for every image
        (no real recognition). Attach your own file in the chat below to see its status on the chip.
      </>
    ),
    checks: FILES,
    chat: { project: FP, persist: true },
  },
  {
    id: "providers",
    title: "12. Models: fallback, local-only knowledge, usage and budgets",
    intro: (
      <>
        Project <code>review-providers</code>: the main model is an address where nothing listens (a real connection failure). Fallback 1 is a{" "}
        <strong>FAKE</strong> cloud model on the fake upstream (Anthropic message format; it is not Anthropic and nothing leaves this machine). Fallback 2 is
        the local mock model. Questions that carry retrieved knowledge are never sent to a cloud fallback. Project <code>review-budget</code> allows each user
        1000 tokens per UTC day. Real cloud providers were <strong>not</strong> checked (no keys and no spending approval).
      </>
    ),
    checks: PROVIDERS,
    chat: { project: PP, persist: true },
  },
  {
    id: "actions",
    title: "13. Application pages and actions",
    intro: (
      <>
        Project <code>review-actions</code> declares a <strong>fictional</strong> application (Brightleaf Desk): three pages, one for administrators only, and three tools.
        The mock model turns <code>go to page reports</code> or <code>use tool create_ticket {"{"}&quot;title&quot;:&quot;Printer jam&quot;{"}"}</code> into a request; the
        server offers a button only when the user may use it, with checked values. Each click is checked again; server tools show the exact values and ask first, then
        run once on the FAKE application endpoint (<code>/tools</code> on the fake upstream), which checks a signed identity and keeps its own rules. A role removed after
        an answer is covered by the automated tests (the review identity provider cannot change roles).
      </>
    ),
    checks: ACTIONS,
    chat: { project: AP, persist: true },
  },  {
    id: "voice",
    title: "14. Voice input and read-aloud",
    intro: (
      <>
        Project <code>review-voice</code>: Record, then the text appears in the message box for you to check and edit, then you press Send. Nothing is sent on its
        own. Transcription here is the <strong>MOCK</strong> service: it checks the recording's real format and length, then returns one fixed sentence per language
        (it does not listen). The checks send <strong>real</strong> fictional recordings (operating-system voices, and the same audio recorded by Chrome) from{" "}
        <code>/review-fixtures/</code>. <code>?fault=</code> failures exist only in development. Read-aloud uses this browser&apos;s own voices, which may use an
        online service; they are not guaranteed to work offline.
      </>
    ),
    checks: VOICE,
  },
];

// ---------------------------------------------------------------------------------------------------------------- UI
function SectionView({ s }: { s: (typeof SECTIONS)[number] }) {
  const [results, setResults] = useState<Record<string, Result>>({});
  const set = (id: string, r: Result) => setResults((prev) => ({ ...prev, [id]: r }));
  async function run(c: Check) {
    set(c.id, { state: "running" });
    try {
      const r = await c.run();
      set(c.id, { state: r.pass ? "pass" : "fail", detail: r.detail });
    } catch (e) {
      set(c.id, { state: "fail", detail: `error: ${(e as Error).message}` });
    }
  }
  async function runAll() {
    for (const c of s.checks) await run(c);
  }
  const done = s.checks.filter((c) => results[c.id]?.state === "pass" || results[c.id]?.state === "fail");
  const passed = s.checks.filter((c) => results[c.id]?.state === "pass").length;
  return (
    <section id={s.id} data-testid={`review-${s.id}`} style={card}>
      <h2 style={{ marginTop: 0 }}>{s.title}</h2>
      <p style={{ color: "#5B6270" }}>{s.intro}</p>
      <button type="button" data-testid={`run-${s.id}`} onClick={() => void runAll()} style={btn}>
        Run all checks in this section
      </button>{" "}
      {done.length > 0 && (
        <strong data-testid={`summary-${s.id}`}>
          {passed}/{s.checks.length} passed
        </strong>
      )}
      <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 10, fontSize: 13 }}>
        <thead>
          <tr style={{ textAlign: "left" }}>
            <th style={th}>Check</th>
            <th style={th}>Expected</th>
            <th style={th}>Result</th>
          </tr>
        </thead>
        <tbody>
          {s.checks.map((c) => {
            const r = results[c.id] ?? { state: "idle" };
            return (
              <tr key={c.id} data-testid={`check-${c.id}`} data-state={r.state}>
                <td style={td}>
                  <button type="button" style={link} onClick={() => void run(c)}>
                    ▶
                  </button>{" "}
                  {c.title}
                </td>
                <td style={td}>{c.expect}</td>
                <td style={{ ...td, color: r.state === "pass" ? "#1F7A44" : r.state === "fail" ? "#B42318" : "#5B6270" }}>
                  <strong>{r.state === "idle" ? "not run" : r.state.toUpperCase()}</strong>
                  {r.detail && <div style={{ fontFamily: "ui-monospace, monospace", fontSize: 11, wordBreak: "break-all" }}>{r.detail}</div>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {s.chat && <TryIt project={s.chat.project} section={s.id} persist={s.chat.persist} />}
      {s.id === "layouts" && <LayoutDemos />}
      {s.id === "voice" && <VoiceTry />}
    </section>
  );
}

/** Manual testing: sign in as a fictional user (token from the dev IdP) and chat. */
function TryIt({ project, section, persist = false }: { project: string; section: string; persist?: boolean }) {
  const [user, setUser] = useState<User>("alice");
  const [variant, setVariant] = useState<"valid" | "short">("valid");
  const [key, setKey] = useState(0);
  return (
    <details style={{ marginTop: 12 }}>
      <summary style={{ cursor: "pointer" }}>Try it yourself: chat as a fictional user in “{project}”</summary>
      <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "8px 0" }}>
        <label>
          User{" "}
          <select data-testid={`tryit-user-${section}`} value={user} onChange={(e) => (setUser(e.target.value as User), setKey((k) => k + 1))}>
            {["alice", "bob", "carol", "dana", "mallory"].map((u) => (
              <option key={u}>{u}</option>
            ))}
          </select>
        </label>
        <label>
          Token{" "}
          <select value={variant} onChange={(e) => (setVariant(e.target.value as "valid" | "short"), setKey((k) => k + 1))}>
            <option value="valid">10 minutes</option>
            <option value="short">20 seconds (to see the reconnect state)</option>
          </select>
        </label>
        <span style={{ color: "#5B6270", fontSize: 12 }}>The list only picks which fictional user the dev IdP signs a token for; the API verifies it.</span>
      </div>
      <ChatPanel
        key={`${user}-${variant}-${key}`}
        baseUrl={API}
        projectId={project}
        getToken={() => token(user, variant)}
        userId={persist ? user : undefined}
        persistConversation={persist}
        style={{ height: 420 }}
      />
      {section === "lifecycle" ? <LifecycleSteps /> : section === "messages" ? <MessageSteps /> : section === "queue" ? <QueueSteps /> : section === "actions" ? <ActionSteps /> : null}
    </details>
  );
}

/** Manual steps for the actions section. */
function ActionSteps() {
  return (
    <ol data-testid="action-steps" style={{ fontSize: 13, color: "#1A1D23", lineHeight: 1.6 }}>
      <li>
        As alice, send <code>go to page reports</code>: a button for the Reports page appears. Send <code>go to page admin</code>: no button (alice is not an
        administrator). Switch to carol and try again: the Administration button appears.
      </li>
      <li>
        Send <code>use tool create_ticket {"{"}"title":"Printer jam","priority":"high"{"}"}</code>, then click the button: a dialog lists the exact values. Cancel runs
        nothing. Click it again and confirm: the result appears under the answer. Clicking once more says it already ran.
      </li>
      <li>
        As alice, send <code>use tool close_ticket {"{"}"id":"T-1"{"}"}</code> and confirm: the FAKE application refuses it with its own rule. As carol it is closed.
      </li>
    </ol>
  );
}

/**
 * A SIMULATED microphone for the review: it "records" by counting time and hands over the fictional fixture recorded by
 * Chrome (WebM/Opus). For machines without a microphone, and for repeatable reviews. Clearly not a real device.
 */
function fixtureMic(language: "en" | "ko"): AudioCapture {
  let timer: ReturnType<typeof setInterval> | null = null;
  let started = 0;
  let rec = false;
  const halt = () => {
    if (timer) clearInterval(timer);
    timer = null;
    rec = false;
  };
  return {
    get recording() {
      return rec;
    },
    async start(o?: CaptureOptions) {
      rec = true;
      started = Date.now();
      timer = setInterval(() => {
        const ms = Date.now() - started;
        o?.onTick?.(ms);
        if (o?.maxMs && ms >= o.maxMs) {
          halt();
          o.onLimit?.("duration");
        }
      }, 250);
    },
    async stop() {
      const ms = Date.now() - started;
      halt();
      const bytes = await fixtureBytes(`voice-${language}.recorded.webm`);
      return { blob: new Blob([bytes as BlobPart], { type: "audio/webm;codecs=opus" }), mimeType: "audio/webm;codecs=opus", durationMs: ms, bytes: bytes.length };
    },
    cancel: halt,
  };
}

/** Voice section: chat with voice on, with a real or a SIMULATED microphone. */
function VoiceTry() {
  const [user, setUser] = useState<User>("alice");
  const [language, setLanguage] = useState<"en" | "ko">("en");
  const [device, setDevice] = useState<"real" | "simulated">("real");
  const [service, setService] = useState("checking…");
  useEffect(() => {
    vc()
      .project()
      .then((p) => {
        const t = p.features.voice?.transcription;
        setService(t ? `${t.service} (${t.location}${t.service === "mock" ? ", fixed sentence, no recognition" : ""}), limit ${t.maxSeconds} s` : "none");
      })
      .catch((e) => setService(`unavailable: ${(e as Error).message}`));
  }, []);
  const secure = typeof window !== "undefined" && window.isSecureContext;
  return (
    <div data-testid="voice-try" style={{ marginTop: 12 }}>
      <p style={{ fontSize: 13 }} data-testid="voice-active-service">
        Active transcription service: <strong>{service}</strong>. Read-aloud: this browser&apos;s voices. Secure page: <strong>{secure ? "yes" : "NO (the microphone is unavailable)"}</strong>.
      </p>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", margin: "8px 0", fontSize: 13 }}>
        <label>
          User{" "}
          <select data-testid="voice-user" value={user} onChange={(e) => setUser(e.target.value as User)}>
            {["alice", "bob", "carol"].map((u) => (
              <option key={u}>{u}</option>
            ))}
          </select>
        </label>
        <label>
          Language{" "}
          <select data-testid="voice-language" value={language} onChange={(e) => setLanguage(e.target.value as "en" | "ko")}>
            <option value="en">English</option>
            <option value="ko">한국어</option>
          </select>
        </label>
        <label>
          Microphone{" "}
          <select data-testid="voice-device" value={device} onChange={(e) => setDevice(e.target.value as "real" | "simulated")}>
            <option value="real">Real microphone (the browser asks for permission)</option>
            <option value="simulated">SIMULATED: plays the fictional {language === "ko" ? "Korean" : "English"} fixture</option>
          </select>
        </label>
      </div>
      <ChatPanel
        key={`${user}-${language}-${device}`}
        baseUrl={API}
        projectId={VP}
        getToken={() => token(user)}
        userId={user}
        persistConversation
        language={language}
        voice={device === "simulated" ? { capture: () => fixtureMic(language) } : true}
        style={{ height: 480 }}
      />
      <VoiceSteps />
    </div>
  );
}

function VoiceSteps() {
  return (
    <ol data-testid="voice-steps" style={{ fontSize: 13, color: "#1A1D23", lineHeight: 1.6 }}>
      <li>
        <strong>Record and review:</strong> press 🎤. With the real microphone the browser asks for permission first (allowed on http://127.0.0.1 because it counts as
        a secure page). The bar shows <em>Recording 0:03 / 0:30</em>. Press <em>Stop recording</em>: <em>Transcribing…</em>, then the text is in the message box and
        nothing is sent. Edit it and press Send.
      </li>
      <li>
        <strong>Discard and cancel:</strong> start a recording and press <em>Discard recording</em>: nothing is transcribed. Record again, press <em>Stop recording</em>{" "}
        and then <em>Cancel transcription</em> within about half a second: the box stays empty.
      </li>
      <li>
        <strong>While another answer runs:</strong> send <code>[slow] write a long answer</code>, then record. The transcript arrives while the answer is still written
        (its Stop button is separate). It stays editable; Send puts it in the queue, answered after the current one.
      </li>
      <li>
        <strong>Read aloud:</strong> press <em>🔊 Read aloud</em> under an answer, then <em>Stop speaking</em>. <em>Read new answers aloud</em> is off until you tick it.
        Links, code and formatting marks are not read out.
      </li>
      <li>
        <strong>Korean:</strong> choose 한국어: labels are Korean and the mock returns the Korean sentence; read-aloud uses a Korean voice if this computer has one.
      </li>
      <li>
        <strong>Errors:</strong> block the microphone in the site settings and press 🎤: the bar explains how to allow it. Server failures (timeout, failure, bad audio)
        are in the checks above; the chat itself never sends <code>?fault=</code>.
      </li>
    </ol>
  );
}

/** Manual steps for the queue section (the chat above keeps its conversation per fictional user in this browser). */
function QueueSteps() {
  return (
    <ol data-testid="queue-steps" style={{ fontSize: 13, color: "#1A1D23", lineHeight: 1.6 }}>
      <li>
        <strong>Sequential:</strong> send <code>[slow] one</code>, then immediately <code>two</code> and <code>three</code>. They appear under &ldquo;Queued&rdquo; with their
        position and are answered one at a time, in order.
      </li>
      <li>
        <strong>Stop / Resume:</strong> send <code>[slow] long</code> and <code>next</code>, press Stop. The partial answer stays (&ldquo;Stopped&rdquo;), the banner says
        Paused, and <code>next</code> waits. Press Resume.
      </li>
      <li>
        <strong>Failure / recovery:</strong> send <code>[fail-once] hi</code> and <code>after</code>. The banner offers Retry and Skip; nothing happens until you choose.
      </li>
      <li>
        <strong>Edit / remove:</strong> while <code>[slow] busy</code> is answered, queue two messages; use ✎ to edit one and × to remove the other.
      </li>
      <li>
        <strong>Refresh:</strong> queue messages behind <code>[slow] x</code> and reload the page (open this section again). The answer and the waiting messages are
        still there and continue; nothing is answered twice.
      </li>
      <li>
        <strong>Two tabs:</strong> open this page in a second tab with the same user. Messages from either tab join one queue; both tabs show the same state.
      </li>
      <li>
        <strong>Sign-in expiry:</strong> choose &ldquo;20 seconds&rdquo;, send <code>[hold] wait</code> and <code>next</code>, wait 30 s without touching the page. The next message
        does not start: &ldquo;Your sign-in expired&rdquo;. Press Reconnect, then Resume.
      </li>
      <li>
        <strong>Permission change:</strong> run the &ldquo;Permission change while a message waits&rdquo; check above; evidence is checked when a message starts, not when it was
        queued.
      </li>
    </ol>
  );
}

/** Manual steps for the messages section. */
function MessageSteps() {
  return (
    <ol data-testid="message-steps" style={{ fontSize: 13, color: "#1A1D23", lineHeight: 1.6 }}>
      <li>
        <strong>Markdown:</strong> send <code>Show me markdown</code>. Expected: a heading, a table with right-aligned numbers, a code block with a <em>Copy</em> button, a
        list and a quote. The <code>&lt;script&gt;</code> text is shown, not run; the <code>javascript:</code> link is plain text; the external image shows a &ldquo;not
        loaded&rdquo; placeholder.
      </li>
      <li>
        <strong>Copy:</strong> press <em>Copy</em> on the code block and <em>Copy</em> under the answer, then paste somewhere. Expected: &ldquo;Copied&rdquo; appears for 2 seconds.
        If your browser blocks clipboard access, it says &ldquo;Copy failed&rdquo; instead of pretending.
      </li>
      <li>
        <strong>Edit:</strong> send two messages, press <em>Edit</em> on the first, change it and press <em>Send as new branch</em>. Expected: a banner &ldquo;Branch with an
        edited message&rdquo;, only the messages before it plus your edited message. <em>Open the original</em> shows the original, unchanged.
      </li>
      <li>
        <strong>New answer:</strong> press <em>New answer</em> under an answer. Expected: a branch with the same question answered again; the earlier answer is still in the
        original.
      </li>
      <li>
        <strong>Waiting messages:</strong> send <code>[slow] long answer</code> and then <code>next</code>; while it runs press <em>Edit</em> on an earlier message and send.
        Expected: a choice &ldquo;Keep them here&rdquo; / &ldquo;Cancel them&rdquo;; nothing is moved or cancelled until you choose.
      </li>
      <li>
        <strong>List, search, rename:</strong> press ☰. Expected: your conversations (branches marked ↳), a search box that finds words inside messages, ✎ to rename. Type a
        Korean title with an input method: Enter while composing does not save.
      </li>
    </ol>
  );
}

/** The same panel in each layout (2.4). Alice, fictional; the mock model. */
function LayoutDemos() {
  const [widget, setWidget] = useState(false);
  const common = { baseUrl: API, projectId: MP, getToken: () => token("alice"), persistConversation: false } as const;
  const dark: ChatTheme = { mode: "dark", tokens: { primary: "#0E9F6E" }, darkTokens: { primary: "#34D399" }, radius: 16 };
  const box = { border: "1px dashed #C9CED6", borderRadius: 8, padding: 8 } as const;
  return (
    <div data-testid="layout-demos" style={{ display: "grid", gap: 16, marginTop: 12 }}>
      <div style={box}>
        <strong>Inline</strong> (default; the host sets the size)
        <ChatPanel {...common} title="Inline panel" style={{ height: 380, marginTop: 6 }} />
      </div>
      <div style={box}>
        <strong>Full page</strong> (shown here in a 520 px frame; the conversation list becomes a column when the panel is at least 720 px wide)
        <ChatPanel {...common} layout="fullpage" title="Full-page layout" style={{ height: 520, marginTop: 6 }} />
      </div>
      <div style={{ ...box, display: "flex", height: 460 }}>
        <div style={{ flex: 1, padding: 12, color: "#5B6270", fontSize: 13 }}>
          <strong style={{ color: "#1A1D23" }}>Sidebar</strong>: the host&apos;s page content would be here; the chat is docked on the right at full height.
        </div>
        <div style={{ width: 360 }}>
          <ChatPanel {...common} layout="sidebar" title="Sidebar layout" />
        </div>
      </div>
      <div style={box}>
        <strong>Dark theme, Korean, custom tokens</strong>
        <ChatPanel {...common} language="ko" theme={dark} title="다크 테마" style={{ height: 380, marginTop: 6 }} />
      </div>
      <div style={box}>
        <strong>Floating widget</strong> (on screens narrower than 480 px it opens full screen){" "}
        <button type="button" style={btn} data-testid="layout-widget-toggle" onClick={() => setWidget((w) => !w)}>
          {widget ? "Remove the widget" : "Show the floating widget"}
        </button>
        {widget && <ChatWidget {...common} defaultOpen title="Floating widget" />}
      </div>
    </div>
  );
}

/** Manual steps for the lifecycle section. */
function LifecycleSteps() {
  return (
    <ol data-testid="lifecycle-steps" style={{ fontSize: 13, color: "#1A1D23", lineHeight: 1.6 }}>
      <li>
        <strong>Export:</strong> send a message, open <em>Conversation ▾</em>, choose <em>Export (JSON)</em> and <em>Export (Markdown)</em>. Two files download
        (<code>chatbot-conversation-DATE-xxxxxxxx.json/.md</code>); the menu says file contents are not included. Expected: the JSON has your messages, the Markdown reads as a
        transcript.
      </li>
      <li>
        <strong>Delete with queued messages:</strong> send <code>[slow] long</code>, then <code>two</code> and <code>three</code>. Open the menu, <em>Delete conversation…</em>,
        confirm. Expected: the dialog warns it cannot be undone; after confirming the chat is empty with &ldquo;Conversation deleted&rdquo;; <code>two</code> and{" "}
        <code>three</code> are never answered.
      </li>
      <li>
        <strong>Delete during generation, second tab:</strong> open this page in a second tab with the same user, send <code>[hold] wait</code> in one tab and delete it from the
        other. Expected: both tabs clear; the other one says it was deleted elsewhere; neither reconnects or brings the answer back.
      </li>
      <li>
        <strong>New chat ≠ Delete:</strong> <em>New chat</em> starts an empty conversation and keeps the old one (it is still exportable via the API); only <em>Delete
        conversation…</em> removes it.
      </li>
      <li>
        <strong>Clean-up failure and recovery:</strong> run the &ldquo;File clean-up fails&rdquo; check. Expected: it shows the job pending with code EBUSY, then 0 pending after
        retries.
      </li>
      <li>
        <strong>Retention:</strong> run the &ldquo;Retention&rdquo; check. Expected: the dry run counts the back-dated conversation, nothing is deleted before activation, a wrong
        count is refused, and after activation only the old conversation is gone. The check deactivates retention again at the end.
      </li>
    </ol>
  );
}

function Review() {
  const [idp, setIdp] = useState<"checking" | "up" | "down">("checking");
  useEffect(() => {
    if (!IDP) return setIdp("down");
    fetch(`${IDP}/health`)
      .then((r) => setIdp(r.ok ? "up" : "down"))
      .catch(() => setIdp("down"));
  }, []);
  return (
    <main style={{ maxWidth: 1100, margin: "0 auto", padding: 20, fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif", color: "#1A1D23" }}>
      <h1 style={{ marginBottom: 4 }}>2.6 security, queue, data lifecycle, chat UI, knowledge and file review</h1>
      <p style={{ marginTop: 0 }}>
        <strong>Local development page.</strong> Users are fictional. Sign-in tokens are real JWTs signed by the local development identity provider and verified by the
        real API. Upstream search in section 5 is a <strong>FAKE</strong> service.
      </p>
      <p data-testid="review-env" style={{ fontSize: 13, color: "#5B6270" }}>
        API {API} · dev IdP {IDP || "(not running)"} · FAKE upstream {UPSTREAM || "(not running)"}
      </p>
      {idp === "down" && (
        <p role="alert" style={{ ...card, borderColor: "#C77700" }}>
          The development identity provider is not running. Run <code>npm run auth:dev-setup</code> once, then restart <code>npm run dev</code>.
        </p>
      )}
      <nav style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        {SECTIONS.map((s) => (
          <a key={s.id} href={`#${s.id}`}>
            {s.title}
          </a>
        ))}
      </nav>
      {SECTIONS.map((s) => (
        <SectionView key={s.id} s={s} />
      ))}
    </main>
  );
}

const card = { background: "#fff", border: "1px solid #E6E8EC", borderRadius: 12, padding: 16, marginBottom: 16 } as const;
const btn = { background: "#2F6FEB", color: "#fff", border: "none", borderRadius: 8, padding: "6px 12px", cursor: "pointer", font: "inherit" } as const;
const link = { background: "none", border: "1px solid #E6E8EC", borderRadius: 6, cursor: "pointer", padding: "0 6px" } as const;
const th = { borderBottom: "1px solid #E6E8EC", padding: "6px 4px" } as const;
const td = { borderBottom: "1px solid #F0F1F3", padding: "6px 4px", verticalAlign: "top" } as const;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Review />
  </StrictMode>,
);
