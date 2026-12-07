// Headless client from Node 20+ (no React). Build the package first: npm run build -w @triple-h/chatbot
//   node examples/headless-node.mjs "What persistence modes are there?"
import { ChatClient } from "@triple-h/chatbot/client";

const client = new ChatClient({
  baseUrl: process.env.CHATBOT_API_URL ?? "http://127.0.0.1:4311",
  projectId: process.env.CHATBOT_PROJECT ?? "showcase",
  userId: "headless-example",
});

const result = await client.stream(
  { message: process.argv[2] ?? "help" },
  {
    onStart: (s) => console.error(`[start] conversation ${s.conversationId} via ${s.provider}`),
    onCitations: (c) => console.error(`[citations] ${c.map((x) => `[${x.index}] ${x.title}`).join(", ")}`),
    onToken: (delta) => process.stdout.write(delta),
    onAction: (a) => console.error(`\n[action] ${JSON.stringify(a)}`),
  },
);
console.error(`\n[done] ${result.finishReason}`);
