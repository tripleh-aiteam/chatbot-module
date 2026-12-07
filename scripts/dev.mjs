#!/usr/bin/env node
/**
 * npm run dev — start the reference API and the showcase on loopback.
 *
 * - Preferred ports: showcase 4310, API 4311 (override with CHATBOT_SHOWCASE_PORT / CHATBOT_API_PORT).
 * - If a port is taken, the next free one is used and the actual URLs are printed. No other process is touched.
 * - Storage comes from .env (CHATBOT_STORAGE). Without a .env file the API runs in MEMORY DEMO mode and says so.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env");
const fileEnv = {};
if (existsSync(envFile)) {
  const before = { ...process.env };
  process.loadEnvFile(envFile);
  for (const [k, v] of Object.entries(process.env)) if (before[k] !== v) fileEnv[k] = v;
}
const host = process.env.CHATBOT_HOST || "127.0.0.1";
const storage = process.env.CHATBOT_STORAGE || (existsSync(envFile) ? "postgres" : "memory");
const isWin = process.platform === "win32";

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

const strictPorts = process.env.CHATBOT_STRICT_PORTS === "1";

async function pickPort(preferred, avoid = []) {
  if (strictPorts) {
    if (await portFree(preferred)) return preferred;
    throw new Error(`Port ${preferred} on ${host} is in use (CHATBOT_STRICT_PORTS=1, so no other port is tried)`);
  }
  for (let p = preferred; p < preferred + 100; p++) {
    if (avoid.includes(p)) continue;
    if (await portFree(p)) return p;
  }
  throw new Error(`No free port found near ${preferred}`);
}

const children = [];
function start(name, args, env) {
  // Run npm through node directly when we know where npm is; otherwise one shell command string (no unescaped args).
  const npmCli = process.env.npm_execpath;
  const opts = { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] };
  const child = npmCli && /npm-cli\.js$/.test(npmCli)
    ? spawn(process.execPath, [npmCli, ...args], opts)
    : spawn(`npm ${args.join(" ")}`, { ...opts, shell: true });
  const tag = `[${name}]`;
  const pipe = (stream, out) =>
    stream.on("data", (buf) => {
      for (const line of buf.toString().split(/\r?\n/)) if (line.trim()) out.write(`${tag} ${line}\n`);
    });
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  children.push(child);
  return child;
}

function stopAll(code = 0) {
  for (const c of children) {
    if (c.exitCode !== null || !c.pid) continue;
    // only our own child process trees
    if (isWin) spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"], { stdio: "ignore" });
    else c.kill("SIGTERM");
  }
  process.exit(code);
}
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));

async function waitFor(url, child, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (child.exitCode !== null) return false;
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

const wantedApi = Number(process.env.CHATBOT_API_PORT || 4311);
const wantedShowcase = Number(process.env.CHATBOT_SHOWCASE_PORT || 4310);
const apiPort = await pickPort(wantedApi);
const showcasePort = await pickPort(wantedShowcase, [apiPort]);
const apiUrl = `http://${host}:${apiPort}`;
const showcaseUrl = `http://${host}:${showcasePort}`;

if (!existsSync(envFile) && !process.env.CHATBOT_STORAGE) {
  console.log("No .env file: starting in MEMORY DEMO mode (nothing is saved). For PostgreSQL: copy .env.example to .env, then npm run db:up && npm run db:migrate && npm run db:seed");
}

const api = start("api", ["run", "dev", "-w", "@triple-h/chatbot-server"], {
  ...fileEnv,
  CHATBOT_STORAGE: storage,
  CHATBOT_HOST: host,
  CHATBOT_API_PORT: String(apiPort),
  CHATBOT_EXTRA_ORIGINS: [process.env.CHATBOT_EXTRA_ORIGINS, `http://127.0.0.1:${showcasePort}`, `http://localhost:${showcasePort}`].filter(Boolean).join(","),
});
api.on("exit", (code) => {
  console.error(`[dev] the API stopped (exit ${code}).`);
  stopAll(code || 1);
});

if (!(await waitFor(`${apiUrl}/v1/health`, api))) {
  console.error(`[dev] the API did not become ready at ${apiUrl}. See the [api] lines above.`);
  stopAll(1);
}

// A separate Vite mode lets the e2e suite run next to a normal `npm run dev` (Vite locks one dev server per mode).
const viteMode = process.env.CHATBOT_SHOWCASE_MODE;
const web = start("showcase", ["run", "dev", "-w", "@triple-h/chatbot-showcase", ...(viteMode ? ["--", "--mode", viteMode] : [])], {
  CHATBOT_HOST: host,
  CHATBOT_SHOWCASE_PORT: String(showcasePort),
  VITE_CHATBOT_API_URL: apiUrl,
});
web.on("exit", (code) => {
  console.error(`[dev] the showcase stopped (exit ${code}).`);
  stopAll(code || 1);
});
await waitFor(showcaseUrl, web);

console.log(`\n  Showcase  ${showcaseUrl}${showcasePort !== wantedShowcase ? `   (${wantedShowcase} was busy)` : ""}`);
console.log(`  API       ${apiUrl}${apiPort !== wantedApi ? `   (${wantedApi} was busy)` : ""}`);
console.log(`  Storage   ${storage}${storage === "memory" ? "  (DEMO: not persisted)" : ""}\n  Press Ctrl+C to stop.\n`);
