// Headless client from Node 20+ (no React). Build the package first: npm run build -w @triple-h/chatbot
//
// Demo project (development only, unverified demo identity):
//   node examples/headless-node.mjs "What persistence modes are there?"
//
// Verified project: supply a short-lived user token. Here it comes from the local FICTIONAL dev IdP; in your app it
// comes from YOUR sign-in (never hard-code tokens, never put them in URLs).
//   CHATBOT_PROJECT=review CHATBOT_DEV_IDP_URL=http://127.0.0.1:4313 CHATBOT_DEV_USER=alice node examples/headless-node.mjs "office hours?"
import { ChatClient, ChatbotError } from "@triple-h/chatbot/client";

const idp = process.env.CHATBOT_DEV_IDP_URL;
const getToken = idp
  ? async () => (await (await fetch(`${idp}/token?user=${encodeURIComponent(process.env.CHATBOT_DEV_USER ?? "alice")}`)).json()).token
  : undefined;

const client = new ChatClient({
  baseUrl: process.env.CHATBOT_API_URL ?? "http://127.0.0.1:4311",
  projectId: process.env.CHATBOT_PROJECT ?? "showcase",
  ...(getToken ? { getToken } : { userId: "headless-example" }),
});

try {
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
} catch (e) {
  // A 401 is never retried automatically for chat: get a new token and decide yourself whether to ask again.
  if (e instanceof ChatbotError && e.authRequired) console.error("[auth] sign-in required or expired; nothing was generated");
  else if (e instanceof ChatbotError && e.forbidden) console.error(`[auth] not allowed: ${e.message}`);
  else throw e;
  process.exitCode = 1;
}
