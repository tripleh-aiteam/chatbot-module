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
    const storage = await openStorage({ storage: "postgres", databaseUrl: url!, host: "127.0.0.1", port: 0, projectsFile: "", attachmentsDir: "", maxAttachmentBytes: 0, extraOrigins: [], logLevel: "silent", environment: "development", allowDemoAuth: true });
    const registry = new ProjectRegistry([project({ id: "showcase" })]);
    const a = await seedDemoDocuments(storage, registry);
    const b = await seedDemoDocuments(storage, registry);
    expect(a).toBe(b);
    await storage.conversations.close();
  });
});

describe.skipIf(!url)("migration 002 on existing 2.0 records (fresh throw-away database)", () => {
  it("classifies only the known fixtures, fails closed for everything else, and keeps legacy data unreachable", async () => {
    const pg = (await import("pg")).default;
    const name = `chatbot_migtest_${randomUUID().slice(0, 8).replace(/-/g, "")}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const dbUrl = url!.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);
    try {
      await migrate(dbUrl, () => {}, { upTo: "001_init" });
      const db = new pg.Client({ connectionString: dbUrl });
      await db.connect();
      // 2.0-shaped data
      const fx = await db.query("INSERT INTO documents (project_id, source_id, title) VALUES ('meeting-agent', 'demo-meet-1', 'Demo minutes') RETURNING id");
      const real = await db.query("INSERT INTO documents (project_id, source_id, title) VALUES ('meeting-agent', 'board-2026', 'Real board minutes') RETURNING id");
      for (const d of [fx.rows[0].id, real.rows[0].id]) {
        await db.query("INSERT INTO chunks (document_id, project_id, ordinal, content, embedding, embedding_model) VALUES ($1, 'meeting-agent', 0, 'minutes beta launch', '[1,0,0]', 'm')", [d]);
      }
      const conv = await db.query("INSERT INTO conversations (project_id, user_id, title) VALUES ('meeting-agent', 'alice', 'old') RETURNING id");
      await db.query("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', 'q')", [conv.rows[0].id]);
      await db.query(`INSERT INTO messages (conversation_id, role, content, citations) VALUES ($1, 'assistant', 'board said X', '[{"index":1,"sourceId":"board-2026","title":"Real board minutes","snippet":"X"}]')`, [conv.rows[0].id]);
      await db.query("INSERT INTO attachments (id, project_id, user_id, name, content_type, size_bytes, storage_key) VALUES (gen_random_uuid(), 'meeting-agent', 'alice', 'a.txt', 'text/plain', 1, 'k')");

      expect(await migrate(dbUrl, () => {}, { upTo: "002_identity_permissions" })).toEqual(["002_identity_permissions"]);

      const docs = (await db.query("SELECT source_id, tenant_id, namespace, visibility, classification, owner_subject FROM documents ORDER BY source_id")).rows;
      expect(docs).toEqual([
        { source_id: "board-2026", tenant_id: "default", namespace: "legacy:unclassified", visibility: "unclassified", classification: "legacy-unclassified", owner_subject: null },
        { source_id: "demo-meet-1", tenant_id: "demo", namespace: "fixture:demo", visibility: "project", classification: "fixture", owner_subject: "system:fixtures" },
      ]);
      expect((await db.query("SELECT DISTINCT tenant_id FROM chunks ORDER BY 1")).rows.map((r) => r.tenant_id)).toEqual(["default", "demo"]);
      expect((await db.query("SELECT user_id, tenant_id FROM conversations")).rows).toEqual([{ user_id: "legacy-unverified:alice", tenant_id: "default" }]);
      expect((await db.query("SELECT user_id FROM attachments")).rows).toEqual([{ user_id: "legacy-unverified:alice" }]);
      expect((await db.query("SELECT role, provenance FROM messages ORDER BY created_at")).rows).toEqual([
        { role: "user", provenance: "none" },
        { role: "assistant", provenance: "unknown" },
      ]);

      // 003 (message queue) on the same 2.1-shaped records: existing messages keep their status; no queue rows appear
      expect(await migrate(dbUrl, () => {}, { upTo: "003_message_queue" })).toEqual(["003_message_queue"]);
      expect((await db.query("SELECT role, status, provenance FROM messages ORDER BY created_at")).rows).toEqual([
        { role: "user", status: "complete", provenance: "none" },
        { role: "assistant", status: "complete", provenance: "unknown" },
      ]);
      expect((await db.query("SELECT count(*)::int AS n FROM conversation_queues")).rows[0].n).toBe(0);
      await db.query("INSERT INTO messages (conversation_id, role, content, status) VALUES ($1, 'assistant', '', 'streaming')", [conv.rows[0].id]);
      await expect(db.query("INSERT INTO messages (conversation_id, role, content, status) VALUES ($1, 'assistant', '', 'bogus')", [conv.rows[0].id])).rejects.toThrow(/messages_status_check/);

      // The store always runs on the latest schema (the server refuses to start with a migration pending), so the
      // remaining migrations are applied before these records are read through it.
      await migrate(dbUrl, () => {});
      // through the real store: the unclassified document is invisible even to a reader in its old tenant/project
      const { storage } = createPostgresStorage(dbUrl);
      const hits = await storage.knowledge.search({ tenantId: "default", projectId: "meeting-agent", subject: "alice", groups: [] }, "minutes beta launch", [1, 0, 0], "m", 5);
      expect(hits).toEqual([]);
      const demoHits = await storage.knowledge.search({ tenantId: "demo", projectId: "meeting-agent", subject: "demo:anyone", groups: [] }, "minutes beta launch", [1, 0, 0], "m", 5);
      expect(demoHits.map((h) => h.sourceId)).toEqual(["demo-meet-1"]);
      // (2.0-era project id "meeting-agent": migration 002 matches the 2.0 fixtures literally)
      // a verified "alice" does not inherit the unverified legacy conversation
      expect(await storage.conversations.listConversations({ tenantId: "default", projectId: "meeting-agent", subject: "alice" })).toEqual([]);

      await storage.conversations.close();
      await db.end();
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  });
});
