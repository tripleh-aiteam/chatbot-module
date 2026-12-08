/**
 * Test identity provider: real key pairs and real signed tokens (jose), a JWKS endpoint that can rotate keys, and
 * fictional users. Nothing here is used outside tests.
 */
import { exportJWK, exportSPKI, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import Fastify, { type FastifyInstance } from "fastify";
import type { ProjectConfig } from "../src/projects.js";
import { ORIGIN, project } from "./helpers.js";

export const ISSUER = "https://idp.test.invalid";
export const AUDIENCE = "triple-h-chatbot";

export interface TestKey {
  kid: string;
  alg: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
  spki: string;
}

export async function makeKey(kid: string, alg: "ES256" | "RS256" | "ES384" = "ES256"): Promise<TestKey> {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg, use: "sig" };
  return { kid, alg, privateKey, publicJwk, spki: await exportSPKI(publicKey) };
}

export interface TokenOptions {
  key: TestKey;
  sub?: string;
  tenant?: string;
  projects?: string[] | string;
  roles?: string[];
  groups?: string[];
  issuer?: string;
  audience?: string;
  expiresIn?: number; // seconds from now (negative = already expired)
  notBefore?: number; // seconds from now
  extra?: Record<string, unknown>;
  alg?: string;
  kid?: string | null;
}

export async function signToken(o: TokenOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = { chatbot_projects: o.projects ?? ["secure"], roles: o.roles ?? ["contributor"], groups: o.groups ?? [], ...o.extra };
  if (o.tenant !== undefined) claims.tenant = o.tenant;
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: o.alg ?? o.key.alg, ...(o.kid === null ? {} : { kid: o.kid ?? o.key.kid }) })
    .setIssuer(o.issuer ?? ISSUER)
    .setAudience(o.audience ?? AUDIENCE)
    .setSubject(o.sub ?? "alice")
    .setIssuedAt(now)
    .setExpirationTime(now + (o.expiresIn ?? 300));
  if (o.notBefore !== undefined) jwt.setNotBefore(now + o.notBefore);
  return jwt.sign(o.key.privateKey);
}

/** Fictional users. alice/bob/carol: tenant acme; mallory: tenant globex; dana: acme but not a member. */
export const USERS: Record<string, { sub: string; tenant: string; roles: string[]; groups: string[] }> = {
  alice: { sub: "alice", tenant: "acme", roles: ["contributor"], groups: ["team-orion"] },
  bob: { sub: "bob", tenant: "acme", roles: ["contributor"], groups: ["team-nova"] },
  carol: { sub: "carol", tenant: "acme", roles: ["contributor", "admin"], groups: ["team-orion"] },
  reader: { sub: "rita", tenant: "acme", roles: [], groups: [] },
  mallory: { sub: "mallory", tenant: "globex", roles: ["contributor", "admin"], groups: ["team-nova"] },
};

/** A JWKS server whose key list can be changed (rotation). */
export async function jwksServer(keys: TestKey[]) {
  let published = keys;
  let fetches = 0;
  let down = false;
  const app: FastifyInstance = Fastify();
  app.get("/jwks.json", async (_req, reply) => {
    fetches++;
    if (down) return reply.code(503).send("down");
    return { keys: published.map((k) => k.publicJwk) };
  });
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  return {
    url: `${base}/jwks.json`,
    publish(next: TestKey[]) {
      published = next;
    },
    setDown(v: boolean) {
      down = v;
    },
    fetches: () => fetches,
    close: () => app.close(),
  };
}

/** A verified project that trusts the given public key (PEM in an env variable). */
export function secureProject(envVar: string, over: Partial<ProjectConfig> = {}): ProjectConfig {
  return project({
    id: "secure",
    name: "Secure",
    allowedOrigins: [ORIGIN],
    allowBrowserIngest: true,
    auth: { kind: "verified", jwt: { issuer: ISSUER, audience: AUDIENCE, algorithms: ["ES256"], publicKey: `env:${envVar}` } },
    ...over,
  });
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
