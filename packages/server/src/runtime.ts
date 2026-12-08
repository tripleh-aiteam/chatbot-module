/** Wires configuration to concrete storage. Shared by main.ts, the seed command, and tests. */
import { LocalDiskAttachmentStorage } from "./attachments/index.js";
import type { ServerConfig } from "./config.js";
import { assertMigrated } from "./db/migrator.js";
import { DEMO_DOCUMENTS, FIXTURE_TENANTS } from "./fixtures/demo-documents.js";
import type { ProjectRegistry } from "./projects.js";
import { KnowledgeService } from "./rag/knowledge.js";
import { createMemoryStorage } from "./storage/memory.js";
import { createPostgresStorage } from "./storage/postgres.js";
import type { Storage } from "./storage/types.js";

export async function openStorage(config: ServerConfig): Promise<Storage> {
  if (config.storage === "memory") return createMemoryStorage();
  if (!config.databaseUrl) throw new Error("CHATBOT_STORAGE=postgres needs DATABASE_URL (see .env.example), or set CHATBOT_STORAGE=memory for a demo.");
  const { storage, pool } = createPostgresStorage(config.databaseUrl);
  try {
    await assertMigrated(pool);
  } catch (e) {
    await pool.end().catch(() => undefined);
    throw e;
  }
  return storage;
}

export function openAttachments(config: ServerConfig) {
  return new LocalDiskAttachmentStorage(config.attachmentsDir);
}

/**
 * Load the FICTIONAL demo documents as project-visible fixtures (namespace "fixture:demo", owner "system:fixtures").
 * Demo-identity projects use tenant "demo"; verified projects use their fixed tenant or FIXTURE_TENANTS. Projects with
 * neither are skipped: fixtures are never written into an unknown tenant.
 */
export async function seedDemoDocuments(storage: Storage, projects: ProjectRegistry, log: (m: string) => void = () => {}): Promise<number> {
  const knowledge = new KnowledgeService(storage.knowledge);
  let n = 0;
  for (const project of projects.all()) {
    if (project.rag.kind !== "builtin") continue;
    const docs = DEMO_DOCUMENTS[project.id] ?? [];
    if (!docs.length) continue;
    const tenantId = project.auth.kind === "demo" ? "demo" : (project.auth.tenant ?? FIXTURE_TENANTS[project.id]);
    if (!tenantId) {
      log(`${project.id}: skipped (no fixed tenant for fixtures)`);
      continue;
    }
    for (const doc of docs) {
      const r = await knowledge.ingestAs(project, { tenantId, projectId: project.id, namespace: "fixture:demo", ownerSubject: "system:fixtures" }, doc, {
        visibility: "project",
        grantUsers: [],
        grantGroups: [],
      });
      log(`${project.id}/${tenantId}: ${doc.title} (${r.chunks} chunk${r.chunks === 1 ? "" : "s"})`);
      n++;
    }
  }
  return n;
}
