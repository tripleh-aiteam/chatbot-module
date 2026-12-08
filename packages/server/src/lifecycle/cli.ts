/**
 * Operator commands for the data lifecycle (PostgreSQL only: memory mode has nothing to operate on between processes).
 *
 *   chatbot-server retention plan [--project <id>] [--json]
 *   chatbot-server retention activate --project <id> --confirm <total from plan>
 *   chatbot-server retention run [--project <id>] [--batch 100] [--max-batches 10]
 *   chatbot-server retention deactivate --project <id>
 *   chatbot-server cleanup status | run [--retry-now]
 *   chatbot-server deletions export --out <file> [--since <ISO date>]
 *   chatbot-server deletions reapply --in <file>
 *
 * Reads .env, CHATBOT_PROJECTS_FILE and DATABASE_URL like `chatbot-server start`. Prints counts and ids, never content.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { LocalDiskAttachmentStorage } from "../attachments/index.js";
import { loadEnvFile, readConfig, readLifecycleEnv } from "../config.js";
import { ProjectRegistry, type ProjectConfig } from "../projects.js";
import { openStorage } from "../runtime.js";
import { CleanupWorker, RetentionService, resolveLifecycleOptions, type RetentionPlan } from "./service.js";
import { LifecycleError, UUID, type LedgerEntry } from "./types.js";

const args = process.argv.slice(3);
const group = process.argv[2];
const sub = args[0];
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);

const log = {
  info: (o: object, m?: string) => console.log(`  ${m ?? ""} ${JSON.stringify(o)}`),
  warn: (o: object, m?: string) => console.warn(`  WARN ${m ?? ""} ${JSON.stringify(o)}`),
  error: (o: object, m?: string) => console.error(`  ERROR ${m ?? ""} ${JSON.stringify(o)}`),
} as never;

function printPlan(p: RetentionPlan) {
  const pol = p.policy;
  console.log(`\nProject ${p.projectId}`);
  console.log(
    `  policy        conversations: ${pol.conversations.enabled ? `${pol.conversations.maxAgeDays} days after last activity` : "no automatic expiry"}; ` +
      `unlinked uploads: ${pol.unattachedUploads.enabled ? `${pol.unattachedUploads.maxAgeHours} hours` : "no automatic expiry"}  (hash ${p.policyHash})`,
  );
  console.log(
    `  status        ${p.status}${p.activation ? ` (activated ${p.activation.activatedAt} by ${p.activation.activatedBy}, confirmed ${p.activation.expectedCount})` : ""}`,
  );
  if (p.cutoffs.conversations) console.log(`  cutoff        last activity before ${p.cutoffs.conversations}; active answers deleted anyway before ${p.cutoffs.activeRunsDeletedAnywayBefore}`);
  if (p.cutoffs.unattachedUploads) console.log(`  upload cutoff created before ${p.cutoffs.unattachedUploads} and never linked to a message`);
  const c = p.counts;
  console.log(
    `  would delete  ${c.conversations} conversation(s) [${c.messages} message(s), ${c.queueItems} queue item(s), ${c.attachments} attachment(s)], ${c.unattachedUploads} unlinked upload(s)`,
  );
  if (c.deferredActive) console.log(`  deferred      ${c.deferredActive} expired conversation(s) with an answer running now (within the grace period)`);
  console.log(`  TOTAL         ${p.total}  (confirm with: chatbot-server retention activate --project ${p.projectId} --confirm ${p.total})`);
  console.log(`  file clean-up ${p.cleanup.pending} pending (${p.cleanup.failing} failing${p.cleanup.lastErrorCode ? `, last error ${p.cleanup.lastErrorCode}` : ""}), ${p.cleanup.done} done`);
  for (const r of p.lastRuns) console.log(`  last run      ${r.startedAt} deleted ${r.conversationsDeleted} conversation(s), ${r.uploadsDeleted} upload(s)${r.errorCode ? ` ERROR ${r.errorCode}` : ""}`);
}

async function main() {
  loadEnvFile();
  const config = readConfig();
  if (config.storage !== "postgres") throw new Error("lifecycle commands need CHATBOT_STORAGE=postgres (memory mode keeps nothing between processes).");
  const projects = ProjectRegistry.fromFile(config.projectsFile, config.extraOrigins);
  const storage = await openStorage(config);
  const opts = resolveLifecycleOptions(readLifecycleEnv());
  const retention = new RetentionService(storage.lifecycle, opts, log);
  const pick = (): ProjectConfig[] => {
    const id = flag("project");
    if (!id) return projects.all();
    const p = projects.get(id);
    if (!p) throw new Error(`Unknown project "${id}". Known: ${projects.ids().join(", ")}`);
    return [p];
  };
  const one = (): ProjectConfig => {
    if (!flag("project")) throw new Error("--project <id> is required");
    return pick()[0];
  };
  try {
    if (group === "retention" && sub === "plan") {
      const plans = [];
      for (const p of pick()) plans.push(await retention.plan(p));
      if (has("json")) console.log(JSON.stringify(plans, null, 2));
      else plans.forEach(printPlan);
    } else if (group === "retention" && sub === "activate") {
      const confirm = flag("confirm");
      if (confirm === undefined) throw new Error("--confirm <total> is required: run `chatbot-server retention plan` first and confirm the total it shows.");
      printPlan(await retention.activate(one(), Number(confirm), `cli:${process.env.USER ?? process.env.USERNAME ?? "operator"}`));
      console.log("\nActivated. The server applies it on its schedule; run `chatbot-server retention run` to apply it now.");
    } else if (group === "retention" && sub === "deactivate") {
      await retention.deactivate(one());
      console.log("Deactivated: nothing is deleted automatically for this project until it is activated again.");
    } else if (group === "retention" && sub === "run") {
      for (const p of pick()) {
        const r = await retention.sweep(p, { batch: flag("batch") ? Number(flag("batch")) : undefined, maxBatches: flag("max-batches") ? Number(flag("max-batches")) : undefined });
        console.log(`${p.id}: ${r.status}; deleted ${r.conversationsDeleted} conversation(s), ${r.uploadsDeleted} upload(s); deferred ${r.deferredActive}; ${r.batches} batch(es)`);
      }
      console.log("Attachment files are removed by the clean-up worker of a running server, or now with `chatbot-server cleanup run`.");
    } else if (group === "cleanup" && (sub === "status" || sub === "run")) {
      if (sub === "run") {
        if (has("retry-now")) await storage.lifecycle.retryCleanupNow(projects.ids());
        const worker = new CleanupWorker(storage.lifecycle, new LocalDiskAttachmentStorage(config.attachmentsDir), () => projects.ids(), log, opts);
        const r = await worker.runOnce();
        console.log(`clean-up pass: ${r.done} file(s) removed, ${r.failed} failed (retried later)`);
      }
      const s = await storage.lifecycle.cleanupStatus(projects.ids());
      console.log(`clean-up jobs: ${s.pending} pending (${s.failing} failing${s.lastErrorCode ? `, last error ${s.lastErrorCode}` : ""}), ${s.done} done`);
    } else if (group === "deletions" && sub === "export") {
      const out = flag("out");
      if (!out) throw new Error("--out <file> is required");
      const since = flag("since") ? new Date(flag("since")!) : undefined;
      const entries = await storage.lifecycle.ledger({ since, projectIds: flag("project") ? [flag("project")!] : undefined });
      writeFileSync(out, JSON.stringify({ format: "triple-h-chatbot.deletion-ledger", version: 1, exportedAt: new Date().toISOString(), entries }, null, 2));
      console.log(`wrote ${entries.length} ledger entr${entries.length === 1 ? "y" : "ies"} (ids and times only) to ${out}`);
    } else if (group === "deletions" && sub === "reapply") {
      const file = flag("in");
      if (!file) throw new Error("--in <file> is required");
      const doc = JSON.parse(readFileSync(file, "utf8")) as { format?: string; entries?: LedgerEntry[] };
      if (doc.format !== "triple-h-chatbot.deletion-ledger" || !Array.isArray(doc.entries)) throw new Error(`${file} is not a deletion ledger export`);
      for (const e of doc.entries) {
        if (!UUID.test(e.conversationId) || typeof e.projectId !== "string" || typeof e.ownerHash !== "string") throw new Error(`${file}: invalid entry`);
      }
      const r = await storage.lifecycle.reapply(doc.entries);
      console.log(`re-applied ${doc.entries.length} ledger entr${doc.entries.length === 1 ? "y" : "ies"}: deleted again ${r.conversations} restored conversation(s) and ${r.attachments} attachment(s).`);
      console.log("Attachment files are removed by the clean-up worker (start the server, or run `chatbot-server cleanup run`).");
    } else {
      console.error("Usage: chatbot-server retention plan|activate|run|deactivate · cleanup status|run · deletions export|reapply (see docs/DATA_LIFECYCLE.md)");
      process.exitCode = 2;
    }
  } finally {
    await storage.conversations.close();
  }
}

main().catch((e) => {
  console.error(e instanceof LifecycleError ? `${e.code}: ${e.message}` : (e as Error).message);
  process.exitCode = 1;
});
