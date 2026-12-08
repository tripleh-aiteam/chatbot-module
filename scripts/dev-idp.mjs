#!/usr/bin/env node
/**
 * DEVELOPMENT ONLY: a fictional identity provider + a fictional host backend for the local review pages.
 *
 * Why this exists: the review pages must exercise REAL server-side verification. A user switcher in a page cannot
 * grant identity on its own; it asks this process, which signs a real short-lived token with the fixture key made by
 * `npm run auth:dev-setup`. The chatbot API verifies that token exactly as it would verify a real company's token
 * (issuer, audience, algorithm allowlist, expiry, JWKS key id).
 *
 *   GET  /jwks.json                 public keys (what the API trusts)
 *   GET  /token?user=alice&variant= a signed token for a FICTIONAL user (variants make deliberately bad tokens)
 *   POST /rotate                    publish the next signing key (key rotation without restarting the API)
 *   POST /backend/chat              acts as a project's trusted backend (server-to-server delegation)
 *   GET  /health
 *
 * Loopback only. Refuses CHATBOT_ENV=production. Never logs tokens or keys.
 */
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importJWK, SignJWT } from "jose";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, ".data", "dev-auth");
if ((process.env.CHATBOT_ENV ?? "").trim() === "production") {
  console.error("dev-idp refuses to run with CHATBOT_ENV=production.");
  process.exit(1);
}
if (!existsSync(path.join(dir, "service.key"))) {
  console.error("No development sign-in keys. Run: npm run auth:dev-setup");
  process.exit(1);
}

export const ISSUER = "https://dev-idp.invalid/triple-h-review";
export const AUDIENCE = "triple-h-chatbot-review";
const host = process.env.CHATBOT_HOST || "127.0.0.1";
const port = Number(process.env.CHATBOT_DEV_IDP_PORT || 4313);
const apiUrl = (process.env.CHATBOT_DEV_API_URL || "http://127.0.0.1:4311").replace(/\/$/, "");
const users = JSON.parse(readFileSync(path.join(root, "scripts", "dev-auth-users.json"), "utf8")).users;

const readJwk = (f) => JSON.parse(readFileSync(path.join(dir, f), "utf8"));
const keys = [readJwk("idp-1.private.jwk.json"), readJwk("idp-2.private.jwk.json")];
const rogue = readJwk("rogue.private.jwk.json");
const serviceKey = readFileSync(path.join(dir, "service.key"), "utf8").trim();
let active = 0; // index of the signing key; rotation publishes the next one (and keeps the previous during overlap)
let published = [0];

const publicPart = ({ d: _d, ...pub }) => pub;
const loopbackOrigin = (o) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o ?? "");

async function sign(user, variant) {
  const now = Math.floor(Date.now() / 1000);
  const ttl = variant === "short" ? 20 : 600;
  let jwk = keys[active];
  if (variant === "unknown-key") jwk = rogue;
  const claims = { tenant: user.tenant, chatbot_projects: user.projects, roles: user.roles, groups: user.groups, name: user.name };
  const builder = (alg, kid) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg, kid, typ: "JWT" })
      .setIssuer(variant === "wrong-iss" ? "https://evil.invalid/" : ISSUER)
      .setAudience(variant === "wrong-aud" ? "some-other-app" : AUDIENCE)
      .setSubject(user.sub)
      .setIssuedAt(variant === "expired" ? now - 1200 : now)
      .setExpirationTime(variant === "expired" ? now - 600 : now + ttl);
  if (variant === "hs256") return builder("HS256", "hs").sign(new TextEncoder().encode("a-shared-secret-the-server-must-never-accept-000"));
  const token = await builder("ES256", jwk.kid).sign(await importJWK(jwk, "ES256"));
  if (variant !== "tampered") return token;
  // Same signature, edited payload (claims to be carol, the admin): must fail verification.
  const [h, , s] = token.split(".");
  const p = Buffer.from(JSON.stringify({ ...claims, roles: ["contributor", "admin"], sub: "carol", iss: ISSUER, aud: AUDIENCE, iat: now, exp: now + ttl })).toString("base64url");
  return `${h}.${p}.${s}`;
}

function send(res, status, body, origin) {
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (loopbackOrigin(origin)) Object.assign(headers, { "access-control-allow-origin": origin, vary: "origin" });
  res.writeHead(status, headers).end(JSON.stringify(body));
}

async function readBody(req) {
  let raw = "";
  for await (const c of req) {
    raw += c;
    if (raw.length > 64_000) throw new Error("body too large");
  }
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const url = new URL(req.url ?? "/", `http://${host}`);
  try {
    if (req.method === "OPTIONS") {
      if (!loopbackOrigin(origin)) return res.writeHead(403).end();
      return res
        .writeHead(204, { "access-control-allow-origin": origin, "access-control-allow-methods": "GET,POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" })
        .end();
    }
    if (url.pathname === "/health") return send(res, 200, { ok: true, kind: "FICTIONAL development identity provider", issuer: ISSUER, activeKey: keys[active].kid }, origin);
    if (url.pathname === "/jwks.json") return send(res, 200, { keys: published.map((i) => publicPart(keys[i])) }, origin);
    if (url.pathname === "/users") return send(res, 200, Object.fromEntries(Object.entries(users).map(([id, u]) => [id, { name: u.name, tenant: u.tenant, projects: u.projects, roles: u.roles, groups: u.groups }])), origin);
    if (url.pathname === "/token" && req.method === "GET") {
      const user = users[url.searchParams.get("user") ?? ""];
      if (!user) return send(res, 404, { error: "unknown fictional user" }, origin);
      const variant = url.searchParams.get("variant") ?? "valid";
      if (!["valid", "short", "expired", "wrong-aud", "wrong-iss", "tampered", "unknown-key", "hs256"].includes(variant)) return send(res, 400, { error: "unknown variant" }, origin);
      return send(res, 200, { token: await sign(user, variant), variant, user: user.sub, kid: variant === "unknown-key" ? rogue.kid : keys[active].kid }, origin);
    }
    if (url.pathname === "/rotate" && req.method === "POST") {
      const previous = active;
      active = (active + 1) % keys.length;
      published = [active, previous]; // overlap: tokens signed with the previous key stay valid until they expire
      return send(res, 200, { activeKey: keys[active].kid, published: published.map((i) => keys[i].kid) }, origin);
    }
    if (url.pathname === "/rotate/retire" && req.method === "POST") {
      published = [active]; // the previous key is withdrawn: its tokens stop verifying once the API refreshes the JWKS
      return send(res, 200, { activeKey: keys[active].kid, published: published.map((i) => keys[i].kid) }, origin);
    }
    if (url.pathname === "/backend/chat" && req.method === "POST") {
      // A trusted HOST BACKEND talking to the chatbot API server-to-server. Its key never reaches the browser; the
      // review page only asks "send this message as alice" and sees the API's answer.
      const body = await readBody(req);
      const user = users[body.user ?? ""];
      if (!user) return send(res, 404, { error: "unknown fictional user" }, origin);
      const project = body.project === "review-adapter" ? "review-adapter" : "review"; // review-adapter does NOT list this service
      const headers = {
        "content-type": "application/json",
        authorization: `Bearer ${serviceKey}`,
        "x-chatbot-on-behalf-of": user.sub,
        "x-chatbot-on-behalf-of-roles": user.roles.join(","),
        "x-chatbot-on-behalf-of-groups": user.groups.join(","),
      };
      const r = await fetch(`${apiUrl}/v1/projects/${project}/chat`, { method: "POST", headers, body: JSON.stringify({ message: String(body.message ?? "hello").slice(0, 2000) }) });
      const text = await r.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text.slice(0, 500) };
      }
      return send(res, 200, { apiStatus: r.status, project, actingFor: user.sub, response: json }, origin);
    }
    send(res, 404, { error: "not found" }, origin);
  } catch (e) {
    send(res, 500, { error: e.message }, origin);
  }
});

server.listen(port, host, () => console.log(`FICTIONAL dev identity provider on http://${host}:${port} (JWKS /jwks.json). Development only.`));
