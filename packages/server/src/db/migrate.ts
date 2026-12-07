/** npm run db:migrate — apply pending SQL migrations to DATABASE_URL. */
import { loadEnvFile } from "../config.js";
import { migrate } from "./migrator.js";

loadEnvFile();
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Copy .env.example to .env (it matches docker-compose.yml), then run: npm run db:up");
  process.exit(1);
}
migrate(url)
  .then((applied) => console.log(applied.length ? `applied ${applied.length} migration(s)` : "database is up to date"))
  .catch((e) => {
    console.error((e as Error).message);
    if (/ECONNREFUSED/.test((e as Error).message)) console.error("Is PostgreSQL running? Start it with: npm run db:up");
    process.exit(1);
  });
