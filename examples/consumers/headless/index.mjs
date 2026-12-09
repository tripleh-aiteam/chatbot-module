// FICTIONAL headless consumer: Node, no React, only the public "@triple-h/chatbot/client" entry point.
//
//   node index.mjs                (CHATBOT_API_URL default http://127.0.0.1:4511, IDP_URL default http://127.0.0.1:4513)
//
// It signs in through the (fictional) host sign-in service, submits messages to the server's queue, follows the live
// events, stops a running answer and resumes, removes a waiting message, exports the conversation, deletes it, and shows
// how errors arrive. Every step is checked; the script exits with code 1 when one fails.
import { ChatClient, ChatbotError, applyToken, newId } from "@triple-h/chatbot/client";

const API = process.env.CHATBOT_API_URL ?? "http://127.0.0.1:4511";
const IDP = process.env.IDP_URL ?? "http://127.0.0.1:4513";
const PROJECT = "external-demo";

const tokenFor = (user) => async () => {
  const r = await fetch(`${IDP}/token?user=${user}`);
  return r.ok ? (await r.json()).token : null;
};
const client = new ChatClient({ baseUrl: API, projectId: PROJECT, getToken: tokenFor("alice") });

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

// 1. Authentication
const me = await client.me();
check("authenticated as the token's subject", me.subject === "alice", `${me.subject} / tenant ${me.tenantId}`);

async function errorOf(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}
const forged = await errorOf(() => new ChatClient({ baseUrl: API, projectId: PROJECT, getToken: () => "not-a-real-token" }).me());
check("an invalid token is refused (401, authRequired)", forged instanceof ChatbotError && forged.status === 401 && forged.authRequired, forged?.code);
const outsider = await errorOf(() => new ChatClient({ baseUrl: API, projectId: PROJECT, getToken: tokenFor("mallory") }).createConversation("x"));
check("a signed-in user without project membership is refused (403)", outsider instanceof ChatbotError && outsider.status === 403, outsider?.code);

// 2. Queue: three messages at once, answered in order, with live events
const cid = (await client.createConversation("Headless external check", newId())).id;
const texts = new Map();
const states = new Set();
let started = [];
const watcher = client.watch(cid, {
  onEvent: (e) => {
    if (e.event === "snapshot") states.add(e.data.state);
    if (e.event === "run.started") started.push(e.data.itemId);
    if (e.event === "run.token") {
      const next = applyToken(texts.get(e.data.messageId) ?? "", e.data.offset, e.data.delta);
      if (next !== null) texts.set(e.data.messageId, next);
    }
  },
});

const ask = (message, clientSubmissionId = newId()) => client.submit(cid, { clientSubmissionId, message });
const key = newId();
const a = await ask("How long is the Lumen kettle warranty?", key);
const b = await ask("Give me a long answer about the kettle, please");
const c = await ask("Are repairs free?");
check("three submissions accepted in order", [a, b, c].every((r) => r.created) && a.item.position < b.item.position && b.item.position < c.item.position);
const dup = await ask("How long is the Lumen kettle warranty?", key);
check("same submission id returns the original item (idempotent)", !dup.created && dup.item.id === a.item.id);

// 3. Stop the long answer while it streams, then Resume
await until("the long answer to start streaming", async () => {
  const s = await client.queue(cid);
  return s.active?.item.id === b.item.id && s.active.text.length > 20;
});
const stopped = await client.stopQueue(cid);
const paused = await until("pause after Stop", async () => {
  const s = await client.queue(cid);
  return s.state === "paused" ? s : null;
});
check("Stop pauses the conversation with reason 'stopped'", paused.pauseReason === "stopped", `stop returned ${stopped.state}`);
check("the next message does not start while paused", paused.pending.some((i) => i.id === c.item.id) && !started.includes(c.item.id));

await client.resumeQueue(cid);
await until("the queue to finish", async () => {
  const s = await client.queue(cid);
  return s.state === "idle" && !s.active && !s.pending.length;
});

const messages = await client.messages(cid);
const answers = messages.filter((m) => m.role === "assistant");
const first = answers[0];
check("answers arrive in submission order", JSON.stringify(started) === JSON.stringify([a.item.id, b.item.id, c.item.id]), `${started.length} runs`);
check("the first answer uses the project's knowledge, with a citation", /three years/i.test(first?.content ?? "") && first?.citations?.some((x) => x.sourceId.endsWith("lumen-warranty")));
check("the stopped answer is kept as cancelled", answers[1]?.status === "cancelled", answers[1]?.status);
check("live tokens matched the stored answer", texts.get(first?.id) === first?.content);
check("snapshots showed running and paused states", states.has("running") && states.has("paused"), [...states].join(","));

// 4. Remove a message that is still waiting
const d = await ask("Give me a long answer once more");
const e = await ask("This one will be removed before it starts");
const removed = await client.removeQueued(cid, e.item.id, e.item.version);
check("a waiting message can be removed (cancelled, never answered)", removed.state === "cancelled");
await until("the queue to finish again", async () => (await client.queue(cid)).state === "idle");
const after = await client.messages(cid);
check("the removed message produced no answer", !after.some((m) => m.role === "user" && m.content.startsWith("This one will be removed")), `${after.length} messages`);
void d;

// 5. Export (JSON + Markdown), then delete: the watcher is told, and the conversation is gone for good
const exported = await client.exportConversationJson(cid);
check("JSON export has the conversation, its messages and the notices", exported.conversation.id === cid && exported.messages.length === after.length && /not included/.test(exported.notices.attachments));
check("the export marks the stopped answer as cancelled", exported.messages.filter((m) => m.role === "assistant")[1]?.status === "cancelled");
const md = await client.exportConversation(cid, "markdown");
check("Markdown export is a transcript with a safe file name", md.text.includes("Lumen kettle") && /^chatbot-conversation-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.md$/.test(md.filename), md.filename);
check("the export contains no token", !/eyJ[A-Za-z0-9_-]{10,}|Bearer/.test(JSON.stringify(exported) + md.text));
const bob = new ChatClient({ baseUrl: API, projectId: PROJECT, getToken: tokenFor("bob") });
const bobDelete = await errorOf(() => bob.deleteConversation(cid));
check("another user cannot delete it (404, existence not revealed)", bobDelete instanceof ChatbotError && bobDelete.status === 404, bobDelete?.code);
let sawDeleted = false;
watcher.close();
const watcher2 = client.watch(cid, { onEvent: (ev) => ev.event === "conversation.deleted" && (sawDeleted = true) });
await until("the watcher to connect", async () => (await client.queue(cid)) && true);
await sleep(300);
const deleted = await client.deleteConversation(cid);
check("the owner deletes it", deleted.deleted && !deleted.alreadyDeleted, JSON.stringify(deleted));
await until("the watcher to be told", async () => sawDeleted, 10_000).catch(() => null);
check("a watcher receives conversation.deleted", sawDeleted);
const gone = await errorOf(() => client.messages(cid));
check("afterwards its messages are 404", gone instanceof ChatbotError && gone.status === 404, gone?.code);
check("deleting again is safe (alreadyDeleted)", (await client.deleteConversation(cid)).alreadyDeleted);
watcher2.close();

// 6. Voice (2.9): send recorded bytes for transcription without any browser API; the text only comes back for review
function silentWav(ms) {
  const samples = Math.round((16_000 * ms) / 1000);
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24);
  b.writeUInt32LE(32_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples * 2, 40);
  return b;
}
const voice = (await client.project()).features.voice;
check("the project says voice is offered and by which kind of service", voice?.transcription?.service === "mock" && voice.transcription.location === "local", JSON.stringify(voice?.transcription));
const before = (await client.listConversations()).length;
const heard = await client.transcribe(silentWav(1500), { contentType: "audio/wav", language: "en" });
check("headless transcription returns text with the measured format (MOCK service)", typeof heard.text === "string" && heard.container === "wav" && heard.durationVerified, `${heard.durationMs} ms`);
check("transcribing sent no message", (await client.listConversations()).length === before);
const wrong = await errorOf(() => client.transcribe(silentWav(1500), { contentType: "audio/webm" }));
check("a type that does not match the bytes is refused (415)", wrong instanceof ChatbotError && wrong.status === 415, wrong?.code);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;
