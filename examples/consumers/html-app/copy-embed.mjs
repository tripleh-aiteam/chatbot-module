// Copies the distributed embed artifact out of the installed package (resolved through its public export
// "@triple-h/chatbot/embed.js") into this site's static files. No path into any source tree.
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(import.meta.resolve("@triple-h/chatbot/embed.js"));
mkdirSync("public/vendor", { recursive: true });
copyFileSync(from, "public/vendor/chatbot-embed.js");
console.log(`[html-app] copied ${from} (${statSync(from).size} bytes) -> public/vendor/chatbot-embed.js`);
