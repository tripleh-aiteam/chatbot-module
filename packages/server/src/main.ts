/** Start the reference backend:  npm run dev -w @triple-h/chatbot-server  (or node dist/main.js after a build). */
import { buildApp } from "./app.js";
import { loadEnvFile, readConfig, readLifecycleEnv } from "./config.js";
import { ProjectRegistry } from "./projects.js";
import { openAttachments, openStorage, seedDemoDocuments } from "./runtime.js";

async function main() {
  loadEnvFile();
  const config = readConfig();
  const projects = ProjectRegistry.fromFile(config.projectsFile, config.extraOrigins);
  const storage = await openStorage(config);
  const app = await buildApp({ config, projects, storage, attachments: openAttachments(config), lifecycle: readLifecycleEnv() });

  if (config.storage === "memory") {
    const n = await seedDemoDocuments(storage, projects);
    app.log.warn(
      `MEMORY MODE (demo only): conversations and knowledge are NOT persisted and are lost when this process stops. ` +
        `Loaded ${n} fictional demo documents. Use CHATBOT_STORAGE=postgres for real persistence.`,
    );
  }

  const close = async () => {
    await app.close();
    await storage.conversations.close();
    process.exit(0);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);

  try {
    const address = await app.listen({ host: config.host, port: config.port });
    app.log.info(`chatbot API listening on ${address} (storage: ${config.storage}; environment: ${config.environment}; projects: ${projects.ids().join(", ")})`);
    const demo = projects.all().filter((p) => p.auth.kind === "demo").map((p) => p.id);
    if (demo.length) app.log.warn(`DEMO IDENTITY (development only, NOT authenticated) for: ${demo.join(", ")}. Never use these projects for real data.`);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "EADDRINUSE") console.error(`Port ${config.port} on ${config.host} is in use. Set CHATBOT_API_PORT to a free port (npm run dev picks one for you).`);
    else console.error(err.message);
    await storage.conversations.close();
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(`chatbot API did not start: ${(e as Error).message}`);
  process.exit(1);
});
