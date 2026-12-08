import { defineConfig } from "@playwright/test";

// Browser checks for the EXTERNAL consumer apps (installed from the packed tarballs outside this repository).
// Started by `npm run external:check`, which serves the apps first; this config starts no server of its own.
export default defineConfig({
  testDir: "e2e-external",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    channel: process.env.E2E_BROWSER_CHANNEL ?? "chrome",
    trace: "retain-on-failure",
  },
});
