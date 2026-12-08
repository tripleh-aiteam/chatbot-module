/** npm run db:migrate — apply pending SQL migrations to DATABASE_URL. */
import { IN_WORKSPACE, loadEnvFile } from "../config.js";
import { migrate } from "./migrator.js";

loadEnvFile();
const url = process.env.DATABASE_URL;
if (!url) {
  console.error(
    IN_WORKSPACE
      ? "DATABASE_URL is not set. Copy .env.example to .env (it matches docker-compose.yml), then run: npm run db:up"
      : "DATABASE_URL is not set. Set it (or put it in ./.env), for example postgres://user:password@127.0.0.1:5432/chatbot (PostgreSQL with the pgvector extension).",
  );
  process.exit(1);
}
migrate(url)
  .then((applied) => console.log(applied.length ? `applied ${applied.length} migration(s)` : "database is up to date"))
  .catch((e) => {
    console.error((e as Error).message);
    if (/ECONNREFUSED/.test((e as Error).message)) console.error(IN_WORKSPACE ? "Is PostgreSQL running? Start it with: npm run db:up" : "Is PostgreSQL running and reachable at DATABASE_URL?");
    process.exit(1);
  });
