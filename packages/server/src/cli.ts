#!/usr/bin/env node
/**
 * chatbot-server — the reference backend's command line (installed as a package or run from this repository).
 *
 *   chatbot-server start      start the API (default)
 *   chatbot-server migrate    apply pending SQL migrations to DATABASE_URL
 *   chatbot-server seed       load the FICTIONAL demo documents (only for the bundled demo project ids)
 *   chatbot-server classify   classify legacy (2.0) documents, see MIGRATION.md
 *   chatbot-server retention | cleanup | deletions …   data lifecycle (docs/DATA_LIFECYCLE.md)
 *   chatbot-server reindex --project id --tenant id   rebuild built-in knowledge from stored text (docs/RAG.md)
 *   chatbot-server --version | --help
 *
 * Relative paths (.env, CHATBOT_PROJECTS_FILE, "file:" secrets, CHATBOT_ATTACHMENTS_DIR) are resolved from the
 * current directory, or from CHATBOT_BASE_DIR when set.
 */
import { SERVER_VERSION } from "./config.js";

const HELP = `chatbot-server ${SERVER_VERSION} — reference backend for @triple-h/chatbot

Usage: chatbot-server [start|migrate|seed|classify|reindex|retention|cleanup|deletions] [options]

  start      Start the API (default). Reads .env from the current directory when present.
  migrate    Apply pending SQL migrations to DATABASE_URL (PostgreSQL with pgvector).
  seed       Load the fictional demo documents for the bundled demo project ids.
  classify   Classify legacy 2.0 documents (see MIGRATION.md).
  reindex    --project id --tenant id [--json]: rebuild a project's built-in knowledge from the stored text,
             for example after changing the embedding model (docs/RAG.md).

Data lifecycle (PostgreSQL; see docs/DATA_LIFECYCLE.md):
  retention plan [--project id] [--json]         dry run: what the retention policy would delete now
  retention activate --project id --confirm N    switch on the configured policy (N = the plan's TOTAL)
  retention run [--project id]                   apply active policies now (bounded batches)
  retention deactivate --project id              stop automatic expiry for a project
  cleanup status | run [--retry-now]             attachment-file clean-up jobs left by deletions
  deletions export --out file [--since ISO]      deletion ledger (ids only) for restores
  deletions reapply --in file                    after restoring a backup: delete again what had been deleted

Main environment variables:
  CHATBOT_PROJECTS_FILE   projects file(s), comma-separated (default ./projects.json)
  CHATBOT_STORAGE         postgres (default) | memory (demo only, nothing persisted)
  DATABASE_URL            postgres://user:password@host:port/database
  CHATBOT_ENV             production (default) | development
  CHATBOT_HOST, CHATBOT_API_PORT   listen address (default 127.0.0.1:4311)
  CHATBOT_ATTACHMENTS_DIR attachment storage (default ./.data/attachments)
  CHATBOT_BASE_DIR        base for relative paths (default: the current directory)
`;

const command = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : "start";
const flags = process.argv.slice(2);

if (flags.includes("--version") || flags.includes("-v")) {
  console.log(SERVER_VERSION);
} else if (flags.includes("--help") || flags.includes("-h") || command === "help") {
  console.log(HELP);
} else {
  const entry: Record<string, string> = {
    start: "./main.js",
    migrate: "./db/migrate.js",
    seed: "./db/seed.js",
    classify: "./db/classify.js",
    reindex: "./rag/cli.js",
    retention: "./lifecycle/cli.js",
    cleanup: "./lifecycle/cli.js",
    deletions: "./lifecycle/cli.js",
  };
  const target = entry[command];
  if (!target) {
    console.error(`Unknown command "${command}".\n\n${HELP}`);
    process.exitCode = 2;
  } else {
    await import(target);
  }
}
