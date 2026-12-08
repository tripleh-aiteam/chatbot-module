// External-consumer check: proves the packages install and work OUTSIDE this repository.
//
//   npm run external:check            pack -> install the tarballs into fresh apps outside the repo -> build them ->
//                                     start them -> headless checks + browser checks -> stop
//   npm run external:check -- --keep  same, but leave everything running for manual review
//   npm run external:serve            start the already-installed external apps again (for review)
//
// Where: EXTERNAL_DIR, default <os temp>/triple-h-chatbot-external (must be outside this repository).
// Ports: React 4510 (React 19), React 4530 (same app on React 18), API 4511, fictional host sign-in 4513, plain HTML 4520.
// Database: an ISOLATED database "chatbot_external" (EXTERNAL_DATABASE_URL, or the repository's DATABASE_URL with
// that database name), dropped and created again on every check. Nothing else is touched.
//
// The apps get ONLY the packed tarballs plus ordinary registry dependencies: no workspace links, no symlinks, no
// path aliases into this repository. The script verifies that before running anything.
import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.resolve(process.env.EXTERNAL_DIR ?? path.join(tmpdir(), "triple-h-chatbot-external"));
const MARKER = ".triple-h-external-consumers";
const TEMPLATES = path.join(ROOT, "examples", "consumers");
const win = process.platform === "win32";
const PORTS = { react: 4510, api: 4511, idp: 4513, html: 4520, react18: 4530 };
export const URLS = {
  react: `http://127.0.0.1:${PORTS.react}/`,
  react18: `http://127.0.0.1:${PORTS.react18}/`,
  html: `http://127.0.0.1:${PORTS.html}/`,
  api: `http://127.0.0.1:${PORTS.api}`,
  idp: `http://127.0.0.1:${PORTS.idp}`,
};

if (DIR === ROOT || DIR.startsWith(ROOT + path.sep) || ROOT.startsWith(DIR + path.sep)) {
  console.error(`EXTERNAL_DIR must be outside the repository (got ${DIR})`);
  process.exit(2);
}

// Children must not inherit `npm run`'s npm_* settings (for example the repository as the npm prefix).
const cleanEnv = (extra = {}) => {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^npm_/i.test(k)) env[k] = v;
  return { ...env, ...extra };
};
const log = (m) => console.log(`[external] ${m}`);

function sh(cwd, cmd, args, extra = {}) {
  log(`${path.relative(DIR, cwd) || "."}$ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", shell: win && cmd !== process.execPath, env: cleanEnv(extra) });
}

function repoDatabaseUrl() {
  if (process.env.EXTERNAL_DATABASE_URL) return process.env.EXTERNAL_DATABASE_URL;
  let base = process.env.DATABASE_URL;
  const envFile = path.join(ROOT, ".env");
  if (!base && existsSync(envFile)) base = /^DATABASE_URL=(.*)$/m.exec(readFileSync(envFile, "utf8"))?.[1]?.trim();
  if (!base) throw new Error("Set EXTERNAL_DATABASE_URL (or DATABASE_URL) to a PostgreSQL server with pgvector; start the dev one with: npm run db:up");
  const u = new URL(base);
  u.pathname = "/chatbot_external";
  return u.toString();
}

async function freshDatabase(url) {
  const u = new URL(url);
  const name = u.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name) || !name.includes("external")) throw new Error(`refusing to recreate database "${name}" (its name must contain "external")`);
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const c = new pg.Client({ connectionString: admin.toString() });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  log(`fresh isolated database "${name}" on ${u.host}`);
}

function assertInstalledFromTarball(app, pkgs) {
  const lock = JSON.parse(readFileSync(path.join(app, "package-lock.json"), "utf8"));
  for (const name of pkgs) {
    const dir = path.join(app, "node_modules", ...name.split("/"));
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error(`${name} is a symlink in ${app}`);
    const entry = lock.packages[`node_modules/${name}`];
    if (!entry?.resolved?.startsWith("file:") || !entry.resolved.endsWith(".tgz")) throw new Error(`${name} in ${path.basename(app)} is not installed from a tarball (${entry?.resolved})`);
    const resolved = execFileSync(process.execPath, ["--input-type=module", "-e", `console.log(import.meta.resolve(${JSON.stringify(name + "/package.json")}))`], { cwd: app, env: cleanEnv() }).toString().trim();
    const file = fileURLToPath(resolved);
    if (!file.startsWith(app + path.sep)) throw new Error(`${name} resolves outside ${app}: ${file}`);
  }
  log(`${path.basename(app)}: ${pkgs.join(", ")} installed from tarballs, real directories, resolved inside the app`);
}

function countPackageCopies(app, name) {
  let n = 0;
  const visit = (dir, depth) => {
    if (depth > 8 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (e.name === "node_modules") {
        if (existsSync(path.join(p, name, "package.json"))) n++;
        for (const f of readdirSync(p, { withFileTypes: true })) if (f.isDirectory()) visit(path.join(p, f.name), depth + 1);
      }
    }
  };
  visit(app, 0);
  return n;
}

async function setup() {
  const { packAll, inspect, problems } = await import("./pack-check.mjs");
  const packs = packAll();
  for (const p of packs) inspect(p);
  if (problems.length) throw new Error(`package check failed:\n  - ${problems.join("\n  - ")}`);
  const tgz = Object.fromEntries(packs.map((p) => [p.name, p.file]));

  if (existsSync(DIR)) {
    if (!existsSync(path.join(DIR, MARKER))) throw new Error(`${DIR} exists and was not created by this script; choose another EXTERNAL_DIR`);
    rmSync(DIR, { recursive: true, force: true });
  }
  mkdirSync(path.join(DIR, "tarballs"), { recursive: true });
  writeFileSync(path.join(DIR, MARKER), "Created by scripts/external-consumers.mjs. Safe to delete.\n");
  const local = {};
  for (const [name, file] of Object.entries(tgz)) {
    local[name] = `../tarballs/${path.basename(file)}`;
    cpSync(file, path.join(DIR, "tarballs", path.basename(file)));
  }
  for (const [app, from] of [["backend", "backend"], ["react-app", "react-app"], ["react18-app", "react-app"], ["html-app", "html-app"], ["headless", "headless"]]) {
    cpSync(path.join(TEMPLATES, from), path.join(DIR, app), {
      recursive: true,
      filter: (src) => !/[\\/](node_modules|keys|vendor|dist)([\\/]|$)|\.env$/.test(path.relative(TEMPLATES, src)),
    });
  }
  const npmi = (app, extra) => sh(path.join(DIR, app), "npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", ...extra]);
  // the backend gets both packages; the browser and headless apps only the browser-safe one
  writeFileSync(path.join(DIR, "backend", "package.json"), JSON.stringify({ name: "external-chatbot-backend", private: true, type: "module" }, null, 2));
  npmi("backend", [local["@triple-h/chatbot-server"], local["@triple-h/chatbot"], "jose@^6.3.0"]);
  npmi("react-app", [local["@triple-h/chatbot"]]);
  // the same app on the oldest supported React (the peer range is ^18 || ^19)
  npmi("react18-app", [local["@triple-h/chatbot"], "react@^18", "react-dom@^18", "@types/react@^18", "@types/react-dom@^18"]);
  npmi("html-app", [local["@triple-h/chatbot"]]);
  npmi("headless", [local["@triple-h/chatbot"]]);

  assertInstalledFromTarball(path.join(DIR, "backend"), ["@triple-h/chatbot-server", "@triple-h/chatbot"]);
  for (const app of ["react-app", "react18-app", "html-app", "headless"]) assertInstalledFromTarball(path.join(DIR, app), ["@triple-h/chatbot"]);
  for (const app of ["react-app", "react18-app"]) {
    const reacts = countPackageCopies(path.join(DIR, app), "react");
    if (reacts !== 1) throw new Error(`${app} has ${reacts} copies of react (expected exactly 1)`);
    const v = JSON.parse(readFileSync(path.join(DIR, app, "node_modules", "react", "package.json"), "utf8")).version;
    log(`${app}: exactly one copy of react installed (${v})`);
  }
  if (existsSync(path.join(DIR, "headless", "node_modules", "react"))) throw new Error("the headless app installed react, which it does not need");
  log("headless: react not installed (optional peer)");

  const dbUrl = repoDatabaseUrl();
  await freshDatabase(dbUrl);
  writeFileSync(
    path.join(DIR, "backend", ".env"),
    [`CHATBOT_ENV=production`, `CHATBOT_STORAGE=postgres`, `DATABASE_URL=${dbUrl}`, `CHATBOT_HOST=127.0.0.1`, `CHATBOT_API_PORT=${PORTS.api}`, `CHATBOT_LOG_LEVEL=warn`, ""].join("\n"),
  );
  sh(path.join(DIR, "backend"), "npx", ["--no-install", "chatbot-server", "--version"]);
  sh(path.join(DIR, "backend"), "npx", ["--no-install", "chatbot-server", "migrate"]);
  sh(path.join(DIR, "react-app"), "npm", ["run", "build"]);
  sh(path.join(DIR, "react18-app"), "npm", ["run", "build"]);
  sh(path.join(DIR, "html-app"), "npm", ["run", "build"]);
  sh(path.join(DIR, "headless"), "npm", ["run", "typecheck"]);
}

const children = [];
let stopping = false;
function start(name, cwd, cmd, args, extra = {}) {
  const child = spawn(cmd, args, { cwd, shell: win && cmd !== process.execPath, env: cleanEnv(extra), stdio: ["ignore", "pipe", "pipe"] });
  const out = (d) => process.stdout.write(d.toString().replace(/^(?=.)/gm, `[${name}] `));
  child.stdout.on("data", out);
  child.stderr.on("data", out);
  child.on("exit", (code) => code && !stopping && log(`${name} exited with code ${code}`));
  children.push(child);
  return child;
}

function stopAll() {
  stopping = true;
  for (const c of children) {
    if (c.exitCode !== null) continue;
    if (win) {
      try {
        execFileSync("taskkill", ["/pid", String(c.pid), "/T", "/F"], { stdio: "ignore" });
      } catch {
        /* already gone */
      }
    } else c.kill("SIGTERM");
  }
}

async function waitFor(url, what, ms = 60_000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > ms) throw new Error(`${what} did not start (${url})`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function portsFree() {
  for (const [name, port] of Object.entries(PORTS)) {
    try {
      await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(800) });
      throw new Error(`port ${port} (${name}) is already in use: is the external stack already running?`);
    } catch (e) {
      if (String(e.message).includes("already in use")) throw e;
    }
  }
}

async function serve() {
  if (!existsSync(path.join(DIR, MARKER))) throw new Error(`nothing installed in ${DIR}: run npm run external:check first`);
  await portsFree();
  const backend = path.join(DIR, "backend");
  start("host-idp", backend, process.execPath, ["host-idp.mjs"], { IDP_PORT: String(PORTS.idp) });
  await waitFor(`${URLS.idp}/token?user=alice`, "the fictional host sign-in");
  start("api", backend, "npx", ["--no-install", "chatbot-server", "start"]);
  await waitFor(`${URLS.api}/v1/health`, "the chatbot API (installed package)");
  sh(backend, process.execPath, ["add-knowledge.mjs"]);
  start("react", path.join(DIR, "react-app"), "npm", ["run", "preview"]);
  start("react18", path.join(DIR, "react18-app"), "npx", ["--no-install", "vite", "preview", "--host", "127.0.0.1", "--port", String(PORTS.react18), "--strictPort"]);
  start("html", path.join(DIR, "html-app"), process.execPath, ["serve.mjs"], { PORT: String(PORTS.html) });
  await waitFor(URLS.react, "the React app");
  await waitFor(URLS.react18, "the React 18 app");
  await waitFor(URLS.html, "the plain HTML app");
  log(`running from ${DIR}`);
  log(`React app:      ${URLS.react}  (React 19)`);
  log(`React 18 app:   ${URLS.react18}  (same app on React 18)`);
  log(`Plain HTML app: ${URLS.html}`);
  log(`API:            ${URLS.api}  (installed @triple-h/chatbot-server, CHATBOT_ENV=production, database chatbot_external)`);
  log(`Headless:       cd "${path.join(DIR, "headless")}" && node index.mjs`);
}

const mode = process.argv[2] ?? "check";
const keep = process.argv.includes("--keep");
process.on("SIGINT", () => {
  stopAll();
  process.exit(130);
});

try {
  if (mode === "check") {
    await setup();
    await serve();
    sh(path.join(DIR, "headless"), process.execPath, ["index.mjs"]);
    sh(ROOT, "npx", ["playwright", "test", "-c", "playwright.external.config.ts"], { EXTERNAL_REACT_URL: URLS.react, EXTERNAL_REACT18_URL: URLS.react18, EXTERNAL_HTML_URL: URLS.html });
    log("external-consumer check passed");
    if (!keep) stopAll();
    else log("--keep: the apps keep running; press Ctrl+C to stop them");
  } else if (mode === "serve") {
    await serve();
    log("press Ctrl+C to stop");
  } else {
    console.error("usage: node scripts/external-consumers.mjs [check [--keep] | serve]");
    process.exit(2);
  }
} catch (e) {
  console.error(`[external] FAILED: ${e.message}`);
  stopAll();
  process.exit(1);
}
