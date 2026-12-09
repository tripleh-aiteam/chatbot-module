/**
 * The provider chain (2.7): the project's provider, then its configured fallbacks, with deadlines and cooldown.
 *
 * Rules (docs/PROVIDERS.md):
 * - A fallback is tried only when a provider fails BEFORE its first piece of text. Once text was shown, a failure ends
 *   the answer as before (no splicing of two models' words).
 * - Retries on the same provider: `providerPolicy.retries` (default 0, so nothing is retried on its own) and only for
 *   errors marked retryable.
 * - A provider is skipped when:
 *     it is cooling down (after `cooldown.failures` failures in a row, for `cooldown.ms`);
 *     its `contextWindow` is smaller than the prompt;
 *     it is remote, it is a fallback, and the call carries retrieved knowledge or attachments, unless
 *     `providerPolicy.remoteFallbackWithContext` is true.
 * - Deadlines: `timeouts.firstTokenMs` until the first text, `timeouts.idleMs` between pieces. Past them the call is
 *   aborted and counts as a retryable failure.
 * Cooldown state is per process (like the rate limiter); several instances keep their own.
 */
import { estimateTokens, estimateToolTokens } from "../context-budget.js";
import { ProviderError, type ChatProvider, type ProviderChunk, type ProviderInput } from "./types.js";

export interface ChainEntry {
  provider: ChatProvider;
  location: "local" | "remote";
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Whether this model is sent tool definitions (2.8.1). Default true. */
  tools?: boolean;
  firstTokenMs: number;
  idleMs: number;
}

export interface ChainPolicy {
  retries: number;
  remoteFallbackWithContext: boolean;
  cooldownFailures: number;
  cooldownMs: number;
}

export const DEFAULT_POLICY: ChainPolicy = { retries: 0, remoteFallbackWithContext: false, cooldownFailures: 3, cooldownMs: 30_000 };

interface Health {
  failures: number;
  until: number;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/** Streams `provider` with first-piece and idle deadlines; aborts the provider's request when one passes. */
export async function* withDeadlines(provider: ChatProvider, input: ProviderInput, signal: AbortSignal, firstTokenMs: number, idleMs: number): AsyncIterable<ProviderChunk> {
  const inner = new AbortController();
  const onAbort = () => inner.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const it = provider.stream(input, inner.signal)[Symbol.asyncIterator]();
  let sawText = false;
  try {
    for (;;) {
      const limit = sawText ? idleMs : firstTokenMs;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), limit)));
      const next = await Promise.race([it.next(), timeout]).finally(() => clearTimeout(timer));
      if (next === "timeout") {
        inner.abort(new Error("deadline"));
        void it.return?.(undefined)?.catch?.(() => undefined);
        throw new ProviderError(sawText ? `The model stopped sending for ${limit} ms` : `The model sent nothing for ${limit} ms`, sawText ? "upstream_idle_timeout" : "upstream_first_token_timeout", true);
      }
      if (next.done) return;
      if (next.value.type === "text") sawText = true;
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export class ProviderChain implements ChatProvider {
  private readonly health: Health[];

  constructor(
    readonly entries: ChainEntry[],
    readonly policy: ChainPolicy = DEFAULT_POLICY,
    private readonly now: () => number = Date.now,
  ) {
    if (!entries.length) throw new Error("a provider chain needs at least one provider");
    this.health = entries.map(() => ({ failures: 0, until: 0 }));
  }

  get kind(): string {
    return this.entries[0].provider.kind;
  }

  get model(): string | undefined {
    return this.entries[0].provider.model;
  }

  /** For tests and diagnostics: per provider, consecutive failures and cooldown end (ms since epoch, 0 = none). */
  status(): { kind: string; model?: string; failures: number; coolingDownUntil: number }[] {
    return this.entries.map((e, i) => ({ kind: e.provider.kind, model: e.provider.model, failures: this.health[i].failures, coolingDownUntil: this.health[i].until }));
  }

  private skipReason(i: number, input: ProviderInput, textTokens: number): string | null {
    const e = this.entries[i];
    const promptTokens = textTokens + (e.tools === false ? 0 : estimateToolTokens(input.tools));
    // cooling down only matters when another provider can take the call; a lone provider is always tried
    const now = this.now();
    if (this.health[i].until > now && this.health.some((h, j) => j !== i && h.until <= now)) return "cooling_down";
    if (e.contextWindow !== undefined && promptTokens + (input.maxOutputTokens ?? e.maxOutputTokens ?? 0) > e.contextWindow) return "context_too_small";
    if (i > 0 && e.location === "remote" && !this.policy.remoteFallbackWithContext && (input.carries?.evidence || input.carries?.attachments)) {
      return "remote_with_context";
    }
    return null;
  }

  private failed(i: number) {
    const h = this.health[i];
    h.failures++;
    if (h.failures >= this.policy.cooldownFailures) h.until = this.now() + this.policy.cooldownMs;
  }

  private succeeded(i: number) {
    this.health[i] = { failures: 0, until: 0 };
  }

  async *stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const promptTokens = input.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    const skipped: { index: number; reason: string }[] = [];
    let lastError: ProviderError | undefined;
    for (let i = 0; i < this.entries.length; i++) {
      const reason = this.skipReason(i, input, promptTokens);
      if (reason) {
        skipped.push({ index: i, reason });
        continue;
      }
      const e = this.entries[i];
      for (let attempt = 0; attempt <= this.policy.retries; attempt++) {
        if (signal.aborted) return;
        if (attempt > 0) await sleep(250 * 2 ** (attempt - 1), signal);
        let sentText = false;
        let routed = false;
        try {
          const call = { ...input, maxOutputTokens: input.maxOutputTokens ?? e.maxOutputTokens, tools: e.tools === false ? undefined : input.tools };
          for await (const chunk of withDeadlines(e.provider, call, signal, e.firstTokenMs, e.idleMs)) {
            if (!routed && (chunk.type === "text" || chunk.type === "action" || chunk.type === "tool_call")) {
              routed = true;
              yield { type: "route", provider: e.provider.kind, model: e.provider.model, index: i, fallback: i > 0, skipped: [...skipped] };
            }
            if (chunk.type === "text") sentText = true;
            yield chunk;
          }
          this.succeeded(i);
          if (!routed) yield { type: "route", provider: e.provider.kind, model: e.provider.model, index: i, fallback: i > 0, skipped: [...skipped] };
          return;
        } catch (err) {
          if (signal.aborted) throw err;
          const pe = err instanceof ProviderError ? err : new ProviderError((err as Error).message, "provider_failed", true);
          this.failed(i);
          if (sentText || routed) throw pe; // the person already sees this provider's words: end here
          lastError = pe;
          if (!pe.retryable) break; // retrying the same request would fail the same way; try the next provider
        }
      }
      skipped.push({ index: i, reason: lastError?.code ?? "failed" });
    }
    if (lastError) throw lastError;
    throw new ProviderError(`No configured model could take this request (${skipped.map((s) => s.reason).join(", ")})`, "no_eligible_provider", false);
  }
}
