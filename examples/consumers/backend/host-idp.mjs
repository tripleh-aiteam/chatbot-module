// FICTIONAL host-application sign-in service, for LOCAL TESTING ONLY.
//
// A real host application already has sign-in. This stand-in plays that part: it holds a signing key and issues
// short-lived chatbot tokens (ES256 JWTs) for a few fictional users. It issues a token to anyone who asks for one of
// those users, so it must never run anywhere but a developer's machine.
//
//   node host-idp.mjs            (IDP_PORT default 4513; keys are created in ./keys on first start)
//
// The chatbot server only needs the PUBLIC key (projects.json: "publicKey": "file:keys/idp.public.pem").
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { SignJWT, exportPKCS8, exportSPKI, generateKeyPair, importPKCS8 } from "jose";

const PORT = Number(process.env.IDP_PORT ?? 4513);
const ISSUER = "https://idp.example.invalid";
const AUDIENCE = "example-chatbot";
const TENANT = "example-tenant";
const ORIGINS = (process.env.IDP_ALLOWED_ORIGINS ?? "http://127.0.0.1:4510,http://127.0.0.1:4520,http://127.0.0.1:4530").split(",");

// Fictional users. Membership of chatbot projects comes from the token, as it would from a real IdP.
const USERS = {
  alice: { roles: ["admin"], projects: ["external-demo"] },
  bob: { roles: ["member"], projects: ["external-demo"] },
  mallory: { roles: ["member"], projects: [] },
};

mkdirSync("keys", { recursive: true });
if (!existsSync("keys/idp.private.pem")) {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  writeFileSync("keys/idp.private.pem", await exportPKCS8(privateKey), { mode: 0o600 });
  writeFileSync("keys/idp.public.pem", await exportSPKI(publicKey));
  console.log("[host-idp] created a new FICTIONAL key pair in ./keys");
}
const key = await importPKCS8(readFileSync("keys/idp.private.pem", "utf8"), "ES256");

createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "origin");
  }
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  if (url.pathname !== "/token") return res.writeHead(404).end();
  const name = url.searchParams.get("user") ?? "alice";
  const user = USERS[name];
  if (!user) return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "unknown fictional user" }));
  const ttl = Math.min(Number(url.searchParams.get("ttl") ?? 600), 3600);
  const token = await new SignJWT({ tenant: TENANT, chatbot_projects: user.projects, roles: user.roles })
    .setProtectedHeader({ alg: "ES256" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(name)
    .setIssuedAt()
    .setExpirationTime(`${ttl}s`)
    .sign(key);
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ token, expiresIn: ttl }));
}).listen(PORT, "127.0.0.1", () => console.log(`[host-idp] FICTIONAL sign-in for local testing on http://127.0.0.1:${PORT}/token?user=alice`));
