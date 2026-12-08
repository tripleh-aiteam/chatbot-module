#!/usr/bin/env node
/**
 * npm run auth:dev-setup — DEVELOPMENT ONLY. Creates the fictional sign-in keys used by the local review pages.
 *
 * This is the explicit fixture setup: nothing generates keys at server start. It writes .data/dev-auth/ (gitignored):
 *   idp-1.private.jwk.json, idp-2.private.jwk.json  fictional identity-provider signing keys (key 2 = rotation)
 *   rogue.private.jwk.json                          a key nobody trusts (for the "unknown key" test)
 *   assertion.private.pem, assertion.public.pem    this server's signing key for upstream identity assertions
 *   service.key                                    the fictional host backend's server-to-server key
 *
 * Refuses when CHATBOT_ENV=production. Options: --if-missing (keep existing keys), --force (replace them).
 * These keys protect nothing real; never reuse them anywhere else.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exportJWK, exportPKCS8, exportSPKI, generateKeyPair } from "jose";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEV_AUTH_DIR = path.join(root, ".data", "dev-auth");
const args = new Set(process.argv.slice(2));

if ((process.env.CHATBOT_ENV ?? "").trim() === "production") {
  console.error("auth:dev-setup refuses to run with CHATBOT_ENV=production. These are development fixture keys.");
  process.exit(1);
}

const marker = path.join(DEV_AUTH_DIR, "service.key");
if (existsSync(marker) && !args.has("--force")) {
  console.log(`Development sign-in keys already exist in ${path.relative(root, DEV_AUTH_DIR)} (use --force to replace them).`);
  process.exit(0);
}

mkdirSync(DEV_AUTH_DIR, { recursive: true });
const write = (name, content) => writeFileSync(path.join(DEV_AUTH_DIR, name), content, { mode: 0o600 });

async function jwk(kid) {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  return { ...(await exportJWK(privateKey)), kid, alg: "ES256", use: "sig" };
}
const stamp = Date.now().toString(36);
write("idp-1.private.jwk.json", JSON.stringify(await jwk(`dev-idp-1-${stamp}`), null, 2));
write("idp-2.private.jwk.json", JSON.stringify(await jwk(`dev-idp-2-${stamp}`), null, 2));
write("rogue.private.jwk.json", JSON.stringify(await jwk(`rogue-${stamp}`), null, 2));
const assertion = await generateKeyPair("ES256", { extractable: true });
write("assertion.private.pem", await exportPKCS8(assertion.privateKey));
write("assertion.public.pem", await exportSPKI(assertion.publicKey));
write("service.key", randomBytes(32).toString("base64url"));
write("README.txt", "Fictional DEVELOPMENT keys made by `npm run auth:dev-setup`. Not secrets of any real system. Never commit, never reuse.\n");

console.log(`Created development sign-in keys in ${path.relative(root, DEV_AUTH_DIR)} (gitignored). Start with: npm run dev`);
