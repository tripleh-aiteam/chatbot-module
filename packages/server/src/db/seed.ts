/** npm run db:seed — load the FICTIONAL demo documents into PostgreSQL (idempotent: re-running replaces them). */
import { loadEnvFile, readConfig } from "../config.js";
import { ProjectRegistry } from "../projects.js";
import { openStorage, seedDemoDocuments } from "../runtime.js";

loadEnvFile();
const config = readConfig({ ...process.env, CHATBOT_STORAGE: "postgres" });
const projects = ProjectRegistry.fromFile(config.projectsFile);
openStorage(config)
  .then(async (storage) => {
    const n = await seedDemoDocuments(storage, projects, (m) => console.log(`  ${m}`));
    console.log(`seeded ${n} fictional demo document(s)`);
    await storage.conversations.close();
  })
  .catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
