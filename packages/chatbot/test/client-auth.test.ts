import { describe, expect, it, vi } from "vitest";
import { ChatClient, ChatbotError } from "../src/client/index";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const unauth = () => json(401, { error: { code: "token_expired", message: "Sign in again" } });

describe("ChatClient with a token callback (verified projects)", () => {
  it("sends Authorization: Bearer and never the demo user header", async () => {
    const calls: RequestInit[] = [];
    const fetchImpl = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return json(200, { id: "p" });
    }) as unknown as typeof fetch;
    const client = new ChatClient({ baseUrl: "http://api.test", projectId: "p", userId: "spoofed", getToken: () => "tok-1", fetch: fetchImpl });
    await client.project();
    const h = calls[0].headers as Record<string, string>;
    expect(h.authorization).toBe("Bearer tok-1");
    expect(h["x-chatbot-user"]).toBeUndefined();
  });

  it("retries a read (GET) exactly once with forceRefresh after 401", async () => {
    const asked: boolean[] = [];
    let n = 0;
    const fetchImpl = vi.fn(async () => (n++ === 0 ? unauth() : json(200, [])) ) as unknown as typeof fetch;
    const client = new ChatClient({ baseUrl: "http://api.test", projectId: "p", fetch: fetchImpl, getToken: ({ forceRefresh }) => (asked.push(forceRefresh), forceRefresh ? "new" : "old") });
    await client.messages("c1");
    expect(asked).toEqual([false, true]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not loop: a second 401 on the retried read surfaces authRequired", async () => {
    const fetchImpl = vi.fn(async () => unauth()) as unknown as typeof fetch;
    const client = new ChatClient({ baseUrl: "http://api.test", projectId: "p", fetch: fetchImpl, getToken: () => "t" });
    const err = await client.messages("c1").catch((e) => e);
    expect(err).toBeInstanceOf(ChatbotError);
    expect((err as ChatbotError).authRequired).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("never retries a chat or stream request after 401 (no duplicate generation)", async () => {
    const fetchImpl = vi.fn(async () => unauth()) as unknown as typeof fetch;
    const client = new ChatClient({ baseUrl: "http://api.test", projectId: "p", fetch: fetchImpl, getToken: () => "t" });
    const e1 = await client.send({ message: "hi" }).catch((e) => e);
    expect((e1 as ChatbotError).authRequired).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const e2 = await client.stream({ message: "hi" }).catch((e) => e);
    expect((e2 as ChatbotError).authRequired).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("403 is forbidden, not a sign-in problem", async () => {
    const fetchImpl = vi.fn(async () => json(403, { error: { code: "not_a_member", message: "no" } })) as unknown as typeof fetch;
    const err = (await new ChatClient({ baseUrl: "http://x", projectId: "p", fetch: fetchImpl, getToken: () => "t" }).project().catch((e) => e)) as ChatbotError;
    expect(err.forbidden).toBe(true);
    expect(err.authRequired).toBe(false);
  });

  it("refreshToken asks the host with forceRefresh and reports whether a token came back", async () => {
    const seen: boolean[] = [];
    const client = new ChatClient({ baseUrl: "http://x", projectId: "p", getToken: ({ forceRefresh }) => (seen.push(forceRefresh), null) });
    expect(await client.refreshToken()).toBe(false);
    expect(seen).toEqual([true]);
  });
});

describe("queue client contract", () => {
  it("submit retries a network failure with the SAME key, and never retries a 401", async () => {
    const { ChatClient: C } = await import("../src/client/index");
    const bodies: string[] = [];
    let n = 0;
    const flaky = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body));
      if (n++ === 0) throw new TypeError("network down");
      return json(201, { item: { id: "i1" }, created: true, snapshot: {} });
    }) as unknown as typeof fetch;
    const res = await new C({ baseUrl: "http://x", projectId: "p", fetch: flaky }).submit("c1", { clientSubmissionId: "key-1", message: "hi" });
    expect(res.created).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(new Set(bodies.map((b) => JSON.parse(b).clientSubmissionId))).toEqual(new Set(["key-1"]));

    const denied = vi.fn(async () => unauth()) as unknown as typeof fetch;
    const err = (await new C({ baseUrl: "http://x", projectId: "p", fetch: denied, getToken: () => "t" }).submit("c1", { message: "hi" }).catch((e) => e)) as ChatbotError;
    expect(err.authRequired).toBe(true);
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("applyToken drops text the client already has (reconnect after a snapshot)", async () => {
    const { applyToken } = await import("../src/client/index");
    expect(applyToken("", 0, "Hello")).toBe("Hello");
    expect(applyToken("Hello", 0, "Hello")).toBe("Hello"); // duplicate
    expect(applyToken("Hello wor", 6, "world")).toBe("Hello world"); // overlap
    expect(applyToken("Hello", 5, " world")).toBe("Hello world");
    expect(applyToken("Hi", 5, "gap")).toBeNull(); // a gap: resynchronize from a snapshot
  });
});
