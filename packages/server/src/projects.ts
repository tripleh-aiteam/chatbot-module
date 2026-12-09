/**
 * Project registry. Each consuming application is one project with its
 * own provider, knowledge (RAG) source, prompt and allowed browser origins. Loaded from a JSON file (projects.json).
 *
 * Secrets never live in the file: header values and keys use "env:VARIABLE" references resolved on the server.
 */
import { readFileSync } from "node:fs";
import { resolveSecret } from "./config.js";
import { validateOcr, type OcrConfig } from "./attachments/ocr.js";
import { resolveAppUrls, validateApp, type AppConfig } from "./app-registry.js";
import { publicVoiceInfo, validateVoice, type VoiceConfig } from "./voice/config.js";
import type { PersistenceInfo, ProjectInfo } from "@triple-h/chatbot/protocol";

/**
 * How a project establishes identity.
 *  - demo:     UNVERIFIED identity from the x-chatbot-user header. Only starts when CHATBOT_ENV=development and
 *              CHATBOT_ALLOW_DEMO_AUTH=true. Never use it for real data.
 *  - verified: signed user tokens (jwt) and/or trusted host backends (services). Requests without valid identity fail.
 */
export type AuthConfig = { kind: "demo"; roles?: string[] } | VerifiedAuthConfig;

export interface VerifiedAuthConfig {
  kind: "verified";
  /** Fixed tenant for this project. When set, a token's tenant claim must equal it. */
  tenant?: string;
  jwt?: JwtAuthConfig;
  services?: ServiceAuthConfig[];
}

export interface JwtAuthConfig {
  issuer: string;
  audience: string;
  /** Asymmetric algorithms only (RS*, PS*, ES*, EdDSA). Required: there is no default. */
  algorithms: string[];
  /** Exactly one key source. jwksUrl is fetched lazily and cached; https is required outside development. */
  jwksUrl?: string;
  /** Local JWKS file (read at start; restart to rotate). */
  jwksFile?: string;
  /** SPKI PEM public key, "env:NAME" or "file:path". */
  publicKey?: string;
  /** Development fixture keys: refused when CHATBOT_ENV=production. */
  devOnly?: boolean;
  clockToleranceSeconds?: number;
  maxTokenAgeSeconds?: number;
  claims?: { tenant?: string; projects?: string; roles?: string; groups?: string };
  jwks?: { cacheMaxAgeMs?: number; cooldownMs?: number; timeoutMs?: number };
}

/** A trusted host backend (server-to-server). Its key is project-scoped: it only works for the project listing it. */
export interface ServiceAuthConfig {
  id: string;
  /** "env:NAME" or "file:path"; comma-separated keys allow rotation. */
  keys: string;
  /** Allow acting for a user via x-chatbot-on-behalf-of (never from browsers). */
  allowDelegation?: boolean;
  /** Roles the service has when it acts as itself (for example a connector that ingests shared documents). */
  roles?: string[];
  /** The only roles a delegated user may be given (taken from x-chatbot-on-behalf-of-roles, filtered by this list). */
  delegatedRoles?: string[];
  /** Accept x-chatbot-on-behalf-of-groups from this service. */
  allowGroups?: boolean;
  /** Tenant of the users this service may speak for. Defaults to the project's tenant, then "default". */
  tenant?: string;
}

/**
 * Identity sent to an upstream service (project search or project backend).
 *  - signed-assertion: a short-lived JWT signed by THIS server for THIS upstream (audience), carrying the verified
 *    principal. The upstream must verify it and enforce its own document permissions.
 *  - none: the upstream receives no user identity. Allowed only when declared, and only for upstreams that hold no
 *    per-user data.
 */
export type UpstreamIdentityConfig =
  | {
      mode: "signed-assertion";
      audience: string;
      issuer?: string;
      /** PKCS#8 PEM private key: "env:NAME" or "file:path". */
      signingKey: string;
      alg: "ES256" | "ES384" | "EdDSA" | "RS256" | "PS256";
      kid?: string;
      ttlSeconds?: number;
    }
  | { mode: "none" };

export interface KnowledgePolicy {
  /** Roles that may add documents (always owner-private unless they also may share). Default contributor, admin. */
  ingestRoles?: string[];
  /** Roles that may make a document visible to the whole project. Default admin. */
  publishRoles?: string[];
  /** Roles that may manage (unpublish, delete) project-visible documents they do not own. Default admin. */
  adminRoles?: string[];
}

/**
 * Settings every provider accepts (2.7, docs/PROVIDERS.md).
 * location: where prompts go. Defaults: mock and ollama "local"; openai-compatible and http "remote"; anthropic and
 *   gemini are always "remote". Declare "local" only for a service on infrastructure you control.
 * contextWindow: the provider is skipped for prompts that do not fit. maxOutputTokens: passed to the provider.
 * timeouts: firstTokenMs (default 120000) until the first text; idleMs (default 60000) between pieces.
 * tools (2.8.1): false when this model cannot call tools (many small local models cannot). Default true for mock,
 *   ollama, openai-compatible, anthropic and gemini; an "http" project backend never receives tools.
 */
export interface ProviderCommon {
  location?: "local" | "remote";
  tools?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  timeouts?: { firstTokenMs?: number; idleMs?: number };
}

export type ProviderConfig = ProviderCommon & ProviderKindConfig;

export type ProviderKindConfig =
  /**
   * faults (DEVELOPMENT ONLY, refused in production): messages containing [slow] answer slowly, [fail] fail after a
   * partial answer, [fail-once] fail the first time only, [hold] pauses 25 s after the first piece. Used by the local queue review page and tests.
   */
  | { kind: "mock"; delayMs?: number; faults?: boolean }
  | { kind: "ollama"; baseUrl?: string; model: string; options?: Record<string, unknown> }
  | { kind: "openai-compatible"; baseUrl: string; model: string; apiKey?: string; extraBody?: Record<string, unknown> }
  /** Native Anthropic Messages API (2.7). apiKey must be "env:NAME" or "file:PATH". */
  | { kind: "anthropic"; model: string; apiKey: string; baseUrl?: string }
  /** Native Google Gemini API (2.7). apiKey must be "env:NAME" or "file:PATH". */
  | { kind: "gemini"; model: string; apiKey: string; baseUrl?: string }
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
      identity?: UpstreamIdentityConfig;
    };

export type EmbeddingConfig =
  | { kind: "mock"; dims?: number }
  | { kind: "ollama"; baseUrl?: string; model: string }
  | { kind: "openai-compatible"; baseUrl: string; model: string; apiKey?: string };

export type RagConfig =
  | { kind: "none" }
  /** Built-in store: pgvector + full-text in PostgreSQL (or the demo memory store in memory mode). */
  | { kind: "builtin"; topK?: number; embeddings?: EmbeddingConfig }
  /** Adapter to an EXISTING project search endpoint (the host application's own search service). */
  | {
      kind: "http";
      url: string;
      topK?: number;
      queryField?: string;
      topKField?: string;
      resultsPath?: string;
      /** Field paths in each result. `text` (full passage for the model), `page`, `section` and `effectiveAt` are 2.5. */
      map?: { sourceId?: string; title?: string; snippet?: string; text?: string; url?: string; score?: string; page?: string; section?: string; effectiveAt?: string };
      headers?: Record<string, string>;
      timeoutMs?: number;
      /** Required for verified projects: how the upstream learns who is searching. */
      identity?: UpstreamIdentityConfig;
      /**
       * Optional: POST { source_ids } -> { accessible: [ids] } with the same identity. Lets the server keep earlier
       * answers that used upstream sources in the model's history; without it, such answers are withheld.
       */
      accessCheckUrl?: string;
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
  /** Tried in order when the provider fails before its first text (2.7). Not "http". At most 4. */
  fallbacks?: ProviderConfig[];
  /**
   * localOnly: every provider (and fallback) must be "local"; the project refuses to load otherwise.
   * retries (0-3, default 0): same-provider retries for retryable errors before the first text.
   * remoteFallbackWithContext (default false): allow a REMOTE fallback for calls that carry retrieved knowledge or
   *   attachments. cooldown: skip a provider after `failures` failures in a row (default 3) for `ms` (default 30000).
   */
  providerPolicy?: { localOnly?: boolean; retries?: number; remoteFallbackWithContext?: boolean; cooldown?: { failures?: number; ms?: number } };
  /** Daily token budgets (2.7), counted from provider usage or estimated; UTC days. Past a budget: 429 budget_exceeded. */
  budget?: { dailyTokensPerUser?: number; dailyTokensPerProject?: number };
  /** The host application's pages and tools (2.8; see docs/ACTIONS.md). Omit: actions behave as before 2.8. */
  app?: AppConfig;
  /** Voice input and read-aloud (2.9; docs/VOICE.md). Omit: no voice. */
  voice?: VoiceConfig;
  rag: RagConfig;
  /**
   * File uploads. `allowedTypes` defaults to text, PDF, DOCX, XLSX, PPTX and PNG/JPEG/WebP. `maxChars` (default 20000,
   * 1000–200000): most characters of one file given to the model. `pdf`: reading limits. `ocr`: optional OCR service
   * for images (off by default; see docs/FILES.md).
   */
  attachments?: {
    enabled: boolean;
    allowedTypes?: string[];
    maxChars?: number;
    pdf?: { timeoutMs?: number; maxPages?: number };
    ocr?: OcrConfig;
  };
  /** Required. See AuthConfig. */
  auth: AuthConfig;
  knowledge?: KnowledgePolicy;
  historyMessages?: number;
  /**
   * Model-aware context budget (2.5, see docs/RAG.md). `window`: the model's context window in tokens (default 8192).
   * `answerTokens`: kept free for the answer (default 1024). `evidenceTokens`: most tokens of retrieved passages
   * (default 2500). Earlier conversation gets what is left, newest first.
   */
  context?: { window?: number; answerTokens?: number; evidenceTokens?: number };
  /**
   * Retrieval behaviour (2.5). `followUpQuery` (default true): a short or referring follow-up ("how much is it?") is
   * searched together with the previous user message. The model still answers the user's own words.
   */
  retrieval?: { followUpQuery?: boolean };
  rateLimitPerMinute?: number;
  /** Allow document management from browsers (default false: server-to-server only). Identity is required either way. */
  allowBrowserIngest?: boolean;
  /** Message queue: most pending (not yet started) messages per conversation (default 10, server-enforced). */
  queue?: { maxPending?: number };
  /**
   * Automatic expiry (2.3). Absent or enabled: false = no automatic expiry. A policy only runs after an operator ran
   * `chatbot-server retention plan` and `retention activate` for exactly this policy (see docs/DATA_LIFECYCLE.md).
   */
  retention?: RetentionConfig;
  /**
   * DEVELOPMENT ONLY (refused when CHATBOT_ENV=production): the review page's lifecycle controls (simulated clean-up
   * failures, back-dating fictional conversations, retention dry run / activation from the browser).
   */
  devLifecycleControls?: boolean;
}

export interface RetentionConfig {
  /** Conversations whose last meaningful activity is older than maxAgeDays are deleted (same path as a user's delete). */
  conversations?: { enabled: boolean; maxAgeDays?: number };
  /** Uploads never linked to any message, older than maxAgeHours, are deleted. */
  unattachedUploads?: { enabled: boolean; maxAgeHours?: number };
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

  static fromFile(file: string | string[], extraOrigins: string[] = []): ProjectRegistry {
    const all: ProjectConfig[] = [];
    for (const f of Array.isArray(file) ? file : [file]) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(f, "utf8"));
      } catch (e) {
        throw new Error(`Could not read the projects file ${f}: ${(e as Error).message}`);
      }
      const list = (parsed as { projects?: unknown }).projects;
      if (!Array.isArray(list)) throw new Error(`${f}: expected { "projects": [ … ] }`);
      all.push(...(list as ProjectConfig[]).map(resolveUrlRefs));
    }
    return new ProjectRegistry(all, extraOrigins);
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

/**
 * Upstream URLs may be written "env:NAME" (resolved once at load), so one projects file works on whatever port a
 * development service actually got. A reference that does not resolve is an error: never a silent fallback.
 */
function resolveUrlRefs(p: ProjectConfig): ProjectConfig {
  const fix = (v: string | undefined, field: string) => {
    if (!v?.startsWith("env:")) return v;
    const out = resolveSecret(v);
    if (!out) throw new Error(`project "${p?.id ?? "?"}": ${field} ${v} is not set`);
    return out;
  };
  if (!p || typeof p !== "object") return p;
  const out = { ...p };
  if (p.rag?.kind === "http") out.rag = { ...p.rag, url: fix(p.rag.url, "rag.url")!, accessCheckUrl: fix(p.rag.accessCheckUrl, "rag.accessCheckUrl") };
  if (p.provider?.kind === "http") out.provider = { ...p.provider, url: fix(p.provider.url, "provider.url")! };
  // model base URLs (2.7), for the provider and each fallback
  const base = (c: ProviderConfig, field: string): ProviderConfig =>
    c && typeof c === "object" && "baseUrl" in c && typeof c.baseUrl === "string" ? ({ ...c, baseUrl: fix(c.baseUrl, `${field}.baseUrl`) } as ProviderConfig) : c;
  if (p.provider) out.provider = base(out.provider, "provider");
  if (Array.isArray(p.fallbacks)) out.fallbacks = p.fallbacks.map((f, i) => base(f, `fallbacks[${i}]`));
  if (p.app && typeof p.app === "object") out.app = resolveAppUrls(p.app, (v, field) => fix(v, field));
  if (p.voice?.transcription && typeof p.voice.transcription === "object" && typeof p.voice.transcription.url === "string") {
    out.voice = { ...p.voice, transcription: { ...p.voice.transcription, url: fix(p.voice.transcription.url, "voice.transcription.url") } };
  }
  if (p.attachments?.ocr && typeof p.attachments.ocr === "object") {
    out.attachments = { ...p.attachments, ocr: { ...p.attachments.ocr, url: fix(p.attachments.ocr.url, "attachments.ocr.url")! } };
  }
  return out;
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
  if (!p.provider || typeof p.provider !== "object") throw new Error(`${where}: provider is required`);
  validateProvider(p.provider, `${where}: provider`, true);
  validateProviderPolicy(p, where);
  if (p.queue?.maxPending !== undefined && (!Number.isInteger(p.queue.maxPending) || p.queue.maxPending < 1 || p.queue.maxPending > 100)) {
    throw new Error(`${where}: queue.maxPending must be an integer from 1 to 100`);
  }
  validateRetention(p, where);
  validateContext(p, where);
  validateAttachments(p, where);
  validateVoice(p, where);
  if (!p.rag || !["none", "builtin", "http"].includes(p.rag.kind)) throw new Error(`${where}: rag.kind must be none, builtin or http`);
  if (p.rag.kind === "http" && !p.rag.url) throw new Error(`${where}: rag.url is required for http`);
  validateAuth(p, where);
}

const PROVIDER_KINDS = ["mock", "ollama", "openai-compatible", "anthropic", "gemini", "http"];

/** Where prompts sent to this provider go (explicit `location`, or the kind's default). */
export function providerLocation(c: ProviderConfig): "local" | "remote" {
  if (c.kind === "anthropic" || c.kind === "gemini") return "remote";
  if (c.location) return c.location;
  return c.kind === "mock" || c.kind === "ollama" ? "local" : "remote";
}

function validateProvider(c: ProviderConfig, label: string, primary: boolean): void {
  const int = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
  if (!c || typeof c !== "object" || !PROVIDER_KINDS.includes(c.kind)) throw new Error(`${label}.kind must be one of ${PROVIDER_KINDS.join(", ")}`);
  if (!primary && c.kind === "http") throw new Error(`${label}: an "http" project backend cannot be a fallback`);
  if (c.kind === "http" && !["legacy-talk", "json", "sse-text", "openai-stream"].includes(c.format)) {
    throw new Error(`${label}.format must be legacy-talk, json, sse-text or openai-stream`);
  }
  if ((c.kind === "ollama" || c.kind === "openai-compatible" || c.kind === "anthropic" || c.kind === "gemini") && !c.model) {
    throw new Error(`${label}.model is required for ${c.kind}`);
  }
  if ((c.kind === "anthropic" || c.kind === "gemini") && !(typeof c.apiKey === "string" && /^(env|file):./.test(c.apiKey))) {
    throw new Error(`${label}.apiKey must be "env:NAME" or "file:PATH" (keys never live in the projects file)`);
  }
  if (c.location !== undefined && c.location !== "local" && c.location !== "remote") throw new Error(`${label}.location must be "local" or "remote"`);
  if (c.tools !== undefined && typeof c.tools !== "boolean") throw new Error(`${label}.tools must be true or false`);
  if (c.kind === "http" && c.tools === true) throw new Error(`${label}: an "http" project backend cannot receive tools`);
  if ((c.kind === "anthropic" || c.kind === "gemini") && c.location === "local") throw new Error(`${label}: ${c.kind} is a remote service; location cannot be "local"`);
  if (!int(c.contextWindow, 1024, 2_000_000)) throw new Error(`${label}.contextWindow must be an integer from 1024 to 2000000`);
  if (!int(c.maxOutputTokens, 16, 200_000)) throw new Error(`${label}.maxOutputTokens must be an integer from 16 to 200000`);
  if (c.timeouts !== undefined) {
    if (!c.timeouts || typeof c.timeouts !== "object") throw new Error(`${label}.timeouts must be an object`);
    if (!int(c.timeouts.firstTokenMs, 1000, 600_000)) throw new Error(`${label}.timeouts.firstTokenMs must be an integer from 1000 to 600000`);
    if (!int(c.timeouts.idleMs, 1000, 600_000)) throw new Error(`${label}.timeouts.idleMs must be an integer from 1000 to 600000`);
  }
}

function validateProviderPolicy(p: ProjectConfig, where: string): void {
  const int = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
  if (p.fallbacks !== undefined) {
    if (!Array.isArray(p.fallbacks) || p.fallbacks.length > 4) throw new Error(`${where}: fallbacks must be a list of at most 4 providers`);
    p.fallbacks.forEach((f, i) => validateProvider(f, `${where}: fallbacks[${i}]`, false));
  }
  const pol = p.providerPolicy;
  if (pol !== undefined) {
    if (!pol || typeof pol !== "object") throw new Error(`${where}: providerPolicy must be an object`);
    if (!int(pol.retries, 0, 3)) throw new Error(`${where}: providerPolicy.retries must be an integer from 0 to 3`);
    if (pol.cooldown !== undefined) {
      if (!int(pol.cooldown.failures, 1, 20)) throw new Error(`${where}: providerPolicy.cooldown.failures must be an integer from 1 to 20`);
      if (!int(pol.cooldown.ms, 1000, 3_600_000)) throw new Error(`${where}: providerPolicy.cooldown.ms must be an integer from 1000 to 3600000`);
    }
    if (pol.localOnly) {
      const remote = [p.provider, ...(p.fallbacks ?? [])].map((c, i) => ({ c, i })).filter(({ c }) => providerLocation(c) === "remote");
      if (remote.length) {
        throw new Error(
          `${where}: providerPolicy.localOnly is set, but ${remote.map(({ c, i }) => (i === 0 ? `provider (${c.kind})` : `fallbacks[${i - 1}] (${c.kind})`)).join(", ")} is remote`,
        );
      }
    }
  }
  const b = p.budget;
  if (b !== undefined) {
    if (!b || typeof b !== "object") throw new Error(`${where}: budget must be an object`);
    if (!int(b.dailyTokensPerUser, 1000, 1_000_000_000)) throw new Error(`${where}: budget.dailyTokensPerUser must be an integer from 1000 to 1000000000`);
    if (!int(b.dailyTokensPerProject, 1000, 10_000_000_000)) throw new Error(`${where}: budget.dailyTokensPerProject must be an integer from 1000 to 10000000000`);
  }
}

function validateAttachments(p: ProjectConfig, where: string): void {
  const a = p.attachments;
  if (a === undefined) return;
  const int = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
  if (!a || typeof a !== "object" || typeof a.enabled !== "boolean") throw new Error(`${where}: attachments.enabled must be true or false`);
  if (a.allowedTypes !== undefined && (!Array.isArray(a.allowedTypes) || !a.allowedTypes.every((t) => typeof t === "string"))) {
    throw new Error(`${where}: attachments.allowedTypes must be a list of content types`);
  }
  if (!int(a.maxChars, 1000, 200_000)) throw new Error(`${where}: attachments.maxChars must be an integer from 1000 to 200000`);
  if (a.pdf !== undefined) {
    if (!a.pdf || typeof a.pdf !== "object") throw new Error(`${where}: attachments.pdf must be an object`);
    if (!int(a.pdf.timeoutMs, 1000, 120_000)) throw new Error(`${where}: attachments.pdf.timeoutMs must be an integer from 1000 to 120000`);
    if (!int(a.pdf.maxPages, 1, 2000)) throw new Error(`${where}: attachments.pdf.maxPages must be an integer from 1 to 2000`);
  }
  validateOcr(a.ocr, where);
}

function validateContext(p: ProjectConfig, where: string): void {
  const c = p.context;
  if (c !== undefined) {
    const int = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
    if (!c || typeof c !== "object") throw new Error(`${where}: context must be an object`);
    if (!int(c.window, 1024, 2_000_000)) throw new Error(`${where}: context.window must be an integer from 1024 to 2000000`);
    if (!int(c.answerTokens, 64, 200_000)) throw new Error(`${where}: context.answerTokens must be an integer from 64 to 200000`);
    if (!int(c.evidenceTokens, 0, 1_000_000)) throw new Error(`${where}: context.evidenceTokens must be an integer from 0 to 1000000`);
    if ((c.answerTokens ?? 1024) >= (c.window ?? 8192)) throw new Error(`${where}: context.answerTokens must be smaller than context.window`);
  }
  const fq = p.retrieval?.followUpQuery;
  if (fq !== undefined && typeof fq !== "boolean") throw new Error(`${where}: retrieval.followUpQuery must be true or false`);
}

function validateRetention(p: ProjectConfig, where: string): void {
  if (p.devLifecycleControls !== undefined && typeof p.devLifecycleControls !== "boolean") throw new Error(`${where}: devLifecycleControls must be true or false`);
  const r = p.retention;
  if (r === undefined) return;
  if (!r || typeof r !== "object") throw new Error(`${where}: retention must be an object`);
  const c = r.conversations;
  if (c !== undefined) {
    if (typeof c?.enabled !== "boolean") throw new Error(`${where}: retention.conversations.enabled must be true or false (explicit)`);
    if (c.enabled && !(Number.isInteger(c.maxAgeDays) && c.maxAgeDays! >= 1 && c.maxAgeDays! <= 3650)) {
      throw new Error(`${where}: retention.conversations.maxAgeDays must be an integer from 1 to 3650`);
    }
  }
  const u = r.unattachedUploads;
  if (u !== undefined) {
    if (typeof u?.enabled !== "boolean") throw new Error(`${where}: retention.unattachedUploads.enabled must be true or false (explicit)`);
    if (u.enabled && !(Number.isInteger(u.maxAgeHours) && u.maxAgeHours! >= 1 && u.maxAgeHours! <= 8760)) {
      throw new Error(`${where}: retention.unattachedUploads.maxAgeHours must be an integer from 1 to 8760`);
    }
  }
}

export const ASYMMETRIC_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "Ed25519"];
const NAME = /^[\w.:@-]{1,64}$/;

function validateAuth(p: ProjectConfig, where: string): void {
  const auth = p.auth as AuthConfig | { kind?: string } | undefined;
  if (!auth || typeof auth !== "object") {
    throw new Error(`${where}: "auth" is required. Use { "kind": "verified", … } (see INTEGRATION.md), or { "kind": "demo" } for a local demo.`);
  }
  if (auth.kind === "none" || auth.kind === "bearer") {
    throw new Error(`${where}: auth.kind "${auth.kind}" was removed in 2.1: it never verified who the user is. See MIGRATION.md ("2.0 -> 2.1").`);
  }
  if (auth.kind === "demo") {
    for (const r of (auth as { roles?: string[] }).roles ?? []) if (!NAME.test(r)) throw new Error(`${where}: invalid demo role "${r}"`);
  } else if (auth.kind === "verified") {
    const v = auth as VerifiedAuthConfig;
    if (!v.jwt && !v.services?.length) throw new Error(`${where}: a verified project needs auth.jwt and/or auth.services`);
    if (v.tenant !== undefined && !NAME.test(v.tenant)) throw new Error(`${where}: invalid auth.tenant`);
    if (v.jwt) {
      const j = v.jwt;
      if (!j.issuer || !j.audience) throw new Error(`${where}: auth.jwt needs issuer and audience`);
      if (!Array.isArray(j.algorithms) || !j.algorithms.length) throw new Error(`${where}: auth.jwt.algorithms must list the accepted algorithms`);
      for (const a of j.algorithms) {
        if (!ASYMMETRIC_ALGORITHMS.includes(a)) throw new Error(`${where}: auth.jwt.algorithms: "${a}" is not allowed (asymmetric algorithms only)`);
      }
      const sources = [j.jwksUrl, j.jwksFile, j.publicKey].filter(Boolean).length;
      if (sources !== 1) throw new Error(`${where}: auth.jwt needs exactly one of jwksUrl, jwksFile, publicKey`);
      if (j.clockToleranceSeconds !== undefined && !(j.clockToleranceSeconds >= 0 && j.clockToleranceSeconds <= 300)) {
        throw new Error(`${where}: auth.jwt.clockToleranceSeconds must be between 0 and 300`);
      }
    }
    const ids = new Set<string>();
    for (const s of v.services ?? []) {
      if (!s || !NAME.test(s.id ?? "")) throw new Error(`${where}: every auth.services entry needs a valid id`);
      if (ids.has(s.id)) throw new Error(`${where}: duplicate service id "${s.id}"`);
      ids.add(s.id);
      if (typeof s.keys !== "string" || !/^(env|file):/.test(s.keys)) throw new Error(`${where}: service "${s.id}": keys must be an "env:NAME" or "file:path" reference`);
      if (s.tenant && v.tenant && s.tenant !== v.tenant) throw new Error(`${where}: service "${s.id}": tenant differs from the project's tenant`);
    }
  } else {
    throw new Error(`${where}: auth.kind must be "verified" or "demo"`);
  }

  const verified = auth.kind === "verified";
  const checkIdentity = (id: UpstreamIdentityConfig | undefined, what: string) => {
    if (!id) {
      if (verified) throw new Error(`${where}: ${what}.identity is required for verified projects ("signed-assertion", or "none" for upstreams without per-user data)`);
      return;
    }
    if (id.mode === "none") return;
    if (id.mode !== "signed-assertion") throw new Error(`${where}: ${what}.identity.mode must be "signed-assertion" or "none"`);
    if (!id.audience) throw new Error(`${where}: ${what}.identity.audience is required`);
    if (!/^(env|file):/.test(id.signingKey ?? "")) throw new Error(`${where}: ${what}.identity.signingKey must be an "env:" or "file:" reference`);
    if (!["ES256", "ES384", "EdDSA", "RS256", "PS256"].includes(id.alg)) throw new Error(`${where}: ${what}.identity.alg is not supported`);
    if (id.ttlSeconds !== undefined && !(id.ttlSeconds > 0 && id.ttlSeconds <= 300)) throw new Error(`${where}: ${what}.identity.ttlSeconds must be 1..300`);
  };
  if (p.provider.kind === "http") {
    checkIdentity(p.provider.identity, "provider");
    if (p.provider.identity?.mode === "signed-assertion" && Object.keys(p.provider.headers ?? {}).some((h) => h.toLowerCase() === "authorization")) {
      throw new Error(`${where}: provider.headers must not set authorization when the signed assertion is used`);
    }
  }
  if (p.rag.kind === "http") {
    checkIdentity(p.rag.identity, "rag");
    if (p.rag.identity?.mode === "signed-assertion" && Object.keys(p.rag.headers ?? {}).some((h) => h.toLowerCase() === "authorization")) {
      throw new Error(`${where}: rag.headers must not set authorization when the signed assertion is used`);
    }
    if (p.rag.accessCheckUrl && p.rag.identity?.mode !== "signed-assertion") throw new Error(`${where}: rag.accessCheckUrl needs the signed-assertion identity`);
  }
  if (p.app !== undefined) {
    validateApp(p.app, where);
    for (const t of p.app.tools ?? []) if (t.run === "server") checkIdentity(t.server!.identity, `app.tools "${t.name}".server`);
  }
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
      ...(publicVoiceInfo(p) ? { voice: publicVoiceInfo(p) } : {}),
    },
    provider: { kind: p.provider.kind, model: "model" in p.provider ? p.provider.model : undefined },
    auth:
      p.auth.kind === "demo"
        ? { mode: "demo", methods: [] }
        : { mode: "verified", methods: [...(p.auth.jwt ? (["jwt"] as const) : []), ...(p.auth.services?.length ? (["service"] as const) : [])] },
  };
}
