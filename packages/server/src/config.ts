/** Server settings from environment variables (and the repository's .env when present). Nothing here is project-specific. */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_VERSION = "2.4.0";

/** This package's directory (src/ or dist/ -> ..). */
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_ROOT = path.resolve(PACKAGE_DIR, "../..");
/** True when running from this repository's workspace (packages/server), false when installed from the package. */
export const IN_WORKSPACE =
  path.basename(path.dirname(PACKAGE_DIR)) === "packages" && existsSync(path.join(WORKSPACE_ROOT, "packages", "server", "package.json"));

/**
 * Base directory for relative paths (.env, projects files, "file:" secrets, attachments):
 * CHATBOT_BASE_DIR when set; inside this repository, the repository root (as before); installed as a package, the
 * current working directory (the consumer's own folder). Never a path inside node_modules.
 */
export const REPO_ROOT = process.env.CHATBOT_BASE_DIR?.trim()
  ? path.resolve(process.env.CHATBOT_BASE_DIR.trim())
  : IN_WORKSPACE
    ? WORKSPACE_ROOT
    : process.cwd();

export interface ServerConfig {
  host: string;
  port: number;
  storage: "postgres" | "memory";
  databaseUrl?: string;
  /** One or more projects files (CHATBOT_PROJECTS_FILE is comma-separated). */
  projectsFile: string | string[];
  /**
   * "production" (the default) refuses demo identity and development keys. "development" must be set explicitly.
   */
  environment: "development" | "production";
  /** Demo (unverified) identity is allowed only when this is true AND environment is development. */
  allowDemoAuth: boolean;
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
  const environment = (env.CHATBOT_ENV ?? "production").trim();
  if (environment !== "development" && environment !== "production") {
    throw new Error(`CHATBOT_ENV must be "development" or "production", not "${environment}"`);
  }
  const files = (env.CHATBOT_PROJECTS_FILE?.trim() || (IN_WORKSPACE ? "packages/server/projects.json" : "projects.json")).split(",").map((f) => f.trim()).filter(Boolean).map(fromRoot);
  return {
    host: env.CHATBOT_HOST?.trim() || "127.0.0.1",
    port,
    storage,
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    projectsFile: files.length === 1 ? files[0] : files,
    environment,
    allowDemoAuth: /^(1|true|yes)$/i.test(env.CHATBOT_ALLOW_DEMO_AUTH?.trim() ?? ""),
    attachmentsDir: fromRoot(env.CHATBOT_ATTACHMENTS_DIR?.trim() || ".data/attachments"),
    maxAttachmentBytes: Math.round(Number(env.CHATBOT_MAX_ATTACHMENT_MB ?? 10) * 1024 * 1024),
    extraOrigins: (env.CHATBOT_EXTRA_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    logLevel: env.CHATBOT_LOG_LEVEL?.trim() || "info",
  };
}

/**
 * Resolve secret references used in projects.json: "env:NAME" (environment variable) or "file:path" (a file, relative to
 * the repository root, for example a mounted secret). Plain strings pass through. Missing values resolve to undefined.
 */
export function resolveSecret(value: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!value) return undefined;
  if (value.startsWith("env:")) return env[value.slice(4)] || undefined;
  if (value.startsWith("file:")) {
    const file = path.isAbsolute(value.slice(5)) ? value.slice(5) : path.join(REPO_ROOT, value.slice(5));
    try {
      return readFileSync(file, "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  }
  return value;
}

/** Resolve a path from projects.json (relative to the base directory, see REPO_ROOT). */
export function repoPath(p: string): string {
  return path.isAbsolute(p) ? p : path.join(REPO_ROOT, p);
}

/**
 * Data-lifecycle schedule from the environment (docs/DATA_LIFECYCLE.md):
 *   CHATBOT_RETENTION_INTERVAL_MINUTES  how often activated retention policies run (default 60; 0 = never on a timer,
 *                                       only via `chatbot-server retention run`)
 *   CHATBOT_RETENTION_BATCH             conversations per batch (default 100)
 *   CHATBOT_RETENTION_MAX_BATCHES       batches per run (default 10)
 *   CHATBOT_CLEANUP_INTERVAL_SECONDS    file clean-up poll (default 30; deletions also wake it at once)
 */
export function readLifecycleEnv(env: NodeJS.ProcessEnv = process.env): {
  retentionIntervalMs?: number;
  retentionBatch?: number;
  retentionMaxBatches?: number;
  cleanupIntervalMs?: number;
} {
  const num = (name: string, min: number, max: number): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}, not "${raw}"`);
    return n;
  };
  const minutes = num("CHATBOT_RETENTION_INTERVAL_MINUTES", 0, 10_080);
  const seconds = num("CHATBOT_CLEANUP_INTERVAL_SECONDS", 1, 86_400);
  return {
    retentionIntervalMs: minutes === undefined ? undefined : minutes * 60_000,
    retentionBatch: num("CHATBOT_RETENTION_BATCH", 1, 10_000),
    retentionMaxBatches: num("CHATBOT_RETENTION_MAX_BATCHES", 1, 1_000),
    cleanupIntervalMs: seconds === undefined ? undefined : seconds * 1000,
  };
}
