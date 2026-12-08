/**
 * npm run db:classify — operator tool for documents whose permissions could not be established by migration 002.
 *
 *   npm run db:classify -- --list [--project ID]
 *   npm run db:classify -- --id DOCUMENT_UUID --tenant TENANT --visibility private|restricted|project
 *                          [--owner SUBJECT] [--users a,b] [--groups g1,g2]
 *
 * Nothing is classified automatically. private/restricted need --owner (the verified subject who owns it); the document
 * then moves to that owner's namespace. Classification is logged to stdout for your change record.
 */
import pg from "pg";
import { loadEnvFile } from "../config.js";

loadEnvFile();
const args = new Map<string, string>();
const flags = new Set<string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) continue;
  const key = argv[i].slice(2);
  if (argv[i + 1] && !argv[i + 1].startsWith("--")) args.set(key, argv[++i]);
  else flags.add(key);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}
const NAME = /^[\w.:@|+-]{1,256}$/;
const pool = new pg.Pool({ connectionString: url });

async function main() {
  if (flags.has("list")) {
    const project = args.get("project");
    const { rows } = await pool.query(
      `SELECT id, project_id, source_id, title, updated_at FROM documents WHERE visibility = 'unclassified' ${project ? "AND project_id = $1" : ""} ORDER BY project_id, title`,
      project ? [project] : [],
    );
    if (!rows.length) console.log("No unclassified documents.");
    for (const r of rows) console.log(`${r.id}  ${r.project_id}  ${r.source_id}  ${r.title}`);
    return;
  }
  const id = args.get("id");
  const tenant = args.get("tenant");
  const visibility = args.get("visibility");
  const owner = args.get("owner") ?? null;
  const users = (args.get("users") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const groups = (args.get("groups") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!id || !tenant || !visibility) throw new Error("--id, --tenant and --visibility are required (or use --list)");
  if (!["private", "restricted", "project"].includes(visibility)) throw new Error("--visibility must be private, restricted or project");
  if (visibility !== "project" && !owner) throw new Error(`--owner is required for ${visibility} documents`);
  for (const v of [tenant, owner, ...users, ...groups]) if (v !== null && !NAME.test(v)) throw new Error(`invalid id: ${v}`);
  const namespace = owner ? `user:${owner}` : "operator:classified";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const res = await client.query(
      `UPDATE documents SET tenant_id = $2, namespace = $3, owner_subject = $4, visibility = $5, grant_users = $6, grant_groups = $7,
              classification = 'operator', updated_at = now()
        WHERE id = $1 AND visibility = 'unclassified' RETURNING project_id, source_id, title`,
      [id, tenant, namespace, owner, visibility, visibility === "restricted" ? users : [], visibility === "restricted" ? groups : []],
    );
    if (!res.rowCount) throw new Error("No unclassified document with that id.");
    await client.query("UPDATE chunks SET tenant_id = $2 WHERE document_id = $1", [id, tenant]);
    await client.query("COMMIT");
    const r = res.rows[0];
    console.log(`classified ${id} (${r.project_id}/${r.source_id} "${r.title}") as ${visibility} in tenant ${tenant}${owner ? `, owner ${owner}` : ""}`);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

main()
  .catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
