import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig, type Plugin } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const embedFile = path.resolve(here, "../../packages/chatbot/dist/embed/chatbot-embed.js");

/** Serves the built universal embed at /embed/chatbot-embed.js so embed-demo.html can load it like any host page. */
function serveBuiltEmbed(): Plugin {
  return {
    name: "serve-built-embed",
    configureServer(server) {
      server.middlewares.use("/embed/chatbot-embed.js", (_req, res) => {
        if (!existsSync(embedFile)) {
          res.statusCode = 404;
          res.end("// Build it first: npm run build -w @triple-h/chatbot");
          return;
        }
        res.setHeader("content-type", "text/javascript; charset=utf-8");
        res.end(readFileSync(embedFile));
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), serveBuiltEmbed()],
  // "source" makes the workspace package resolve to its TypeScript sources: no prebuild needed in development.
  resolve: { conditions: ["source", ...defaultClientConditions] },
  server: {
    host: process.env.CHATBOT_HOST || "127.0.0.1",
    port: Number(process.env.CHATBOT_SHOWCASE_PORT || 4310),
    strictPort: true,
  },
  preview: { host: "127.0.0.1", port: Number(process.env.CHATBOT_SHOWCASE_PORT || 4310) },
});
