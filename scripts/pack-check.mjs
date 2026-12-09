// npm run pack:check — clean-build both packages, pack them with `npm pack` (the same files a registry would get) and
// inspect what is INSIDE the tarballs. Writes the tarballs to .data/pack (git-ignored). Publishes nothing.
//
// Checks: every export target and type declaration exists in the tarball; no tests, keys, env files, logs, data or
// source maps; the browser package has no server-only code or dependencies (and its embed has no Node built-ins);
// compiled JS imports only declared dependencies, Node built-ins and the package itself (no workspace paths);
// the server package has a working bin and its SQL migrations.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, ".data", "pack");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"], shell: process.platform === "win32", ...opts })?.toString() ?? "";

const problems = [];
const fail = (m) => problems.push(m);

export function packAll({ quiet = false } = {}) {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  // clean builds first (each build deletes its dist), then pack exactly those files; prepack would build again
  for (const w of ["@triple-h/chatbot", "@triple-h/chatbot-server"]) run(npm, ["run", "build", "-w", w], { stdio: ["ignore", quiet ? "ignore" : "inherit", "inherit"] });
  const json = run(npm, ["pack", "-w", "@triple-h/chatbot", "-w", "@triple-h/chatbot-server", "--pack-destination", OUT, "--json", "--ignore-scripts"]);
  const packs = JSON.parse(json.slice(json.indexOf("[")));
  if (!quiet) for (const p of packs) console.log(`packed ${p.filename}: ${p.entryCount} files, ${(p.size / 1024).toFixed(1)} KiB (unpacked ${(p.unpackedSize / 1024).toFixed(1)} KiB)`);
  return packs.map((p) => ({ name: p.name, version: p.version, file: path.join(OUT, p.filename), files: p.files.map((f) => f.path) }));
}

/** Extract an npm tarball (gzip + ustar) with Node only, so the check does not depend on the system's tar. */
function extract(tgz) {
  const dir = mkdtempSync(path.join(tmpdir(), "chatbot-pack-"));
  const buf = gunzipSync(readFileSync(tgz));
  for (let off = 0; off + 512 <= buf.length; ) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const str = (a, b) => header.subarray(a, b).toString("utf8").replace(/\0.*$/s, "");
    const name = (str(345, 500) ? str(345, 500) + "/" : "") + str(0, 100);
    const size = parseInt(str(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    off += 512;
    if (type === "0" || type === "\0") {
      const target = path.resolve(dir, name);
      if (!target.startsWith(dir + path.sep)) throw new Error(`unsafe path in tarball: ${name}`);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, buf.subarray(off, off + size));
    } else if (type !== "5" && type !== "x" && type !== "g") {
      throw new Error(`unexpected entry type ${type} in tarball: ${name}`);
    }
    off += Math.ceil(size / 512) * 512;
  }
  return path.join(dir, "package");
}

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const bareImports = (src) =>
  [...src.matchAll(/(?:^|[\s;])(?:import|export)\s[^"']*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|^import\s*["']([^"']+)["']/gm)]
    .map((m) => m[1] ?? m[2] ?? m[3])
    .filter((s) => s && !s.startsWith("."));
const pkgOf = (spec) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

function exportTargets(exp, out = []) {
  if (typeof exp === "string") out.push(exp);
  else if (exp && typeof exp === "object") for (const [k, v] of Object.entries(exp)) if (k !== "source") exportTargets(v, out);
  return out;
}

function inspect(pack) {
  const dir = extract(pack.file);
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const rel = (p) => path.relative(dir, p).split(path.sep).join("/");
  const files = walk(dir).map(rel);
  const tag = manifest.name;

  for (const f of files) {
    if (/(^|\/)(test|tests|__tests__)\//.test(f) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(f)) fail(`${tag}: test file in the tarball: ${f}`);
    if (/(^|\/)\.env|\.pem$|\.key$|(^|\/)keys\/|\.log$|(^|\/)\.data\/|\.sqlite$|\.db$|\.map$|tsbuildinfo$/.test(f)) fail(`${tag}: file that must not ship: ${f}`);
  }
  for (const t of exportTargets(manifest.exports ?? {})) if (!existsSync(path.join(dir, t))) fail(`${tag}: export target missing: ${t}`);
  for (const [, t] of Object.entries(manifest.bin ?? {})) {
    if (!existsSync(path.join(dir, t))) fail(`${tag}: bin missing: ${t}`);
    else if (!readFileSync(path.join(dir, t), "utf8").startsWith("#!/usr/bin/env node")) fail(`${tag}: bin ${t} has no node shebang`);
  }
  if (manifest.types && !existsSync(path.join(dir, manifest.types))) fail(`${tag}: types missing: ${manifest.types}`);
  if (!files.includes("README.md")) fail(`${tag}: README.md missing`);

  const declared = new Set([manifest.name, ...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]);
  for (const f of files.filter((f) => f.startsWith("dist/") && /\.(m?js|d\.ts)$/.test(f))) {
    const src = readFileSync(path.join(dir, f), "utf8");
    // string literals only (imports, file paths); comments may mention the repository layout
    if (/["'`][^"'`\n]*(packages\/(chatbot|server)\/src|\.\.\/\.\.\/\.\.\/)[^"'`\n]*["'`]/.test(src)) fail(`${tag}: ${f} refers to a workspace path`);
    if (f.includes("/embed/")) continue; // the embed bundles its dependencies (checked below)
    for (const spec of bareImports(src)) {
      if (BUILTINS.has(spec)) {
        if (tag === "@triple-h/chatbot") fail(`${tag}: browser package imports Node built-in "${spec}" in ${f}`);
        continue;
      }
      if (!declared.has(pkgOf(spec))) fail(`${tag}: ${f} imports undeclared "${spec}"`);
    }
  }

  if (tag === "@triple-h/chatbot") {
    const server = ["fastify", "pg", "jose", "@fastify/cors", "@fastify/multipart", "@triple-h/chatbot-server"];
    for (const d of Object.keys(manifest.dependencies ?? {})) if (server.includes(d)) fail(`${tag}: server-only dependency declared: ${d}`);
    const embed = path.join(dir, "dist/embed/chatbot-embed.js");
    const code = readFileSync(embed, "utf8");
    if (/\brequire\(["']node:|from ["']node:|\bfastify\b|\bpg-pool\b|process\.env\.DATABASE_URL/.test(code)) fail(`${tag}: embed contains server-only code`);
    if (!code.includes("TripleHChatbot")) fail(`${tag}: embed does not define window.TripleHChatbot`);
    console.log(`  embed artifact: dist/embed/chatbot-embed.js, ${(statSync(embed).size / 1024).toFixed(1)} KiB (React bundled, Shadow DOM)`);
    for (const t of ["./client", "./protocol", "./react", "./voice"]) {
      const d = manifest.exports[t]?.types;
      if (!d || !existsSync(path.join(dir, d))) fail(`${tag}: no type declarations for ${t}`);
    }
    // the headless entry points (and the voice helpers, 2.9) must not need React
    for (const f of ["dist/client/index.js", "dist/protocol/index.js", "dist/voice/index.js", "dist/voice/capture.js", "dist/voice/speech.js"]) if (/from ["']react/.test(readFileSync(path.join(dir, f), "utf8"))) fail(`${tag}: ${f} imports React`);
    if (manifest.dependencies?.react) fail(`${tag}: react must be a peer dependency, not a dependency`);
  }
  if (tag === "@triple-h/chatbot-server") {
    const sql = files.filter((f) => f.startsWith("dist/db/migrations/") && f.endsWith(".sql"));
    if (sql.length < 4) fail(`${tag}: expected the SQL migrations in dist/db/migrations, found ${sql.length}`);
    if (!files.includes("projects.example.json")) fail(`${tag}: projects.example.json missing`);
  }
  rmSync(path.dirname(dir), { recursive: true, force: true });
  console.log(`  ${tag}@${manifest.version}: ${files.length} files inspected${manifest.private ? " (private: true — cannot be published by accident)" : ""}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packs = packAll();
  for (const p of packs) inspect(p);
  if (problems.length) {
    console.error(`\npack:check FAILED:\n  - ${problems.join("\n  - ")}`);
    process.exit(1);
  }
  console.log(`\npack:check passed. Tarballs: ${OUT}`);
}

export { inspect, problems, OUT };
