/**
 * Local security review page (development only). Five sections: #auth, #isolation, #documents, #revocation, #adapter.
 *
 * Every check calls the REAL chatbot API. Identities are FICTIONAL users whose tokens are signed by the local
 * development identity provider (scripts/dev-idp.mjs, keys from `npm run auth:dev-setup`). Choosing a user here does
 * not grant anything by itself: the API verifies each token (issuer, audience, algorithm, expiry, key id).
 */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ChatClient, ChatbotError } from "@triple-h/chatbot/client";
import { ChatPanel } from "@triple-h/chatbot/react";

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
      const hits = (await as("bob").search(`${word} budget`)).length;
      const open = await statusOf(as("bob").openDocument(doc.id));
      const answer = await as("bob").send({ message: `What is the ${word} budget?` });
      const cited = (answer.message.citations ?? []).some((c) => c.documentId === doc.id);
      return ok(doc.visibility === "private" && !listed && hits === 0 && open === 404 && !cited, `visibility=${doc.visibility}; listed=${listed}; hits=${hits}; open=${open}; cited=${cited}`);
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
      const before = (await as("bob").search(`${word} code`)).length;
      await as("alice").deleteDocument(d.id);
      const after = (await as("bob").search(`${word} code`)).length;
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

const SECTIONS: { id: string; title: string; intro: ReactNode; checks: Check[]; chat?: { project: string } }[] = [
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
      {s.chat && <TryIt project={s.chat.project} section={s.id} />}
    </section>
  );
}

/** Manual testing: sign in as a fictional user (token from the dev IdP) and chat. */
function TryIt({ project, section }: { project: string; section: string }) {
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
        persistConversation={false}
        style={{ height: 420 }}
      />
    </details>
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
      <h1 style={{ marginBottom: 4 }}>2.1 security review</h1>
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
