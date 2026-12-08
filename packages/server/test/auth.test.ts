/**
 * Verified identity: signed user tokens, trusted-backend delegation, demo-mode policy, and that every protected route
 * requires it. Tokens are real (jose-signed); nothing is mocked except the identity provider's HTTP endpoint.
 */
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { AUDIENCE, ISSUER, USERS, bearer, jwksServer, makeKey, secureProject, signToken, type TestKey } from "./auth-helpers.js";
import { ORIGIN, project, streamChat, testApp } from "./helpers.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { ProjectRegistry } from "../src/projects.js";
import { LocalDiskAttachmentStorage } from "../src/attachments/index.js";

let k1: TestKey;
let rogue: TestKey;
let rsa: TestKey;

beforeAll(async () => {
  k1 = await makeKey("k1");
  rogue = await makeKey("rogue");
  rsa = await makeKey("rsa-1", "RS256");
  process.env.TEST_AUTH_PUBKEY = k1.spki;
  process.env.TEST_SERVICE_KEYS = "svc-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,svc-key-rotated-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  process.env.TEST_OTHER_SERVICE_KEYS = "other-svc-key-cccccccccccccccccccccccccc";
});

const me = (app: Awaited<ReturnType<typeof testApp>>["app"], headers: Record<string, string>, projectId = "secure") => app.inject({ url: `/v1/projects/${projectId}/me`, headers });

describe("signed user tokens", () => {
  it("accepts a valid token and derives identity only from verified claims", async () => {
    const { app } = await testApp({ projects: [secureProject("TEST_AUTH_PUBKEY")] });
    const token = await signToken({ key: k1, ...USERS.alice });
    const res = await me(app, bearer(token));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ subject: "alice", tenantId: "acme", projectId: "secure", roles: ["contributor"], groups: ["team-orion"], method: "jwt", demo: false });
  });

  it("refuses missing, malformed, expired, not-yet-valid and tampered tokens with 401", async () => {
    const { app } = await testApp({ projects: [secureProject("TEST_AUTH_PUBKEY")] });
    const missing = await me(app, {});
    expect(missing.statusCode).toBe(401);
    expect(missing.headers["www-authenticate"]).toMatch(/Bearer/);
    expect(missing.json().error.code).toBe("unauthenticated");
    expect((await me(app, bearer("not-a-jwt"))).statusCode).toBe(401);
    expect((await me(app, { authorization: "Basic YWxpY2U6eA==" })).statusCode).toBe(401);

    const expired = await me(app, bearer(await signToken({ key: k1, ...USERS.alice, expiresIn: -120 })));
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error.code).toBe("token_expired");
    expect((await me(app, bearer(await signToken({ key: k1, ...USERS.alice, notBefore: 600 })))).statusCode).toBe(401);

    // tampered: alice's valid token with the payload changed to bob
    const [h, p, s] = (await signToken({ key: k1, ...USERS.alice })).split(".");
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    payload.sub = "bob";
    payload.roles = ["admin"];
    const tampered = [h, Buffer.from(JSON.stringify(payload)).toString("base64url"), s].join(".");
    expect((await me(app, bearer(tampered))).statusCode).toBe(401);
  });

  it("refuses the wrong issuer, wrong audience, unknown key and disallowed algorithms", async () => {
    const { app } = await testApp({ projects: [secureProject("TEST_AUTH_PUBKEY")] });
    expect((await me(app, bearer(await signToken({ key: k1, ...USERS.alice, issuer: "https://evil.invalid" })))).statusCode).toBe(401);
    expect((await me(app, bearer(await signToken({ key: k1, ...USERS.alice, audience: "another-app" })))).statusCode).toBe(401);
    expect((await me(app, bearer(await signToken({ key: rogue, ...USERS.alice })))).statusCode).toBe(401);
    // RS256 is a real signature but not in this project's allowlist (ES256 only)
    expect((await me(app, bearer(await signToken({ key: rsa, ...USERS.alice })))).statusCode).toBe(401);
    // HS256 signed with the PUBLIC key as an HMAC secret (classic algorithm-confusion attack)
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const body = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ sub: "alice", iss: ISSUER, aud: AUDIENCE, exp: now + 300, chatbot_projects: ["secure"] })}`;
    const hs = `${body}.${createHmac("sha256", k1.spki).update(body).digest("base64url")}`;
    expect((await me(app, bearer(hs))).statusCode).toBe(401);
    // alg "none"
    const none = `${enc({ alg: "none", typ: "JWT" })}.${enc({ sub: "alice", iss: ISSUER, aud: AUDIENCE, exp: now + 300, chatbot_projects: ["secure"] })}.`;
    expect((await me(app, bearer(none))).statusCode).toBe(401);
  });

  it("ignores a spoofed x-chatbot-user header and refuses it alone", async () => {
    const { app } = await testApp({ projects: [secureProject("TEST_AUTH_PUBKEY")] });
    const token = await signToken({ key: k1, ...USERS.alice });
    const res = await me(app, { ...bearer(token), "x-chatbot-user": "bob" });
    expect(res.json().subject).toBe("alice");
    expect((await me(app, { "x-chatbot-user": "alice" })).statusCode).toBe(401);
  });

  it("needs project membership in the token (a project id in the URL is not proof) and the project's tenant", async () => {
    const { app } = await testApp({
      projects: [secureProject("TEST_AUTH_PUBKEY"), secureProject("TEST_AUTH_PUBKEY", { id: "fixed", auth: { kind: "verified", tenant: "acme", jwt: { issuer: ISSUER, audience: AUDIENCE, algorithms: ["ES256"], publicKey: "env:TEST_AUTH_PUBKEY" } } })],
    });
    const notMember = await me(app, bearer(await signToken({ key: k1, ...USERS.alice, projects: ["something-else"] })));
    expect(notMember.statusCode).toBe(403);
    expect(notMember.json().error.code).toBe("not_a_member");
    const otherTenant = await me(app, bearer(await signToken({ key: k1, ...USERS.mallory, projects: ["fixed"] })), "fixed");
    expect(otherTenant.statusCode).toBe(403);
    expect((await me(app, bearer(await signToken({ key: k1, ...USERS.alice, projects: ["fixed"] })), "fixed")).statusCode).toBe(200);
  });

  it("follows JWKS key rotation and fails closed (503) when the key set cannot be fetched", async () => {
    const k2 = await makeKey("k2");
    const jwks = await jwksServer([k1]);
    try {
      const p = secureProject("UNUSED", {
        auth: { kind: "verified", jwt: { issuer: ISSUER, audience: AUDIENCE, algorithms: ["ES256"], jwksUrl: jwks.url, jwks: { cooldownMs: 0, cacheMaxAgeMs: 60_000 } } },
      });
      const { app } = await testApp({ projects: [p] });
      expect((await me(app, bearer(await signToken({ key: k1, ...USERS.alice })))).statusCode).toBe(200);
      expect((await me(app, bearer(await signToken({ key: k2, ...USERS.alice })))).statusCode).toBe(401); // not published yet
      jwks.publish([k1, k2]); // normal rotation: new key published next to the old one
      expect((await me(app, bearer(await signToken({ key: k2, ...USERS.alice })))).statusCode).toBe(200);
      expect((await me(app, bearer(await signToken({ key: k1, ...USERS.alice })))).statusCode).toBe(200);
      expect((await me(app, bearer(await signToken({ key: rogue, ...USERS.alice })))).statusCode).toBe(401);

      const { app: fresh } = await testApp({ projects: [p] });
      jwks.setDown(true);
      const down = await me(fresh, bearer(await signToken({ key: k1, ...USERS.alice })));
      expect([401, 503]).toContain(down.statusCode); // never 200
      expect(down.statusCode).not.toBe(200);
    } finally {
      await jwks.close();
    }
  });
});

describe("trusted backend delegation", () => {
  const svcProject = (id = "secure", keys = "env:TEST_SERVICE_KEYS") =>
    secureProject("TEST_AUTH_PUBKEY", {
      id,
      auth: {
        kind: "verified",
        tenant: "acme",
        jwt: { issuer: ISSUER, audience: AUDIENCE, algorithms: ["ES256"], publicKey: "env:TEST_AUTH_PUBKEY" },
        services: [{ id: "host", keys, allowDelegation: true, delegatedRoles: ["contributor"], allowGroups: true, roles: ["admin"] }],
      },
    });

  it("accepts a project-scoped service key that names a user, filtering roles to the allowlist", async () => {
    const { app } = await testApp({ projects: [svcProject()] });
    const res = await me(app, {
      authorization: "Bearer svc-key-rotated-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "x-chatbot-on-behalf-of": "bob",
      "x-chatbot-on-behalf-of-roles": "admin,contributor",
      "x-chatbot-on-behalf-of-groups": "team-nova",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ subject: "bob", tenantId: "acme", roles: ["contributor"], groups: ["team-nova"], method: "delegated" });
    const self = await me(app, { authorization: "Bearer svc-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(self.json()).toMatchObject({ subject: "service:host", method: "service", roles: ["admin"] });
  });

  it("refuses delegation from browsers, invalid delegated ids, and keys of another project", async () => {
    const { app } = await testApp({ projects: [svcProject(), svcProject("other", "env:TEST_OTHER_SERVICE_KEYS")] });
    const key = { authorization: "Bearer svc-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
    expect((await me(app, { ...key, "x-chatbot-on-behalf-of": "bob", origin: ORIGIN })).statusCode).toBe(401);
    expect((await me(app, { ...key, "x-chatbot-on-behalf-of": "bad id/../x" })).statusCode).toBe(401);
    expect((await me(app, { ...key, "x-chatbot-on-behalf-of": "service:host" })).statusCode).toBe(401);
    // the "secure" project's key cannot act on project "other"
    expect((await me(app, { ...key, "x-chatbot-on-behalf-of": "bob" }, "other")).statusCode).toBe(401);
    // a delegation header without a service key is not identity
    expect((await me(app, { "x-chatbot-on-behalf-of": "bob" })).statusCode).toBe(401);
    // the CORS preflight does not allow delegation headers from browsers
    const pre = await app.inject({ method: "OPTIONS", url: "/v1/projects/secure/me", headers: { origin: ORIGIN, "access-control-request-method": "GET", "access-control-request-headers": "x-chatbot-on-behalf-of" } });
    expect(String(pre.headers["access-control-allow-headers"] ?? "")).not.toContain("on-behalf-of");
  });

  it("refuses delegation when the service is not allowed to delegate", async () => {
    const p = svcProject();
    if (p.auth.kind === "verified") p.auth.services![0].allowDelegation = false;
    const { app } = await testApp({ projects: [p] });
    const res = await me(app, { authorization: "Bearer svc-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "x-chatbot-on-behalf-of": "bob" });
    expect(res.statusCode).toBe(403);
  });
});

describe("demo identity and deployment policy", () => {
  const build = (projects: ReturnType<typeof project>[], config: { environment?: "development" | "production"; allowDemoAuth?: boolean }) =>
    buildApp({
      config: { maxAttachmentBytes: 1024, logLevel: "silent", ...config },
      projects: new ProjectRegistry(projects),
      storage: createMemoryStorage(),
      attachments: new LocalDiskAttachmentStorage(process.cwd()),
      logger: false,
    });

  it("refuses demo identity in production and without the explicit development flag", async () => {
    await expect(build([project()], { environment: "production", allowDemoAuth: true })).rejects.toThrow(/refused when CHATBOT_ENV=production/);
    await expect(build([project()], { environment: "development", allowDemoAuth: false })).rejects.toThrow(/CHATBOT_ALLOW_DEMO_AUTH/);
    await expect(build([project()], {})).rejects.toThrow(/production/); // the default environment is production
  });

  it("refuses development keys and plain-http key sets in production", async () => {
    const dev = secureProject("TEST_AUTH_PUBKEY", { auth: { kind: "verified", jwt: { issuer: ISSUER, audience: AUDIENCE, algorithms: ["ES256"], publicKey: "env:TEST_AUTH_PUBKEY", devOnly: true } } });
    await expect(build([dev], { environment: "production" })).rejects.toThrow(/devOnly/);
    const http = secureProject("X", { auth: { kind: "verified", jwt: { issuer: ISSUER, audience: AUDIENCE, algorithms: ["ES256"], jwksUrl: "http://idp.example.internal/jwks" } } });
    await expect(build([http], { environment: "production" })).rejects.toThrow(/https/);
    const missingKey = secureProject("TEST_DOES_NOT_EXIST");
    await expect(build([missingKey], { environment: "production" })).rejects.toThrow(/publicKey/);
    await expect(build([secureProject("TEST_AUTH_PUBKEY")], { environment: "production" })).resolves.toBeTruthy();
  });

  it("refuses development fault injection (mock provider faults) in production", async () => {
    const faulty = secureProject("TEST_AUTH_PUBKEY", { provider: { kind: "mock", faults: true } });
    await expect(build([faulty], { environment: "production" })).rejects.toThrow(/fault injection/);
  });

  it("labels demo identity in health, project info and /me", async () => {
    const { app } = await testApp();
    expect((await app.inject("/v1/health")).json().auth).toEqual({ environment: "development", demoProjects: ["demo"] });
    expect((await app.inject("/v1/projects/demo")).json().auth.mode).toBe("demo");
    expect((await app.inject({ url: "/v1/projects/demo/me", headers: { "x-chatbot-user": "zoe" } })).json()).toMatchObject({ subject: "demo:zoe", demo: true, method: "demo" });
  });
});

describe("every protected route needs verified identity", () => {
  it("returns 401 without a token; only public project info and health are open", async () => {
    const { app } = await testApp({ projects: [secureProject("TEST_AUTH_PUBKEY")] });
    const id = "00000000-0000-4000-8000-000000000000";
    const routes: [string, string, object?][] = [
      ["GET", "/v1/projects/secure/me"],
      ["GET", "/v1/projects/secure/conversations"],
      ["POST", "/v1/projects/secure/conversations", {}],
      ["GET", `/v1/projects/secure/conversations/${id}/messages`],
      ["POST", "/v1/projects/secure/chat", { message: "hi" }],
      ["POST", "/v1/projects/secure/chat/stream", { message: "hi" }],
      ["POST", "/v1/projects/secure/attachments", {}],
      ["GET", "/v1/projects/secure/documents"],
      ["POST", "/v1/projects/secure/documents", { title: "t", text: "x" }],
      ["GET", `/v1/projects/secure/documents/${id}`],
      ["PATCH", `/v1/projects/secure/documents/${id}/access`, { visibility: "project" }],
      ["DELETE", `/v1/projects/secure/documents/${id}`],
      ["POST", "/v1/projects/secure/search", { query: "x" }],
      ["POST", "/chatbot/talk", { query: "hi", agentId: "secure" }],
      ["POST", "/chatbot/talk/stream", { query: "hi", agentId: "secure" }],
    ];
    for (const [method, url, payload] of routes) {
      const res = await app.inject({ method: method as "GET", url, payload: payload as object, headers: { "x-chatbot-user": "alice" } });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
    expect((await app.inject("/v1/projects/secure")).statusCode).toBe(200);
    expect((await app.inject("/v1/health")).statusCode).toBe(200);
  });

  it("streams for a verified user and keeps conversations per verified subject", async () => {
    const { app } = await testApp({ projects: [secureProject("TEST_AUTH_PUBKEY")] });
    const alice = bearer(await signToken({ key: k1, ...USERS.alice }));
    const bob = bearer(await signToken({ key: k1, ...USERS.bob }));
    const r = await streamChat(app, "secure", { message: "hello" }, alice);
    expect(r.events.at(-1)?.event).toBe("done");
    const cid = (r.events[0].data as { conversationId: string }).conversationId;
    expect((await app.inject({ url: `/v1/projects/secure/conversations/${cid}/messages`, headers: alice })).statusCode).toBe(200);
    // bob cannot read alice's conversation, even when he claims to be alice in the demo header
    expect((await app.inject({ url: `/v1/projects/secure/conversations/${cid}/messages`, headers: { ...bob, "x-chatbot-user": "alice" } })).statusCode).toBe(404);
    expect((await app.inject({ url: "/v1/projects/secure/conversations", headers: bob })).json().conversations).toEqual([]);
    const bobChat = await streamChat(app, "secure", { message: "x", conversationId: cid }, bob);
    expect(bobChat.events.at(-1)).toMatchObject({ event: "error", data: { code: "conversation_not_found" } });
  });
});

afterAll(() => {
  delete process.env.TEST_AUTH_PUBKEY;
});
