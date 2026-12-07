/**
 * PostgreSQL persistence, against a real database. Runs only when TEST_DATABASE_URL is set
 * (`npm run verify` sets it after `npm run db:up`). It uses its own throw-away schema-free database objects by
 * scoping everything to a random project id, so it does not disturb demo data.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrator.js";
import { ProjectRegistry } from "../src/projects.js";
import { openStorage, seedDemoDocuments } from "../src/runtime.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import { project, streamChat, testApp } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("PostgreSQL persistence", () => {
  it("migrations are idempotent", async () => {
    await migrate(url!, () => {});
    expect(await migrate(url!, () => {})).toEqual([]);
  });

  it("a streamed conversation survives a server restart (new pool, new app)", async () => {
    const pid = `pgtest-${randomUUID().slice(0, 8)}`;
    const p = project({ id: pid });

    const first = createPostgresStorage(url!);
    const { app } = await testApp({ projects: [p], storage: first.storage });
    expect((await app.inject("/v1/health")).json().persistence).toEqual({ mode: "postgres", durable: true });
    const r = await streamChat(app, pid, { message: "Remember the number 7" }, { "x-chatbot-user": "carol" });
    const cid = (r.events[0].data as { conversationId: string }).conversationId;
    await app.close();
    await first.storage.conversations.close();

    const second = createPostgresStorage(url!);
    const { app: app2 } = await testApp({ projects: [p], storage: second.storage });
    const msgs = (await app2.inject({ url: `/v1/projects/${pid}/conversations/${cid}/messages`, headers: { "x-chatbot-user": "carol" } })).json().messages;
    expect(msgs.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[0].content).toBe("Remember the number 7");
    expect(msgs[1].content).toBe(r.text);
    expect(msgs[1].status).toBe("complete");
    expect((await app2.inject({ url: `/v1/projects/${pid}/conversations/${cid}/messages`, headers: { "x-chatbot-user": "mallory" } })).statusCode).toBe(404);
    await app2.close();
    await second.storage.conversations.close();
  });

  it("pgvector + full-text search returns the ingested document, scoped by project", async () => {
    const pid = `pgtest-${randomUUID().slice(0, 8)}`;
    const { storage } = createPostgresStorage(url!);
    const { app } = await testApp({ projects: [project({ id: pid }), project({ id: `${pid}-other` })], storage });
    await app.inject({ method: "POST", url: `/v1/projects/${pid}/documents`, payload: { sourceId: "s1", title: "Holiday policy", text: "Employees get 15 days of paid leave per year." } });
    await app.inject({ method: "POST", url: `/v1/projects/${pid}/documents`, payload: { sourceId: "s2", title: "Parking", text: "Visitor parking is on level B2." } });
    const hits = (await app.inject({ method: "POST", url: `/v1/projects/${pid}/search`, payload: { query: "How many days of paid leave?" } })).json().results;
    expect(hits[0]).toMatchObject({ sourceId: "s1", title: "Holiday policy" });
    const other = (await app.inject({ method: "POST", url: `/v1/projects/${pid}-other/search`, payload: { query: "paid leave" } })).json().results;
    expect(other).toEqual([]);
    // re-ingesting the same sourceId replaces it
    await app.inject({ method: "POST", url: `/v1/projects/${pid}/documents`, payload: { sourceId: "s1", title: "Holiday policy v2", text: "Employees get 20 days of paid leave per year." } });
    const again = (await app.inject({ method: "POST", url: `/v1/projects/${pid}/search`, payload: { query: "paid leave days" } })).json().results;
    expect(again.filter((h: { sourceId: string }) => h.sourceId === "s1")).toHaveLength(1);
    expect(again[0].title).toBe("Holiday policy v2");
    await app.close();
    await storage.conversations.close();
  });

  it("the seed command's loader is idempotent", async () => {
    const storage = await openStorage({ storage: "postgres", databaseUrl: url!, host: "127.0.0.1", port: 0, projectsFile: "", attachmentsDir: "", maxAttachmentBytes: 0, extraOrigins: [], logLevel: "silent" });
    const registry = new ProjectRegistry([project({ id: "showcase" })]);
    const a = await seedDemoDocuments(storage, registry);
    const b = await seedDemoDocuments(storage, registry);
    expect(a).toBe(b);
    await storage.conversations.close();
  });
});
