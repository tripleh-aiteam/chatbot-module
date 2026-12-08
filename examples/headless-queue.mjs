// Headless message queue from Node 20+ (no React): submit several messages at once; the SERVER answers them one at a
// time, in order, and keeps going if this script exits. Build the package first: npm run build -w @triple-h/chatbot
//
//   node examples/headless-queue.mjs "first question" "second question" "third question"
//
// Environment (all optional): CHATBOT_API_URL (default http://127.0.0.1:4311), CHATBOT_PROJECT (default showcase),
// CHATBOT_DEV_IDP_URL + CHATBOT_DEV_USER for a verified project with the local FICTIONAL dev IdP.
//
// What this shows:
//   - createConversation(title, clientRequestId) and submit(cid, { clientSubmissionId }) are idempotent: generate the
//     key ONCE per message; a retry with the same key returns the original item, never a second answer.
//   - watch() is a live view only. Closing it (or this process) does not stop anything; stopQueue() does.
//   - run.token carries an offset, so text seen before a reconnect is never printed twice (applyToken).
//   - A failure or Stop PAUSES the conversation; the script reports it and exits. Nothing is retried automatically.
import { ChatClient, ChatbotError, applyToken, newId } from "@triple-h/chatbot/client";

const idp = process.env.CHATBOT_DEV_IDP_URL;
const getToken = idp
  ? async () => (await (await fetch(`${idp}/token?user=${encodeURIComponent(process.env.CHATBOT_DEV_USER ?? "alice")}`)).json()).token
  : undefined;

const client = new ChatClient({
  baseUrl: process.env.CHATBOT_API_URL ?? "http://127.0.0.1:4311",
  projectId: process.env.CHATBOT_PROJECT ?? "showcase",
  ...(getToken ? { getToken } : { userId: "headless-queue-example" }),
});

const questions = process.argv.slice(2);
if (!questions.length) questions.push("What persistence modes are there?", "How do I add a project?");

try {
  const conversation = await client.createConversation("Headless queue example", newId());
  const cid = conversation.id;
  console.error(`[conversation] ${cid}`);

  const mine = new Set();
  const texts = new Map(); // messageId -> text printed so far
  let finish;
  const done = new Promise((resolve) => (finish = resolve));

  const watcher = client.watch(cid, {
    onStatus: (s) => console.error(`[watch] ${s}`),
    onAuthRequired: () => finish("auth_required"),
    onError: (e) => finish(`error: ${e.message}`),
    onEvent: (e) => {
      if (e.event === "run.started") {
        console.error(`\n[answering] item ${e.data.itemId}`);
      } else if (e.event === "run.token") {
        const have = texts.get(e.data.messageId) ?? "";
        const next = applyToken(have, e.data.offset, e.data.delta);
        if (next !== null && next.length > have.length) {
          process.stdout.write(next.slice(have.length));
          texts.set(e.data.messageId, next);
        }
      } else if (e.event === "run.finished") {
        console.error(`\n[finished] item ${e.data.itemId}: ${e.data.state}`);
      } else if (e.event === "snapshot") {
        const s = e.data;
        // after a reconnect the snapshot carries the answer so far: print only what is new
        if (s.active?.messageId) {
          const have = texts.get(s.active.messageId) ?? "";
          if (s.active.text.length > have.length && s.active.text.startsWith(have)) {
            process.stdout.write(s.active.text.slice(have.length));
            texts.set(s.active.messageId, s.active.text);
          }
        }
        if (s.state === "paused") return finish(`paused (${s.pauseReason}): ${s.pauseMessage ?? ""}`);
        const waiting = s.pending.some((i) => mine.has(i.id)) || (s.active && mine.has(s.active.item.id));
        if (mine.size === questions.length && !waiting) finish("all answered");
      }
    },
  });

  // Submit everything immediately: the server keeps the order and answers one at a time.
  for (const message of questions) {
    const { item, created } = await client.submit(cid, { clientSubmissionId: newId(), message });
    mine.add(item.id);
    console.error(`[queued] #${item.position} ${created ? "new" : "duplicate"}: ${message}`);
  }

  const outcome = await done;
  watcher.close(); // closing the view changes nothing on the server
  console.error(`\n[result] ${outcome}`);
  if (outcome !== "all answered") {
    console.error("Use resumeQueue / retryQueued / skipQueued to continue; nothing is retried automatically.");
    process.exitCode = 1;
  }
} catch (e) {
  if (e instanceof ChatbotError && e.authRequired) console.error("[auth] sign-in required or expired; nothing was submitted after it");
  else if (e instanceof ChatbotError && e.status === 429) console.error(`[limit] ${e.message}`);
  else throw e;
  process.exitCode = 1;
}
