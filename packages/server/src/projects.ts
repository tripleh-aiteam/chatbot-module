/**
 * Project registry. Each consuming application (Digital Twin, Law Agent, LRT, Meeting Agent, …) is one project with its
 * own provider, knowledge (RAG) source, prompt and allowed browser origins. Loaded from a JSON file (projects.json).
 *
 * Secrets never live in the file: header values and keys use "env:VARIABLE" references resolved on the server.
 */
import { readFileSync } from "node:fs";
import type { PersistenceInfo, ProjectInfo } from "@triple-h/chatbot/protocol";

export type ProviderConfig =
  | { kind: "mock"; delayMs?: number }
  | { kind: "ollama"; baseUrl?: string; model: string; options?: Record<string, unknown> }
  | { kind: "openai-compatible"; baseUrl: string; model: string; apiKey?: string; extraBody?: Record<string, unknown> }
  | {
      /** Adapter to an EXISTING project backend (FastAPI or anything HTTP). The project keeps its own model code. */
      kind: "http";
      url: string;
      /**
       * legacy-talk : POST a 1.x TalkRequest, expect a 1.x TalkResponse JSON ({ reply, action? }).
       * json        : POST the generic adapter body, read the reply at `replyPath` (default "reply").
       * sse-text    : POST the generic adapter body, read text deltas from `data:` lines of an SSE stream.
       * openai-stream: POST an OpenAI chat-completions body, read `choices[0].delta.content` from SSE.
       */
      format: "legacy-talk" | "json" | "sse-text" | "openai-stream";
      replyPath?: string;
      actionsPath?: string;
      model?: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
    };

export type EmbeddingConfig =
  | { kind: "mock"; dims?: number }
  | { kind: "ollama"; baseUrl?: string; model: string }
  | { kind: "openai-compatible"; baseUrl: string; model: string; apiKey?: string };

export type RagConfig =
  | { kind: "none" }
  /** Built-in store: pgvector + full-text in PostgreSQL (or the demo memory store in memory mode). */
  | { kind: "builtin"; topK?: number; embeddings?: EmbeddingConfig }
  /** Adapter to an EXISTING project search endpoint (for example Digital Twin's /api/rag/search). */
  | {
      kind: "http";
      url: string;
      topK?: number;
      queryField?: string;
      topKField?: string;
      resultsPath?: string;
      map?: { sourceId?: string; title?: string; snippet?: string; url?: string; score?: string };
      headers?: Record<string, string>;
      timeoutMs?: number;
    };

export interface ProjectConfig {
  id: string;
  name: string;
  description?: string;
  greeting?: { en?: string; ko?: string };
  suggestions?: string[];
  systemPrompt?: string;
  allowedOrigins: string[];
  provider: ProviderConfig;
  rag: RagConfig;
  attachments?: { enabled: boolean; allowedTypes?: string[] };
  /** "bearer": requests need Authorization: Bearer <token>; tokens come from an env variable (comma-separated). */
  auth?: { kind: "none" } | { kind: "bearer"; tokens: string };
  historyMessages?: number;
  rateLimitPerMinute?: number;
  /** Allow POST /documents from browsers (default false: ingest is server-to-server only). */
  allowBrowserIngest?: boolean;
}

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class ProjectRegistry {
  private readonly byId = new Map<string, ProjectConfig>();

  constructor(projects: ProjectConfig[], extraOrigins: string[] = []) {
    for (const p of projects) {
      validateProject(p);
      if (this.byId.has(p.id)) throw new Error(`projects: duplicate id "${p.id}"`);
      this.byId.set(p.id, { ...p, allowedOrigins: [...new Set([...p.allowedOrigins, ...extraOrigins])] });
    }
  }

  static fromFile(file: string, extraOrigins: string[] = []): ProjectRegistry {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new Error(`Could not read the projects file ${file}: ${(e as Error).message}`);
    }
    const list = (parsed as { projects?: unknown }).projects;
    if (!Array.isArray(list)) throw new Error(`${file}: expected { "projects": [ … ] }`);
    return new ProjectRegistry(list as ProjectConfig[], extraOrigins);
  }

  get(id: string): ProjectConfig | undefined {
    return this.byId.get(id);
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }

  all(): ProjectConfig[] {
    return [...this.byId.values()];
  }

  /** Union of every project's origins (for endpoints that are not project-scoped, such as /v1/health). */
  anyOriginAllowed(origin: string): boolean {
    return this.all().some((p) => p.allowedOrigins.includes(origin));
  }
}

function validateProject(p: ProjectConfig): void {
  const where = `project "${(p as { id?: string })?.id ?? "?"}"`;
  if (!p || typeof p !== "object") throw new Error("projects: every entry must be an object");
  if (typeof p.id !== "string" || !ID.test(p.id)) throw new Error(`${where}: id must be lowercase letters, digits and dashes`);
  if (typeof p.name !== "string" || !p.name) throw new Error(`${where}: name is required`);
  if (!Array.isArray(p.allowedOrigins)) throw new Error(`${where}: allowedOrigins must be an array (may be empty)`);
  for (const o of p.allowedOrigins) {
    if (o === "*") throw new Error(`${where}: "*" is not allowed in allowedOrigins; list the real origins`);
  }
  const kinds = ["mock", "ollama", "openai-compatible", "http"];
  if (!p.provider || !kinds.includes(p.provider.kind)) throw new Error(`${where}: provider.kind must be one of ${kinds.join(", ")}`);
  if (p.provider.kind === "http" && !["legacy-talk", "json", "sse-text", "openai-stream"].includes(p.provider.format)) {
    throw new Error(`${where}: provider.format must be legacy-talk, json, sse-text or openai-stream`);
  }
  if ((p.provider.kind === "ollama" || p.provider.kind === "openai-compatible") && !p.provider.model) {
    throw new Error(`${where}: provider.model is required for ${p.provider.kind}`);
  }
  if (!p.rag || !["none", "builtin", "http"].includes(p.rag.kind)) throw new Error(`${where}: rag.kind must be none, builtin or http`);
  if (p.rag.kind === "http" && !p.rag.url) throw new Error(`${where}: rag.url is required for http`);
}

export function publicProjectInfo(p: ProjectConfig, persistence: PersistenceInfo): ProjectInfo {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    greeting: p.greeting,
    suggestions: p.suggestions,
    features: {
      streaming: true,
      rag: p.rag.kind !== "none",
      attachments: p.attachments?.enabled ?? false,
      persistence,
    },
    provider: { kind: p.provider.kind, model: "model" in p.provider ? p.provider.model : undefined },
  };
}
