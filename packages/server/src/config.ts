/** Server settings from environment variables (and the repository's .env when present). Nothing here is project-specific. */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_VERSION = "2.0.0";

/** Repository root (packages/server/src -> ../../..). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export interface ServerConfig {
  host: string;
  port: number;
  storage: "postgres" | "memory";
  databaseUrl?: string;
  projectsFile: string;
  attachmentsDir: string;
  maxAttachmentBytes: number;
  /** Origins added to every project's allow-list (the dev script adds the showcase's actual URL). */
  extraOrigins: string[];
  logLevel: string;
}

export function loadEnvFile(): void {
  const file = path.join(REPO_ROOT, ".env");
  if (existsSync(file) && typeof process.loadEnvFile === "function") process.loadEnvFile(file);
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const storage = (env.CHATBOT_STORAGE ?? "postgres").trim();
  if (storage !== "postgres" && storage !== "memory") {
    throw new Error(`CHATBOT_STORAGE must be "postgres" or "memory", not "${storage}"`);
  }
  const port = Number(env.CHATBOT_API_PORT ?? 4311);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`CHATBOT_API_PORT is not a valid port: ${env.CHATBOT_API_PORT}`);
  const fromRoot = (p: string) => (path.isAbsolute(p) ? p : path.join(REPO_ROOT, p));
  return {
    host: env.CHATBOT_HOST?.trim() || "127.0.0.1",
    port,
    storage,
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    projectsFile: fromRoot(env.CHATBOT_PROJECTS_FILE?.trim() || "packages/server/projects.json"),
    attachmentsDir: fromRoot(env.CHATBOT_ATTACHMENTS_DIR?.trim() || ".data/attachments"),
    maxAttachmentBytes: Math.round(Number(env.CHATBOT_MAX_ATTACHMENT_MB ?? 10) * 1024 * 1024),
    extraOrigins: (env.CHATBOT_EXTRA_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    logLevel: env.CHATBOT_LOG_LEVEL?.trim() || "info",
  };
}

/** Resolve "env:NAME" references (used in projects.json for secrets) at request time. Plain strings pass through. */
export function resolveSecret(value: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!value) return undefined;
  if (value.startsWith("env:")) return env[value.slice(4)] || undefined;
  return value;
}
