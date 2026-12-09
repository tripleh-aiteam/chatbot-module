/**
 * Delegation to upstream services (a project's own search endpoint or backend).
 *
 * Contract (see docs/SECURITY.md, "Upstream delegation"):
 *   Authorization: Bearer <assertion>
 *   The assertion is a JWT signed by THIS server with the project's configured private key:
 *     header  { alg, kid?, typ: "JWT" }
 *     claims  iss  configured issuer (default "triple-h-chatbot")
 *             aud  the configured audience of THIS upstream only
 *             sub  verified subject          tenant  verified tenant     project  project id
 *             roles, groups (verified)       method  jwt | delegated | service | demo
 *             iat, exp (ttl, default 60 s), jti (unique)
 *   The upstream MUST verify signature, iss, aud, exp and enforce its own document permissions for sub/tenant/groups.
 *
 * The browser's own token is never forwarded: upstreams only ever see an assertion minted for them.
 */
import { createPrivateKey, randomUUID, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import { resolveSecret } from "../config.js";
import type { UpstreamIdentityConfig } from "../projects.js";
import type { Principal } from "./types.js";

type Signed = Extract<UpstreamIdentityConfig, { mode: "signed-assertion" }>;

const keyCache = new Map<string, KeyObject>();

function signingKey(ref: string): KeyObject {
  let k = keyCache.get(ref);
  if (k) return k;
  const pem = resolveSecret(ref);
  if (!pem) throw new Error(`the signing key ${ref} is empty or missing`);
  k = createPrivateKey(pem);
  keyCache.set(ref, k);
  return k;
}

export async function signAssertion(cfg: Signed, principal: Principal, purpose: "search" | "access-check" | "chat" | "tool"): Promise<string> {
  const ttl = cfg.ttlSeconds ?? 60;
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenant: principal.tenantId,
    project: principal.projectId,
    roles: principal.roles,
    groups: principal.groups,
    method: principal.method,
    purpose,
  })
    .setProtectedHeader({ alg: cfg.alg, typ: "JWT", ...(cfg.kid ? { kid: cfg.kid } : {}) })
    .setIssuer(cfg.issuer ?? "triple-h-chatbot")
    .setAudience(cfg.audience)
    .setSubject(principal.subject)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .setJti(randomUUID())
    .sign(signingKey(cfg.signingKey));
}

/** Headers for one upstream call: static configured headers + the assertion (only for signed-assertion mode). */
export async function upstreamIdentityHeaders(identity: UpstreamIdentityConfig | undefined, principal: Principal | undefined, purpose: "search" | "access-check" | "chat" | "tool"): Promise<Record<string, string>> {
  if (!identity || identity.mode === "none") return {};
  if (!principal) throw new Error("no verified principal for the upstream assertion");
  return { authorization: `Bearer ${await signAssertion(identity, principal, purpose)}` };
}
