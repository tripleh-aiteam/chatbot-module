// Builds the universal <script> embed: one IIFE file with React bundled, written to dist/embed/chatbot-embed.js.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "dist/embed",
    emptyOutDir: true,
    sourcemap: false,
    lib: {
      entry: "src/embed/index.tsx",
      name: "TripleHChatbotEmbed",
      formats: ["iife"],
      fileName: () => "chatbot-embed.js",
    },
  },
});
