/**
 * Application awareness (2.8): what a project's application offers, and which of it a given user may use.
 *
 * A project may declare `app`:
 *   menu   pages of the host application (id, label, internal path, optional roles)
 *   tools  operations the assistant may PROPOSE (typed parameters, optional roles, run in the browser or on the
 *          project's own server, confirmation)
 *
 * Rules (docs/ACTIONS.md):
 * - The model only ever proposes. Nothing runs without a click, and the server checks every proposal twice: when the
 *   answer is made (unknown, hidden or malformed proposals are dropped) and again when the user clicks (current roles,
 *   current configuration).
 * - Parameters are validated against the tool's declaration; unknown parameters are refused, never passed on.
 * - A project without `app` behaves as before 2.8 (any well-formed action; the host decides what it does).
 * Nothing here is specific to one application: every name, path and role comes from the project's configuration.
 */
import type { ChatAction } from "@triple-h/chatbot/protocol";
import type { Principal } from "./auth/types.js";
import type { ProjectConfig, ProviderConfig, UpstreamIdentityConfig } from "./projects.js";

export type Localized = string | { en?: string; ko?: string };

export interface MenuEntry {
  /** Lowercase letters, digits, dashes and underscores. */
  id: string;
  label: Localized;
  /** Internal path of the host application ("/reports"). */
  path: string;
  description?: string;
  /** Visible only to users with at least one of these roles. Omit: everyone in the project. */
  roles?: string[];
}

export interface ParamSpec {
  type: "string" | "number" | "integer" | "boolean";
  description?: string;
  required?: boolean;
  enum?: (string | number)[];
  /** Strings: most characters (default 200, at most 2000). */
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface ToolConfig {
  /** Lowercase letters, digits and underscores; not "open_page" (reserved for navigation). */
  name: string;
  label: Localized;
  description: string;
  params?: Record<string, ParamSpec>;
  roles?: string[];
  /** "client": the host page runs it (registered `commands`). "server": this server calls `server.url`. */
  run: "client" | "server";
  /** Show the exact parameters and ask before running. Default: true for server tools, false for client tools. */
  confirm?: boolean;
  /** For run "server": the project's own endpoint, called with a signed assertion for the clicking user. */
  server?: { url: string; identity: UpstreamIdentityConfig; timeoutMs?: number };
}

export interface AppConfig {
  menu?: MenuEntry[];
  tools?: ToolConfig[];
}

export const OPEN_PAGE = "open_page";
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MENU_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PARAM = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

export function text(l: Localized, language: "en" | "ko" = "en"): string {
  if (typeof l === "string") return l;
  return l[language] ?? l.en ?? l.ko ?? "";
}

function visibleTo(roles: string[] | undefined, principal: Principal): boolean {
  return !roles?.length || roles.some((r) => principal.roles.includes(r));
}

export function visibleMenu(project: ProjectConfig, principal: Principal): MenuEntry[] {
  return (project.app?.menu ?? []).filter((m) => visibleTo(m.roles, principal));
}

export function visibleTools(project: ProjectConfig, principal: Principal): ToolConfig[] {
  return (project.app?.tools ?? []).filter((t) => visibleTo(t.roles, principal));
}

export const needsConfirm = (t: ToolConfig) => t.confirm ?? t.run === "server";

// ------------------------------------------------------------------------------------------------ configuration
export function validateApp(app: AppConfig, where: string): void {
  if (!app || typeof app !== "object") throw new Error(`${where}: app must be an object`);
  const label = (l: unknown) => typeof l === "string" ? !!l.trim() : !!l && typeof l === "object" && Object.values(l).some((v) => typeof v === "string" && v.trim());
  if (app.menu !== undefined) {
    if (!Array.isArray(app.menu) || app.menu.length > 100) throw new Error(`${where}: app.menu must be a list of at most 100 entries`);
    const ids = new Set<string>();
    for (const m of app.menu) {
      const w = `${where}: app.menu "${(m as { id?: string })?.id ?? "?"}"`;
      if (!m || typeof m.id !== "string" || !MENU_ID.test(m.id)) throw new Error(`${w}: id must be lowercase letters, digits, - or _`);
      if (ids.has(m.id)) throw new Error(`${w}: duplicate id`);
      ids.add(m.id);
      if (!label(m.label)) throw new Error(`${w}: label is required`);
      if (typeof m.path !== "string" || !m.path.startsWith("/") || m.path.startsWith("//") || m.path.length > 300 || /\s/.test(m.path)) {
        throw new Error(`${w}: path must be an internal path such as "/reports"`);
      }
      roleList(m.roles, w);
    }
  }
  if (app.tools !== undefined) {
    if (!Array.isArray(app.tools) || app.tools.length > 30) throw new Error(`${where}: app.tools must be a list of at most 30 tools`);
    const names = new Set<string>();
    for (const t of app.tools) {
      const w = `${where}: app.tools "${(t as { name?: string })?.name ?? "?"}"`;
      if (!t || typeof t.name !== "string" || !NAME.test(t.name)) throw new Error(`${w}: name must be lowercase letters, digits and _`);
      if (t.name === OPEN_PAGE) throw new Error(`${w}: "${OPEN_PAGE}" is reserved for navigation`);
      if (names.has(t.name)) throw new Error(`${w}: duplicate name`);
      names.add(t.name);
      if (!label(t.label)) throw new Error(`${w}: label is required`);
      if (typeof t.description !== "string" || !t.description.trim() || t.description.length > 500) throw new Error(`${w}: description is required (at most 500 characters)`);
      if (t.run !== "client" && t.run !== "server") throw new Error(`${w}: run must be "client" or "server"`);
      if (t.confirm !== undefined && typeof t.confirm !== "boolean") throw new Error(`${w}: confirm must be true or false`);
      roleList(t.roles, w);
      const params = t.params ?? {};
      if (typeof params !== "object" || Array.isArray(params) || Object.keys(params).length > 10) throw new Error(`${w}: params must be an object with at most 10 parameters`);
      for (const [k, s] of Object.entries(params)) {
        const pw = `${w}: params.${k}`;
        if (!PARAM.test(k)) throw new Error(`${pw}: names are letters, digits and _`);
        if (!s || !["string", "number", "integer", "boolean"].includes(s.type)) throw new Error(`${pw}: type must be string, number, integer or boolean`);
        if (s.enum !== undefined && (!Array.isArray(s.enum) || !s.enum.length || s.enum.length > 50)) throw new Error(`${pw}: enum must list 1 to 50 values`);
        if (s.maxLength !== undefined && !(Number.isInteger(s.maxLength) && s.maxLength >= 1 && s.maxLength <= 2000)) throw new Error(`${pw}: maxLength must be 1..2000`);
      }
      if (t.run === "server") {
        if (!t.server || typeof t.server.url !== "string") throw new Error(`${w}: a server tool needs server.url`);
        try {
          const u = new URL(t.server.url);
          if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
        } catch {
          throw new Error(`${w}: server.url must be an http(s) URL`);
        }
        const id = t.server.identity;
        if (!id || id.mode !== "signed-assertion") throw new Error(`${w}: server.identity must be "signed-assertion" (the tool acts for the clicking user)`);
        if (t.server.timeoutMs !== undefined && !(Number.isInteger(t.server.timeoutMs) && t.server.timeoutMs >= 500 && t.server.timeoutMs <= 60_000)) {
          throw new Error(`${w}: server.timeoutMs must be 500..60000`);
        }
      } else if (t.server) {
        throw new Error(`${w}: server is only for run "server"`);
      }
    }
  }
}

function roleList(r: unknown, w: string) {
  if (r !== undefined && (!Array.isArray(r) || r.some((x) => typeof x !== "string" || !x))) throw new Error(`${w}: roles must be a list of role names`);
}

/** Lets `server.url` be "env:NAME" (resolved at load), like other upstream URLs. */
export function resolveAppUrls(app: AppConfig | undefined, fix: (v: string, field: string) => string | undefined): AppConfig | undefined {
  if (!app?.tools) return app;
  return { ...app, tools: app.tools.map((t, i) => (t?.server?.url ? { ...t, server: { ...t.server, url: fix(t.server.url, `app.tools[${i}].server.url`)! } } : t)) };
}

// ------------------------------------------------------------------------------------------------ parameters
export type ParamCheck = { ok: true; params: Record<string, string | number | boolean> } | { ok: false; reason: string };

/** Checks `input` against the declaration. Unknown parameters are refused (not dropped), so nothing unseen runs. */
export function checkParams(tool: ToolConfig, input: unknown): ParamCheck {
  const specs = tool.params ?? {};
  const given = input === undefined || input === null ? {} : input;
  if (typeof given !== "object" || Array.isArray(given)) return { ok: false, reason: "parameters must be an object" };
  const out: Record<string, string | number | boolean> = {};
  for (const k of Object.keys(given)) if (!(k in specs)) return { ok: false, reason: `unknown parameter "${k}"` };
  for (const [k, s] of Object.entries(specs)) {
    const v = (given as Record<string, unknown>)[k];
    if (v === undefined || v === null || v === "") {
      if (s.required) return { ok: false, reason: `"${k}" is required` };
      continue;
    }
    if (s.type === "string") {
      if (typeof v !== "string") return { ok: false, reason: `"${k}" must be text` };
      if (v.length > (s.maxLength ?? 200)) return { ok: false, reason: `"${k}" is too long` };
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)) return { ok: false, reason: `"${k}" contains control characters` };
    } else if (s.type === "boolean") {
      if (typeof v !== "boolean") return { ok: false, reason: `"${k}" must be true or false` };
    } else {
      if (typeof v !== "number" || !Number.isFinite(v)) return { ok: false, reason: `"${k}" must be a number` };
      if (s.type === "integer" && !Number.isInteger(v)) return { ok: false, reason: `"${k}" must be a whole number` };
      if (s.minimum !== undefined && v < s.minimum) return { ok: false, reason: `"${k}" is below ${s.minimum}` };
      if (s.maximum !== undefined && v > s.maximum) return { ok: false, reason: `"${k}" is above ${s.maximum}` };
    }
    if (s.enum && !s.enum.includes(v as string | number)) return { ok: false, reason: `"${k}" is not one of the allowed values` };
    out[k] = v as string | number | boolean;
  }
  return { ok: true, params: out };
}

// ------------------------------------------------------------------------------------------------ actions
export type Authorization = { ok: true; action: ChatAction } | { ok: false; reason: string };

const pathOnly = (to: string) => to.split(/[?#]/)[0];

/**
 * Is this (already sanitized) action allowed for this user in this project now? Returns the action as it may be
 * offered: tool actions get the declared label, `run` and `confirm`, and validated parameters.
 */
export function authorizeAction(project: ProjectConfig, principal: Principal, action: ChatAction, language: "en" | "ko" = "en"): Authorization {
  const app = project.app;
  if (!app) return { ok: true, action }; // before 2.8: the host decides
  if (action.type === "suggest_replies") return { ok: true, action };
  if (action.type === "navigate") {
    if (action.external) return { ok: false, reason: "links outside the application are not offered by this project" };
    if (!app.menu) return { ok: true, action };
    const entry = visibleMenu(project, principal).find((m) => m.path === pathOnly(action.to));
    if (!entry) return { ok: false, reason: `"${pathOnly(action.to)}" is not a page this user may open` };
    return { ok: true, action: { ...action, label: action.label ?? text(entry.label, language) } };
  }
  if (!app.tools) return { ok: true, action };
  const tool = visibleTools(project, principal).find((t) => t.name === action.command);
  if (!tool) return { ok: false, reason: `"${action.command}" is not a tool this user may use` };
  const p = checkParams(tool, action.params);
  if (!p.ok) return { ok: false, reason: `"${action.command}": ${p.reason}` };
  return {
    ok: true,
    action: { type: "ui_command", command: tool.name, params: p.params, label: text(tool.label, language), run: tool.run, confirm: needsConfirm(tool) },
  };
}

/** A model's tool call, turned into a proposed action (not yet authorized). */
export function actionFromToolCall(project: ProjectConfig, principal: Principal, name: string, args: unknown): ChatAction | null {
  if (name === OPEN_PAGE) {
    const page = (args as { page?: unknown } | null)?.page;
    const entry = visibleMenu(project, principal).find((m) => m.id === page);
    return entry ? { type: "navigate", to: entry.path } : null;
  }
  if (!NAME.test(name)) return null;
  return { type: "ui_command", command: name, params: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {} };
}

// ------------------------------------------------------------------------------------------------ what the model is told
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}

/** Tool definitions for models that support tool calling: open_page (the visible menu) plus the visible tools. */
export function toolSpecs(project: ProjectConfig, principal: Principal): ToolSpec[] {
  const out: ToolSpec[] = [];
  const menu = visibleMenu(project, principal);
  if (menu.length) {
    out.push({
      name: OPEN_PAGE,
      description: "Offer the user a button that opens a page of this application. Only when the user wants to go there.",
      parameters: { type: "object", properties: { page: { type: "string", enum: menu.map((m) => m.id), description: "The page id" } }, required: ["page"], additionalProperties: false },
    });
  }
  for (const t of visibleTools(project, principal)) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [k, s] of Object.entries(t.params ?? {})) {
      properties[k] = { type: s.type, ...(s.description ? { description: s.description } : {}), ...(s.enum ? { enum: s.enum } : {}), ...(s.minimum !== undefined ? { minimum: s.minimum } : {}), ...(s.maximum !== undefined ? { maximum: s.maximum } : {}), ...(s.type === "string" ? { maxLength: s.maxLength ?? 200 } : {}) };
      if (s.required) required.push(k);
    }
    out.push({ name: t.name, description: `${t.description} (Only proposes it: the user must click${needsConfirm(t) ? " and confirm" : ""}.)`, parameters: { type: "object", properties, required, additionalProperties: false } });
  }
  return out;
}

/** Whether this provider is sent tool definitions (2.8.1). */
export function providerSupportsTools(c: ProviderConfig): boolean {
  return c.kind !== "http" && c.tools !== false;
}

/**
 * Tool calling across the project's chain (2.8.1): "all" models can call tools, only "some" (the others answer in
 * text without buttons), or "none" (pages and tools are only described in text; no buttons are proposed).
 */
export function toolCalling(p: ProjectConfig): "all" | "some" | "none" {
  const all = [p.provider, ...(p.fallbacks ?? [])].map(providerSupportsTools);
  return all.every(Boolean) ? "all" : all.some(Boolean) ? "some" : "none";
}

const clip = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n) : "");

/**
 * The application block of the system prompt: the pages and tools this user may use, and the page they are on (from
 * the host's `context.path` / `context.title`, treated as data). Null for projects without `app`.
 */
export function appPromptBlock(project: ProjectConfig, principal: Principal, context: Record<string, unknown> | undefined, language: "en" | "ko"): string | null {
  if (!project.app) return null;
  const lines: string[] = ["APPLICATION (what this application offers this user; propose actions only from this list):"];
  const menu = visibleMenu(project, principal);
  if (menu.length) {
    lines.push("Pages:");
    for (const m of menu) lines.push(`- ${m.id}: ${text(m.label, language)} (${m.path})${m.description ? ` - ${clip(m.description, 200)}` : ""}`);
  }
  const tools = visibleTools(project, principal);
  if (tools.length) {
    lines.push("Tools (you can only propose them; the user decides):");
    for (const t of tools) lines.push(`- ${t.name}: ${clip(t.description, 300)}`);
  }
  // 2.8.1: a chain whose models cannot call tools must not pretend to offer buttons
  if (toolCalling(project) === "none") lines.push("You cannot open pages or run tools in this chat. If the user wants one, tell them which page or tool to use in the application itself.");
  const path = clip(context?.path, 300);
  if (path.startsWith("/")) {
    const here = menu.find((m) => m.path === pathOnly(path));
    const title = clip(context?.title, 120);
    lines.push(`The user is on: ${here ? `${here.id} (${text(here.label, language)})` : title || "a page"} at ${path}`);
  }
  return lines.join("\n");
}
