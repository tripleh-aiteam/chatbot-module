import { defineConfig } from "@playwright/test";

// The suite starts its own API + showcase on 4320/4321 (+ fictional IdP 4323, FAKE upstream 4322) so it never
// collides with `npm run dev` on 4310-4313.
const SHOWCASE_PORT = Number(process.env.E2E_SHOWCASE_PORT || 4320);
const API_PORT = Number(process.env.E2E_API_PORT || 4321);
const storage = process.env.E2E_STORAGE || "memory"; // `npm run verify` runs it again with postgres

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${SHOWCASE_PORT}`,
    // Uses the installed Google Chrome; set E2E_BROWSER_CHANNEL="" to use Playwright's own Chromium instead.
    channel: process.env.E2E_BROWSER_CHANNEL ?? "chrome",
    trace: "retain-on-failure",
  },
  webServer: {
    // the review pages need the fictional development sign-in keys; creates them only when missing
    command: "node scripts/auth-dev-setup.mjs --if-missing && node scripts/dev.mjs",
    url: `http://127.0.0.1:${SHOWCASE_PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    env: {
      CHATBOT_SHOWCASE_PORT: String(SHOWCASE_PORT),
      CHATBOT_API_PORT: String(API_PORT),
      CHATBOT_REVIEW_UPSTREAM_PORT: String(API_PORT + 1),
      CHATBOT_DEV_IDP_PORT: String(API_PORT + 2),
      CHATBOT_STRICT_PORTS: "1",
      CHATBOT_SHOWCASE_MODE: "e2e",
      CHATBOT_STORAGE: storage,
      CHATBOT_LOG_LEVEL: "warn",
    },
  },
});
