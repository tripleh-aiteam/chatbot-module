#!/usr/bin/env node
/**
 * npm run verify — everything, in order, with a summary:
 *   typecheck -> unit/integration tests -> build -> e2e (memory)
 *   -> PostgreSQL: db:up, db:migrate, db:seed, tests against the database, e2e (postgres)
 * The PostgreSQL steps need Docker. Without Docker they are reported as SKIPPED (never as passed) and verify fails,
 * unless you pass --no-db to accept a memory-only verification explicitly.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const noDb = process.argv.includes("--no-db");
const DB_URL = process.env.TEST_DATABASE_URL || "postgres://chatbot:chatbot_dev@127.0.0.1:5434/chatbot";
const results = [];

function run(name, cmd, env = {}) {
  console.log(`\n=== ${name}: ${cmd}`);
  const t = Date.now();
  const r = spawnSync(cmd, { cwd: root, stdio: "inherit", shell: true, env: { ...process.env, ...env } });
  const ok = r.status === 0;
  results.push({ name, status: ok ? "passed" : "FAILED", secs: ((Date.now() - t) / 1000).toFixed(1) });
  return ok;
}

function skip(name, why) {
  results.push({ name, status: `SKIPPED (${why})`, secs: "-" });
}

let ok = run("typecheck", "npm run typecheck");
ok = run("unit + integration tests (memory)", "npx vitest run") && ok;
ok = run("build", "npm run build") && ok;
ok = run("e2e (memory storage)", "npx playwright test", { E2E_STORAGE: "memory" }) && ok;

const docker = spawnSync("docker info", { shell: true, stdio: "ignore" }).status === 0;
if (noDb) {
  for (const s of ["db:up", "db:migrate", "db:seed", "tests against PostgreSQL", "e2e (postgres storage)"]) skip(s, "--no-db");
} else if (!docker) {
  for (const s of ["db:up", "db:migrate", "db:seed", "tests against PostgreSQL", "e2e (postgres storage)"]) skip(s, "Docker is not running");
  ok = false;
} else {
  const dbEnv = { DATABASE_URL: DB_URL };
  const dbOk = run("db:up", "npm run db:up") && run("db:migrate", "npm run db:migrate", dbEnv) && run("db:seed", "npm run db:seed", dbEnv);
  ok = dbOk && ok;
  if (dbOk) {
    ok = run("tests against PostgreSQL", "npx vitest run --project server", { TEST_DATABASE_URL: DB_URL }) && ok;
    ok = run("e2e (postgres storage)", "npx playwright test", { E2E_STORAGE: "postgres", DATABASE_URL: DB_URL }) && ok;
  }
}

console.log("\n=== verify summary");
for (const r of results) console.log(`  ${r.status.padEnd(28)} ${String(r.secs).padStart(6)}s  ${r.name}`);
console.log(ok ? "\nverify: PASSED" : "\nverify: FAILED (see above)");
process.exit(ok ? 0 : 1);
