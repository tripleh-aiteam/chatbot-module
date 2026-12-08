/**
 * History protection after access changes. A deterministic provider QUOTES its context into the answer (as a real
 * model may), so the stored answer itself carries the document's marker. After revocation or deletion, the next
 * model call must not receive that answer, while the stored conversation stays as it was.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { ChatProvider, ProviderInput } from "../src/providers/index.js";
import { WITHHELD_ANSWER } from "../src/history.js";
import { USERS, bearer, makeKey, secureProject, signToken } from "./auth-helpers.js";
import { streamChat, testApp } from "./helpers.js";

const MARKER = "SHARED-THEN-REVOKED-5521";
const tokens: Record<string, Record<string, string>> = {};

beforeAll(async () => {
  const key = await makeKey("hist-1");
  process.env.TEST_HIST_PUBKEY = key.spki;
  for (const [name, u] of Object.entries(USERS)) tokens[name] = bearer(await signToken({ key, ...u }));
});

/** Answers by quoting every snippet it was given; records every model-bound payload. */
function quotingProvider() {
  const seen: Omit<ProviderInput, "project">[] = [];
  const provider: ChatProvider = {
    kind: "quoting",
    async *stream(input) {
      const { project: _p, ...payload } = input;
      seen.push(structuredClone(payload));
      yield { type: "text", delta: input.citations.length ? `From the sources: ${input.citations.map((c) => c.snippet).join(" | ")}` : "No sources." };
    },
  };
  return { provider, seen, last: () => JSON.stringify(seen.at(-1)) };
}

async function scenario() {
  const q = quotingProvider();
  const { app, storage } = await testApp({ projects: [secureProject("TEST_HIST_PUBKEY")], providerFor: () => q.provider });
  const doc = (
    await app.inject({ method: "POST", url: "/v1/projects/secure/documents", headers: tokens.alice, payload: { sourceId: "budget", title: "Budget memo", text: `Budget memo. The reserve code is ${MARKER}.` } })
  ).json();
  await app.inject({ method: "PATCH", url: `/v1/projects/secure/documents/${doc.id}/access`, headers: tokens.alice, payload: { visibility: "restricted", users: ["bob"] } });
  // Bob asks; the answer quotes the shared memo (positive control: the marker really reaches the model and the answer)
  const first = await streamChat(app, "secure", { message: "What does the budget memo say?" }, tokens.bob);
  const conversationId = (first.events[0].data as { conversationId: string }).conversationId;
  expect(first.text).toContain(MARKER);
  expect(q.last()).toContain(MARKER);
  return { app, storage, q, doc, conversationId };
}

describe("history after access changes", () => {
  it("keeps a still-accessible earlier answer in model history", async () => {
    const s = await scenario();
    await streamChat(s.app, "secure", { message: "Thanks. Anything about holidays?", conversationId: s.conversationId, useKnowledge: false }, tokens.bob);
    const payload = s.q.seen.at(-1)!;
    expect(payload.history.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(payload.history)).toContain(MARKER);
  });

  it("after revocation the earlier answer is withheld from every later model call", async () => {
    const s = await scenario();
    await s.app.inject({ method: "PATCH", url: `/v1/projects/secure/documents/${s.doc.id}/access`, headers: tokens.alice, payload: { visibility: "private" } });
    const next = await streamChat(s.app, "secure", { message: "Remind me what the memo said?", conversationId: s.conversationId }, tokens.bob);
    const payload = s.q.seen.at(-1)!;
    expect(JSON.stringify(payload)).not.toContain(MARKER); // prompt, history, citations, everything
    expect(payload.history.find((m) => m.role === "assistant")?.content).toBe(WITHHELD_ANSWER);
    expect(payload.citations).toEqual([]);
    expect(next.text).not.toContain(MARKER);

    // the stored conversation is not rewritten (what was shown stays shown), but its citation snippet is no longer served
    const msgs = (await s.app.inject({ url: `/v1/projects/secure/conversations/${s.conversationId}/messages`, headers: tokens.bob })).json().messages;
    expect(msgs[1].content).toContain(MARKER);
    expect(msgs[1].citations[0]).toMatchObject({ available: false, snippet: "" });
    // and opening the source is refused
    expect((await s.app.inject({ url: `/v1/projects/secure/documents/${s.doc.id}`, headers: tokens.bob })).statusCode).toBe(404);
  });

  it("after deletion the earlier answer is withheld as well", async () => {
    const s = await scenario();
    expect((await s.app.inject({ method: "DELETE", url: `/v1/projects/secure/documents/${s.doc.id}`, headers: tokens.alice })).statusCode).toBe(204);
    await streamChat(s.app, "secure", { message: "And now?", conversationId: s.conversationId }, tokens.bob);
    expect(s.q.last()).not.toContain(MARKER);
  });

  it("answers stored without provenance (before 2.1) are withheld from model input", async () => {
    const s = await scenario();
    const [, answer] = await s.storage.conversations.listMessages(s.conversationId);
    await s.storage.conversations.updateMessage(answer.id, { provenance: "unknown", sourceRefs: [] });
    await streamChat(s.app, "secure", { message: "Next", conversationId: s.conversationId, useKnowledge: false }, tokens.bob);
    expect(s.q.last()).not.toContain(MARKER);
    expect(s.q.seen.at(-1)!.history.find((m) => m.role === "assistant")?.content).toBe(WITHHELD_ANSWER);
  });

  it("the owner keeps her own history (access is checked per reader)", async () => {
    const q = quotingProvider();
    const { app } = await testApp({ projects: [secureProject("TEST_HIST_PUBKEY")], providerFor: () => q.provider });
    await app.inject({ method: "POST", url: "/v1/projects/secure/documents", headers: tokens.alice, payload: { title: "Mine", text: `Mine. ${MARKER}` } });
    const first = await streamChat(app, "secure", { message: "What is mine?" }, tokens.alice);
    const cid = (first.events[0].data as { conversationId: string }).conversationId;
    await streamChat(app, "secure", { message: "Again", conversationId: cid, useKnowledge: false }, tokens.alice);
    expect(JSON.stringify(q.seen.at(-1)!.history)).toContain(MARKER);
  });
});
