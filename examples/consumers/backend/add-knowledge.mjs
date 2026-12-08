// Adds one FICTIONAL document to the external demo project, as the fictional admin "alice", through the public
// headless client. Server-to-server (no browser Origin), so allowBrowserIngest is not needed.
import { ChatClient } from "@triple-h/chatbot/client";

const api = process.env.CHATBOT_API_URL ?? "http://127.0.0.1:4511";
const idp = process.env.IDP_URL ?? "http://127.0.0.1:4513";
const getToken = async () => (await (await fetch(`${idp}/token?user=alice`)).json()).token;
const client = new ChatClient({ baseUrl: api, projectId: "external-demo", getToken });

const existing = await client.listDocuments();
if (existing.some((d) => d.sourceId.endsWith("lumen-warranty"))) {
  console.log("[knowledge] already present");
} else {
  const doc = await client.addDocument({
    sourceId: "lumen-warranty",
    title: "Lumen kettle warranty (fictional)",
    text: "The Lumen kettle warranty lasts three years from the date of purchase. Repairs are free during the warranty. (Fictional product sheet.)",
    visibility: "project",
  });
  console.log(`[knowledge] added ${doc.id} (${doc.visibility})`);
}
