/**
 * Server-side identity. Resolves a verified Principal for a request to one project, or fails closed.
 *
 * Three explicit modes (per project, projects.json "auth"):
 *  - verified + jwt:      Authorization: Bearer <user token>. Signature checked against a configured public key / JWKS
 *                         with an algorithm allowlist; issuer, audience, exp, nbf (and optional max age) enforced.
 *                         Membership: the token's projects claim must list the project. Cryptography is done by `jose`.
 *  - verified + services: Authorization: Bearer <service key> from a trusted host backend, configured on THIS project
 *                         only. The backend may name a user with x-chatbot-on-behalf-of (never accepted from browsers).
 *  - demo:                UNVERIFIED x-chatbot-user. Refused unless CHATBOT_ENV=development and CHATBOT_ALLOW_DEMO_AUTH.
 *
 * A project id in the URL is never proof of membership, and x-chatbot-user is ignored by verified projects.
 */
import { createHash, createPublicKey, timingSafeEqual, type KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { USER_HEADER } from "@triple-h/chatbot/protocol";
import { createLocalJWKSet, createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { repoPath, resolveSecret } from "../config.js";
import type { JwtAuthConfig, ProjectConfig, ProjectRegistry, ServiceAuthConfig, VerifiedAuthConfig } from "../projects.js";
import { AuthError, type Principal } from "./types.js";

export * from "./types.js";

export const DELEGATION_HEADER = "x-chatbot-on-behalf-of";
export const DELEGATION_ROLES_HEADER = "x-chatbot-on-behalf-of-roles";
export const DELEGATION_GROUPS_HEADER = "x-chatbot-on-behalf-of-groups";

export interface AuthPolicy {
  environment: "development" | "production";
  allowDemoAuth: boolean;
}

type Headers = Record<string, string | string[] | undefined>;

const SUBJECT = /^[\w.@:+|-]{1,256}$/;
const NAME = /^[\w.:@-]{1,64}$/;
const DEMO_USER = /^[\w.@:+-]{1,128}$/;
const MAX_LIST = 50;

const INVALID = "The access token is missing, invalid or expired.";

/**
 * Check the whole registry against the deployment policy before the server accepts any request. Throws one error
 * listing every problem (fail closed: a misconfigured project stops the start, it is never silently opened).
 */
export function assertAuthPolicy(projects: ProjectRegistry, policy: AuthPolicy): void {
  const problems: string[] = [];
  for (const p of projects.all()) {
    if ([p.provider, ...(p.fallbacks ?? [])].some((c) => c.kind === "mock" && c.faults) && policy.environment !== "development") {
      problems.push(`project "${p.id}": provider.faults (fault injection) is development-only and is refused in production`);
    }
    if (p.voice?.transcription?.faults && policy.environment !== "development") {
      problems.push(`project "${p.id}": voice.transcription.faults (simulated transcription failures) is development-only and is refused in production`);
    }
    if (p.devLifecycleControls && policy.environment !== "development") {
      problems.push(`project "${p.id}": devLifecycleControls (simulated clean-up failures, back-dating) is development-only and is refused in production`);
    }
    if (p.auth.kind === "demo") {
      if (policy.environment !== "development") problems.push(`project "${p.id}" uses demo identity, which is refused when CHATBOT_ENV=production`);
      else if (!policy.allowDemoAuth) problems.push(`project "${p.id}" uses demo identity: set CHATBOT_ALLOW_DEMO_AUTH=true (development only) or configure verified auth`);
      continue;
    }
    const j = p.auth.jwt;
    if (j) {
      if (j.devOnly && policy.environment === "production") problems.push(`project "${p.id}": auth.jwt is marked devOnly (development fixture keys) and is refused in production`);
      if (j.jwksUrl) {
        const raw = resolveSecret(j.jwksUrl);
        let url: URL | null = null;
        try {
          url = raw ? new URL(raw) : null;
        } catch {
          url = null;
        }
        if (!url) problems.push(`project "${p.id}": auth.jwt.jwksUrl does not resolve to a URL`);
        else if (url.protocol !== "https:" && !(policy.environment === "development" && isLoopback(url.hostname))) {
          problems.push(`project "${p.id}": auth.jwt.jwksUrl must use https (plain http is only accepted for loopback in development)`);
        }
      }
      if (j.jwksFile && !existsSync(repoPath(j.jwksFile))) problems.push(`project "${p.id}": auth.jwt.jwksFile ${j.jwksFile} does not exist${j.devOnly ? " (run: npm run auth:dev-setup)" : ""}`);
      if (j.publicKey) {
        try {
          loadPublicKey(j.publicKey);
        } catch (e) {
          problems.push(`project "${p.id}": auth.jwt.publicKey: ${(e as Error).message}${j.devOnly ? " (run: npm run auth:dev-setup)" : ""}`);
        }
      }
    }
    for (const s of p.auth.services ?? []) {
      if (!serviceKeys(s).length) problems.push(`project "${p.id}": service "${s.id}" has no keys (${s.keys} is empty or missing)`);
    }
  }
  if (problems.length) throw new Error(`Authentication is not configured safely:\n  - ${problems.join("\n  - ")}`);
}

export class Authenticator {
  private readonly keys = new Map<string, JWTVerifyGetKey | KeyObject>();

  constructor(private readonly policy: AuthPolicy) {}

  /** Resolve the caller for `project`. Throws AuthError (401/403/503). */
  async authenticate(project: ProjectConfig, headers: Headers): Promise<Principal> {
    const auth = project.auth;
    if (auth.kind === "demo") return this.demo(project, headers);
    const token = bearer(headers);
    if (!token) throw new AuthError(401, "unauthenticated", INVALID, "no bearer credential");

    const service = matchService(auth, token);
    if (service) return this.fromService(project, auth, service, headers);
    if (!auth.jwt) throw new AuthError(401, "unauthenticated", INVALID, "unknown service key and no jwt configured");
    return this.fromJwt(project, auth, auth.jwt, token);
  }

  private demo(project: ProjectConfig, headers: Headers): Principal {
    // Defence in depth: assertAuthPolicy already refused to start otherwise.
    if (this.policy.environment !== "development" || !this.policy.allowDemoAuth) {
      throw new AuthError(401, "unauthenticated", INVALID, "demo identity is disabled by policy");
    }
    const raw = first(headers[USER_HEADER]);
    if (raw !== undefined && raw !== "" && !DEMO_USER.test(raw)) throw new AuthError(401, "invalid_user", `${USER_HEADER} has invalid characters.`, "bad demo user header");
    const roles = project.auth.kind === "demo" ? (project.auth.roles ?? ["contributor"]) : [];
    return { subject: `demo:${raw || "anonymous"}`, tenantId: "demo", projectId: project.id, roles, groups: [], method: "demo", demo: true };
  }

  private fromService(project: ProjectConfig, auth: VerifiedAuthConfig, svc: ServiceAuthConfig, headers: Headers): Principal {
    // Service keys belong on servers. A browser request carrying one means the key leaked: refuse it.
    if (headers.origin) throw new AuthError(401, "unauthenticated", INVALID, `service "${svc.id}" key used from a browser origin`);
    const tenantId = svc.tenant ?? auth.tenant ?? "default";
    const onBehalf = first(headers[DELEGATION_HEADER]);
    if (onBehalf === undefined) {
      return { subject: `service:${svc.id}`, tenantId, projectId: project.id, roles: cleanList(svc.roles ?? []), groups: [], method: "service", demo: false, serviceId: svc.id };
    }
    if (!svc.allowDelegation) throw new AuthError(403, "forbidden", "This credential may not act for users.", `service "${svc.id}" is not allowed to delegate`);
    if (!SUBJECT.test(onBehalf) || onBehalf.startsWith("service:") || onBehalf.startsWith("demo:")) {
      throw new AuthError(401, "unauthenticated", "The delegated user id is invalid.", "invalid delegated subject");
    }
    const allowedRoles = new Set(svc.delegatedRoles ?? []);
    const roles = splitList(first(headers[DELEGATION_ROLES_HEADER])).filter((r) => allowedRoles.has(r));
    const groups = svc.allowGroups ? splitList(first(headers[DELEGATION_GROUPS_HEADER])) : [];
    return { subject: onBehalf, tenantId, projectId: project.id, roles, groups, method: "delegated", demo: false, serviceId: svc.id };
  }

  private async fromJwt(project: ProjectConfig, auth: VerifiedAuthConfig, j: JwtAuthConfig, token: string): Promise<Principal> {
    let payload: JWTPayload;
    try {
      const key = this.keyFor(project, j);
      const options = {
        issuer: j.issuer,
        audience: j.audience,
        algorithms: j.algorithms,
        clockTolerance: j.clockToleranceSeconds ?? 30,
        maxTokenAge: j.maxTokenAgeSeconds,
        requiredClaims: ["exp", "sub"],
      };
      // `key` is either a key-set resolver (JWKS) or one public key; jose verifies with either.
      payload = (typeof key === "function" ? await jwtVerify(token, key, options) : await jwtVerify(token, key, options)).payload;
    } catch (e) {
      throw mapJoseError(e);
    }
    const subject = payload.sub;
    if (typeof subject !== "string" || !SUBJECT.test(subject) || subject.startsWith("service:") || subject.startsWith("demo:")) {
      throw new AuthError(401, "unauthenticated", INVALID, "subject claim is missing or invalid");
    }
    const claims = j.claims ?? {};
    const tenantClaim = payload[claims.tenant ?? "tenant"];
    if (tenantClaim !== undefined && (typeof tenantClaim !== "string" || !NAME.test(tenantClaim))) {
      throw new AuthError(401, "unauthenticated", INVALID, "tenant claim is invalid");
    }
    if (auth.tenant && tenantClaim !== auth.tenant) {
      throw new AuthError(403, "not_a_member", "You do not have access to this project.", `tenant ${String(tenantClaim)} is not ${auth.tenant}`);
    }
    const tenantId = auth.tenant ?? (tenantClaim as string | undefined) ?? "default";
    const projects = claimList(payload[claims.projects ?? "chatbot_projects"]);
    if (!projects.includes(project.id)) throw new AuthError(403, "not_a_member", "You do not have access to this project.", "project not in the token's projects claim");
    return {
      subject,
      tenantId,
      projectId: project.id,
      roles: claimList(payload[claims.roles ?? "roles"]),
      groups: claimList(payload[claims.groups ?? "groups"]),
      method: "jwt",
      demo: false,
      expiresAt: typeof payload.exp === "number" ? payload.exp * 1000 : undefined,
    };
  }

  private keyFor(project: ProjectConfig, j: JwtAuthConfig): JWTVerifyGetKey | KeyObject {
    let key = this.keys.get(project.id);
    if (key) return key;
    if (j.jwksUrl) {
      const url = resolveSecret(j.jwksUrl);
      if (!url) throw new AuthError(503, "auth_unavailable", "Sign-in could not be checked right now.", "jwksUrl does not resolve");
      key = createRemoteJWKSet(new URL(url), {
        cacheMaxAge: j.jwks?.cacheMaxAgeMs ?? 10 * 60_000,
        cooldownDuration: j.jwks?.cooldownMs ?? 30_000,
        timeoutDuration: j.jwks?.timeoutMs ?? 5_000,
      });
    } else if (j.jwksFile) {
      key = createLocalJWKSet(JSON.parse(readFileSync(repoPath(j.jwksFile), "utf8")));
    } else {
      key = loadPublicKey(j.publicKey!);
    }
    this.keys.set(project.id, key);
    return key;
  }
}

function loadPublicKey(ref: string): KeyObject {
  const pem = resolveSecret(ref);
  if (!pem) throw new Error(`${ref} is empty or missing`);
  const key = createPublicKey(pem);
  if (key.type !== "public") throw new Error("not a public key");
  return key;
}

function mapJoseError(e: unknown): AuthError {
  if (e instanceof AuthError) return e;
  if (e instanceof joseErrors.JWTExpired) return new AuthError(401, "token_expired", "The access token has expired. Sign in again.", "token expired");
  if (e instanceof joseErrors.JWKSTimeout) return new AuthError(503, "auth_unavailable", "Sign-in could not be checked right now.", "JWKS request timed out");
  if (e instanceof joseErrors.JOSEError) return new AuthError(401, "unauthenticated", INVALID, `${e.code}: ${e.message}`);
  // Network errors while fetching the key set (the identity provider is unreachable): not the user's fault, retryable.
  return new AuthError(503, "auth_unavailable", "Sign-in could not be checked right now.", `key resolution failed: ${(e as Error)?.message}`);
}

function matchService(auth: VerifiedAuthConfig, token: string): ServiceAuthConfig | null {
  const given = createHash("sha256").update(token).digest();
  let match: ServiceAuthConfig | null = null;
  for (const s of auth.services ?? []) {
    for (const k of serviceKeys(s)) {
      // compare digests: constant time and length-independent
      if (timingSafeEqual(given, createHash("sha256").update(k).digest()) && !match) match = s;
    }
  }
  return match;
}

function serviceKeys(s: ServiceAuthConfig): string[] {
  return (resolveSecret(s.keys) ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length >= 24);
}

function bearer(headers: Headers): string | undefined {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(first(headers.authorization) ?? "");
  return m?.[1];
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function splitList(v: string | undefined): string[] {
  return cleanList((v ?? "").split(","));
}

function claimList(v: unknown): string[] {
  if (typeof v === "string") return cleanList(v.split(/[\s,]+/));
  if (Array.isArray(v)) return cleanList(v.filter((x): x is string => typeof x === "string"));
  return [];
}

function cleanList(list: string[]): string[] {
  return [...new Set(list.map((x) => x.trim()).filter((x) => NAME.test(x)))].slice(0, MAX_LIST);
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}
