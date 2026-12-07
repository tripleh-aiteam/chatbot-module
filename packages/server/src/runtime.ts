/** Wires configuration to concrete storage. Shared by main.ts, the seed command, and tests. */
import { LocalDiskAttachmentStorage } from "./attachments/index.js";
import type { ServerConfig } from "./config.js";
import { assertMigrated } from "./db/migrator.js";
import { DEMO_DOCUMENTS } from "./fixtures/demo-documents.js";
import type { ProjectRegistry } from "./projects.js";
import { BuiltinRetriever } from "./rag/index.js";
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

/** Load the fictional demo documents into every project that uses the built-in store. Returns documents loaded. */
export async function seedDemoDocuments(storage: Storage, projects: ProjectRegistry, log: (m: string) => void = () => {}): Promise<number> {
  const retriever = new BuiltinRetriever(storage.knowledge);
  let n = 0;
  for (const project of projects.all()) {
    if (project.rag.kind !== "builtin") continue;
    for (const doc of DEMO_DOCUMENTS[project.id] ?? []) {
      const r = await retriever.ingest(project, doc);
      log(`${project.id}: ${doc.title} (${r.chunks} chunk${r.chunks === 1 ? "" : "s"})`);
      n++;
    }
  }
  return n;
}
