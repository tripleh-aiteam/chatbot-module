import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));
const src = (p: string) => path.join(root, "packages/chatbot/src", p);

// Workspace imports resolve to TypeScript sources, so tests never depend on a previous build.
const alias = [
  { find: /^@triple-h\/chatbot\/protocol$/, replacement: src("protocol/index.ts") },
  { find: /^@triple-h\/chatbot\/client$/, replacement: src("client/index.ts") },
  { find: /^@triple-h\/chatbot\/react$/, replacement: src("react/index.ts") },
  { find: /^@triple-h\/chatbot\/voice$/, replacement: src("voice/index.ts") },
  { find: /^@triple-h\/chatbot$/, replacement: src("index.ts") },
];

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      { resolve: { alias }, test: { name: "chatbot", environment: "node", include: ["packages/chatbot/test/**/*.test.ts"] } },
      { resolve: { alias }, test: { name: "chatbot-dom", environment: "jsdom", include: ["packages/chatbot/test/**/*.test.tsx"] } },
      { resolve: { alias }, test: { name: "server", environment: "node", include: ["packages/server/test/**/*.test.ts"], testTimeout: 20_000 } },
    ],
  },
});
