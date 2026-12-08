/** Versioned SQL migrations: files NNN_name.sql in ./migrations, each applied once, in order, in its own transaction. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { IN_WORKSPACE } from "../config.js";

const LOCK_ID = 4311_2000;

export function migrationsDir(): string {
  // works from src (tsx) and from dist (build copies the .sql files)
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
}

export function listMigrations(dir = migrationsDir()): { version: string; file: string }[] {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f))
    .sort()
    .map((f) => ({ version: f.replace(/\.sql$/, ""), file: path.join(dir, f) }));
}

/** Apply pending migrations in order. `upTo` (tests) stops after that version. */
export async function migrate(databaseUrl: string, log: (msg: string) => void = console.log, opts: { upTo?: string } = {}): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version));
    for (const m of listMigrations()) {
      if (opts.upTo && m.version > opts.upTo) break;
      if (done.has(m.version)) continue;
      log(`applying ${m.version}`);
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(m.file, "utf8"));
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [m.version]);
        await client.query("COMMIT");
        applied.push(m.version);
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${m.version} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => undefined);
    await client.end();
  }
  return applied;
}

/** Throws a helpful error unless every migration file has been applied. */
export async function assertMigrated(pool: pg.Pool): Promise<void> {
  let done: Set<string>;
  try {
    done = new Set((await pool.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version));
  } catch (e) {
    const msg = (e as Error).message;
    if (/schema_migrations/.test(msg)) throw new Error(`The database has no schema yet. Run: ${IN_WORKSPACE ? "npm run db:migrate" : "chatbot-server migrate"}`);
    throw new Error(`Could not reach PostgreSQL: ${msg}.${IN_WORKSPACE ? " Start it with: npm run db:up" : " Check DATABASE_URL."}`);
  }
  const missing = listMigrations().filter((m) => !done.has(m.version));
  if (missing.length) throw new Error(`Pending migrations: ${missing.map((m) => m.version).join(", ")}. Run: npm run db:migrate`);
}
