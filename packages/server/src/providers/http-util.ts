import { SSEParser } from "@triple-h/chatbot/protocol";
import { resolveSecret } from "../config.js";
import { ProviderError } from "./types.js";

/** fetch with a timeout that also follows the caller's abort signal. */
export async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return res;
  } catch (e) {
    if (signal?.aborted) throw e;
    if (controller.signal.aborted) throw new ProviderError(`The upstream service did not answer within ${timeoutMs} ms`, "upstream_timeout", true);
    throw new ProviderError(`Could not reach the upstream service: ${(e as Error).message}`, "upstream_unreachable", true);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function ensureOk(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  const text = await res.text().catch(() => "");
  const retryable = res.status >= 500 || res.status === 429;
  // upstream bodies can contain internal details: log-sized excerpt only, never forwarded raw to browsers
  throw new ProviderError(`${what} answered HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`, `upstream_http_${res.status}`, retryable);
}

/** Resolve configured headers ("env:NAME" values come from the server environment). */
export function resolveHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const value = resolveSecret(v);
    if (value) out[k] = value;
  }
  return out;
}

/** Read an SSE response body and yield [event, data] pairs as they arrive. */
export async function* readSSE(res: Response): AsyncIterable<{ event: string; data: string }> {
  if (!res.body) return;
  const queue: { event: string; data: string }[] = [];
  const parser = new SSEParser((event, data) => queue.push({ event, data }));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.push(decoder.decode(value, { stream: true }));
    while (queue.length) yield queue.shift()!;
  }
  parser.push(decoder.decode());
  parser.end();
  while (queue.length) yield queue.shift()!;
}

/** Read newline-delimited JSON (Ollama streaming format). */
export async function* readNDJSON(res: Response): AsyncIterable<unknown> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield JSON.parse(rest);
}

/** Read a dotted path such as "data.reply" or "results" from a JSON value. */
export function getPath(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let cur: unknown = value;
  for (const key of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}
