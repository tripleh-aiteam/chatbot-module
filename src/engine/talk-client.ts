/**
 * Talk client — sends natural-language queries to the agent's /chatbot/talk
 * endpoint and returns the assistant's reply.
 *
 * The backend is responsible for:
 *   1. LLM-based intent classification using the agent's intent list
 *   2. Knowledge lookup (calling the agent's data endpoints)
 *   3. Natural-language reply generation
 *
 * The frontend just forwards the query + language + agent identifier.
 */

import type { AgentConfig, AgentIntent, ConversationTurn, TalkRequest, TalkResponse } from "../types";

/**
 * Convert the frontend AgentIntent shape into the backend's flat dict shape.
 * Backend wants: { name, description, examples: [...] }
 * Frontend has:  { name, description, examples: { en: [...], ko: [...] }, action }
 */
function flattenIntents(intents: AgentIntent[]): Array<Record<string, unknown>> {
  return intents.map(it => ({
    name: it.name,
    description: it.description,
    examples: [...(it.examples?.en || []), ...(it.examples?.ko || [])],
  }));
}

export async function ask(
  config: AgentConfig,
  query: string,
  language: TalkRequest["language"] = "auto",
  options?: { history?: ConversationTurn[]; currentPath?: string },
): Promise<TalkResponse> {
  const url = `${config.apiBase.replace(/\/$/, "")}/chatbot/talk`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(config.authHeaders ? config.authHeaders() : {}),
  };
  // Send the agent's OWN intents + knowledge base so the backend has no
  // agent-specific code. Each agent's frontend config is the single source
  // of truth for what its chatbot knows.
  const body = {
    query,
    language,
    agentId: config.agentId,
    intents: flattenIntents(config.intents || []),
    knowledgeBase: config.knowledgeBase,
    history: options?.history,
    currentPath: options?.currentPath,
    // Privacy/redaction controls — agents that handle sensitive data set these
    // in their config so the backend skips logging or scrubs PII before persist.
    privacy: config.privacy,
  };

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Talk request failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const data = (await res.json()) as TalkResponse;
  if (!data.language) data.language = language === "ko" ? "ko" : "en";
  return data;
}

/**
 * Send a recorded audio blob for transcription. Backend returns text.
 * Used by both push-to-talk and wake-word VAD paths.
 */
export async function transcribe(
  config: AgentConfig,
  audioBlob: Blob,
): Promise<{ transcript: string; language: string }> {
  const url = `${config.apiBase.replace(/\/$/, "")}/chatbot/transcribe`;
  const headers: Record<string, string> = {
    ...(config.authHeaders ? config.authHeaders() : {}),
  };
  const fd = new FormData();
  fd.append("file", audioBlob, "speech.webm");
  const res = await fetch(url, { method: "POST", headers, body: fd });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Transcribe failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  return { transcript: data.transcript || "", language: data.language || "auto" };
}
