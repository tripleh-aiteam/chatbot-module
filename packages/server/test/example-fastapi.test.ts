/**
 * OPT-IN: the generic HTTP adapters against the EXAMPLE FastAPI service in examples/fastapi-adapter (a clearly
 * labelled example, not a real application). Needs Python with fastapi, uvicorn and pyjwt[crypto]:
 *
 *   npm run test:examples      (or EXAMPLE_FASTAPI=1 npx vitest run … example-fastapi.test.ts)
 *
 * The example verifies the chatbot's signed assertion with PyJWT and applies its own per-user permissions. Passing
 * here means "adapter contract verified with an example service", NOT "verified against a real consuming application".
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exportPKCS8, exportSPKI, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { USERS, bearer, makeKey, secureProject, signToken } from "./auth-helpers.js";
import { streamChat, testApp } from "./helpers.js";

const enabled = process.env.EXAMPLE_FASTAPI === "1" || process.env.npm_lifecycle_event === "test:examples";
const exampleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples/fastapi-adapter");

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

describe.skipIf(!enabled)("example FastAPI service (examples/fastapi-adapter) behind the generic HTTP adapters", () => {
  let py: ChildProcess;
  let base = "";
  const tokens: Record<string, { authorization: string }> = {};

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    process.env.TEST_EXAMPLE_ASSERTION_KEY = await exportPKCS8(privateKey);
    const dir = mkdtempSync(path.join(tmpdir(), "chatbot-example-"));
    const pub = path.join(dir, "assertion.public.pem");
    writeFileSync(pub, await exportSPKI(publicKey));
    const key = await makeKey("example-1");
    process.env.TEST_EXAMPLE_PUBKEY = key.spki;
    for (const [name, u] of Object.entries(USERS)) tokens[name] = bearer(await signToken({ key, ...u }));

    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    py = spawn("python", ["-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", String(port)], {
      cwd: exampleDir,
      env: { ...process.env, CHATBOT_ASSERTION_PUBLIC_KEY_FILE: pub, CHATBOT_SEARCH_AUDIENCE: "example-search", CHATBOT_BACKEND_AUDIENCE: "example-backend" },
      stdio: "ignore",
    });
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${base}/openapi.json`)).ok) return;
      } catch {
        /* starting */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("the example FastAPI service did not start (is fastapi/uvicorn/pyjwt installed?)");
  }, 30_000);

  afterAll(() => {
    py?.kill();
  });

  const project = () =>
    secureProject("TEST_EXAMPLE_PUBKEY", {
      rag: {
        kind: "http",
        url: `${base}/assistant/search`,
        resultsPath: "results",
        accessCheckUrl: `${base}/assistant/access`,
        identity: { mode: "signed-assertion", audience: "example-search", alg: "ES256", signingKey: "env:TEST_EXAMPLE_ASSERTION_KEY" },
      },
      provider: {
        kind: "http",
        url: `${base}/assistant/answer`,
        format: "json",
        replyPath: "answer",
        actionsPath: "actions",
        identity: { mode: "signed-assertion", audience: "example-backend", alg: "ES256", signingKey: "env:TEST_EXAMPLE_ASSERTION_KEY" },
      },
    });

  const ask = async (user: keyof typeof tokens, message: string) => {
    const { app } = await testApp({ projects: [project()] });
    const r = await streamChat(app, "secure", { message }, tokens[user]);
    await app.close();
    const citations = (r.events.find((e) => e.event === "citations")?.data as { citations: { sourceId: string }[] } | undefined)?.citations ?? [];
    return { r, citations: citations.map((c) => c.sourceId), actions: r.events.filter((e) => e.event === "action") };
  };

  it("answers as the verified user (from the assertion, not from the request body), with the example's actions", async () => {
    const { r, actions } = await ask("alice", "What does my private note say?");
    expect(r.text).toContain("(example backend) alice asked: What does my private note say?");
    expect(actions.map((a) => (a.data as { action: { type: string } }).action.type)).toEqual(["suggest_replies"]);
    expect(r.events.at(-1)?.event).toBe("done");
  });

  it("the example service applies its own permissions: Alice sees her private note, Bob does not, another tenant sees nothing", async () => {
    expect((await ask("alice", "private note example")).citations).toEqual(expect.arrayContaining(["doc-1", "doc-2"]));
    const bob = await ask("bob", "private note example");
    expect(bob.citations).toContain("doc-1");
    expect(bob.citations).not.toContain("doc-2");
    expect((await ask("mallory", "private note example")).citations).toEqual([]);
  });

  it("the example service refuses calls without a valid assertion (401)", async () => {
    const none = await fetch(`${base}/assistant/search`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "x" }) });
    const forged = await fetch(`${base}/assistant/search`, { method: "POST", headers: { "content-type": "application/json", ...tokens.alice }, body: JSON.stringify({ query: "x" }) });
    expect([none.status, forged.status]).toEqual([401, 401]); // a user's browser token is not an assertion
  });
});
