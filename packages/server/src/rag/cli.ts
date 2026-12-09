/**
 * chatbot-server reindex --project <id> --tenant <tenant id> [--json]
 *
 * Rebuilds every built-in knowledge document of one project and tenant from its stored text (2.5), for example after
 * changing the embedding model or upgrading the chunking. Each document is rebuilt in its own transaction; a failure
 * is reported (source id and error code only) and the others continue. Documents ingested before 2.5 have no stored
 * text and are listed as needing a new ingest. PostgreSQL only. Prints ids and counts, never document text.
 */
import { loadEnvFile, readConfig } from "../config.js";
import { ProjectRegistry } from "../projects.js";
import { openStorage } from "../runtime.js";
import { KnowledgeService } from "./knowledge.js";

const args = process.argv.slice(3);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  loadEnvFile();
  const config = readConfig();
  if (config.storage !== "postgres") throw new Error("reindex needs CHATBOT_STORAGE=postgres (memory mode keeps nothing between processes).");
  const projects = ProjectRegistry.fromFile(config.projectsFile, config.extraOrigins);
  const id = flag("project");
  const tenant = flag("tenant");
  if (!id || !tenant) throw new Error("usage: chatbot-server reindex --project <id> --tenant <tenant id> [--json]");
  const project = projects.get(id);
  if (!project) throw new Error(`Unknown project "${id}". Known: ${projects.ids().join(", ")}`);
  if (project.rag.kind !== "builtin") throw new Error(`Project "${id}" does not use the built-in knowledge store (rag.kind is ${project.rag.kind}).`);
  const storage = await openStorage(config);
  try {
    const report = await new KnowledgeService(storage.knowledge).reindex(project, tenant, {
      onProgress: (i) => {
        if (!args.includes("--json")) console.log(`  ${i.result.padEnd(12)} ${i.sourceId}${i.code ? ` (${i.code})` : ""}`);
      },
    });
    if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else console.log(`\n${report.reindexed} reindexed, ${report.needsIngest.length} need a new ingest, ${report.failed.length} failed.`);
    if (report.failed.length) process.exitCode = 1;
  } finally {
    await storage.conversations.close();
  }
}

main().catch((e) => {
  console.error(`reindex: ${(e as Error).message}`);
  process.exitCode = 2;
});
