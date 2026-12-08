// Compile-only check: the public types resolve under NodeNext and describe the headless API.
import { ChatClient, ChatbotError, applyToken, newId, type TokenProvider, type WatchHandlers } from "@triple-h/chatbot/client";
import { sanitizeAction, type ChatAction, type ConversationDeleteResponse, type ConversationExport, type QueueSnapshot } from "@triple-h/chatbot/protocol";

const getToken: TokenProvider = async ({ forceRefresh }) => (forceRefresh ? "fresh" : "cached");
const client = new ChatClient({ baseUrl: "http://127.0.0.1:4511", projectId: "external-demo", getToken });
const handlers: WatchHandlers = { onEvent: (e) => void e.event };

export async function sample(cid: string): Promise<QueueSnapshot["state"]> {
  const { item } = await client.submit(cid, { clientSubmissionId: newId(), message: "hello" });
  const snap: QueueSnapshot = await client.queue(cid);
  const action: ChatAction | null = sanitizeAction({ type: "navigate", to: "/orders" });
  const text: string | null = applyToken("", 0, "hi");
  client.watch(cid, handlers).close();
  const exported: ConversationExport = await client.exportConversationJson(cid);
  const md: { filename: string; text: string } = await client.exportConversation(cid, "markdown");
  const deleted: ConversationDeleteResponse = await client.deleteConversation(cid);
  void [item.id, action, text, ChatbotError, exported.messages.length, md.filename, deleted.alreadyDeleted];
  return snap.state;
}
