/**
 * Deterministic mock provider: no network, no API key, same input -> same output.
 * Used for local development, the showcase, and automated tests. Its replies say clearly that no model was called.
 */
import { WITHHELD_ANSWER } from "../history.js";
import { ProviderError, type ChatProvider, type ProviderChunk, type ProviderInput } from "./types.js";

export class MockProvider implements ChatProvider {
  readonly kind = "mock";
  readonly model = "mock-1";

  private readonly failedOnce = new Set<string>();

  /** `faults` enables development-only fault injection (see ProviderConfig "mock"); assertAuthPolicy refuses it in production. */
  constructor(
    private readonly delayMs = 15,
    private readonly faults = false,
  ) {}

  async *stream(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderChunk> {
    const q = input.query;
    // [badcite]: the answer cites a source number that was not given, so the citation check can be seen (2.5)
    const reply = mockReply(input) + (this.faults && q.includes("[badcite]") ? `\nThis sentence cites a source that was not given [${input.citations.length + 7}].` : "");
    const slow = this.faults && q.includes("[slow]");
    // [hold]: after the first piece, wait 25 s (longer than the review page's 20-second token) so auth expiry can be seen
    const hold = this.faults && q.includes("[hold]");
    const onceKey = `${input.conversationId}|${q}`;
    const fail = this.faults && (q.includes("[fail]") || (q.includes("[fail-once]") && !this.failedOnce.has(onceKey)));
    const pieces = chunk(reply);
    for (let i = 0; i < pieces.length; i++) {
      if (signal.aborted) return;
      const delay = slow ? Math.max(this.delayMs, 120) : this.delayMs;
      if (delay > 0) await sleep(delay, signal);
      if (signal.aborted) return;
      if (fail && i === Math.min(4, pieces.length - 1)) {
        if (q.includes("[fail-once]")) this.failedOnce.add(onceKey);
        throw new ProviderError("injected failure (development fault injection)", "injected_failure", true);
      }
      yield { type: "text", delta: pieces[i] };
      if (hold && i === 0) {
        await sleep(25_000, signal);
        if (signal.aborted) return;
      }
    }
    for (const action of mockActions(input)) yield { type: "action", action };
    for (const call of mockToolCalls(input)) yield call;
    yield { type: "usage", inputTokens: countWords(input.messages.map((m) => m.content).join(" ")), outputTokens: countWords(reply) };
    yield { type: "finish", reason: "stop" };
  }
}

export function mockReply(input: ProviderInput): string {
  const ko = input.language === "ko";
  const name = input.project.name;
  const q = input.query.trim().replace(/\s+/g, " ").slice(0, 200);
  const lines: string[] = [];
  if (input.citations.length) {
    lines.push(ko ? `${name} 지식에서 찾은 내용입니다:` : `Here is what I found in the ${name} knowledge base:`);
    for (const c of input.citations.slice(0, 3)) {
      lines.push(`- ${c.title}: ${firstSentence(c.snippet)} [${c.index}]`);
    }
  } else {
    lines.push(ko ? `${name} 도우미의 모의 응답입니다. 질문: "${q}"` : `Mock reply from the ${name} assistant. You asked: "${q}"`);
  }
  if (/\bmarkdown\b|마크다운/i.test(q)) lines.push(MARKDOWN_SAMPLE);
  if (/\blong\b|길게/i.test(q)) {
    // a predictable long answer, useful for trying Stop and scrolling
    for (let i = 1; i <= 8; i++) lines.push(ko ? `${i}. 긴 답변을 시험하기 위한 고정된 문장입니다.` : `${i}. This is a fixed sentence that makes the answer long enough to try Stop and scrolling.`);
  }
  const earlier = input.history.filter((m) => m.role === "assistant");
  if (earlier.length) {
    // Reports what the model was given, without repeating it: lets reviewers see history protection work.
    const withheld = earlier.filter((m) => m.content === WITHHELD_ANSWER).length;
    lines.push(
      ko
        ? `(이전 답변 ${earlier.length}개가 모델에 전달되었습니다. 그중 ${withheld}개는 더 이상 접근할 수 없는 출처 때문에 가려졌습니다.)`
        : `(Earlier answers sent to the model: ${earlier.length}; withheld because a source is no longer available: ${withheld}.)`,
    );
  }
  lines.push(ko ? "(결정적 모의 공급자: 실제 모델을 호출하지 않았습니다.)" : "(Deterministic mock provider: no model was called.)");
  return lines.join("\n");
}

/**
 * Fixed Markdown answer (ask for "markdown"): headings, emphasis, a table, a code block, a safe link, and content that
 * must stay inert (raw HTML, a javascript: link, an external image). Lets reviewers see the safe renderer at work.
 */
export const MARKDOWN_SAMPLE = [
  "## Formatting sample",
  "",
  "**Bold**, *italic*, ~~strikethrough~~ and `inline code`. 한국어 **굵게**.",
  "",
  "| Item | Qty | Price |",
  "|:-----|----:|:-----:|",
  "| Kettle | 2 | 39.00 |",
  "| Filter | 10 | 4.50 |",
  "",
  "```ts",
  "const total = 2 * 39 + 10 * 4.5;",
  "console.log(total);",
  "```",
  "",
  "1. First step",
  "2. Second step",
  "   - a nested note",
  "",
  "> A quoted line.",
  "",
  "A safe link: [example.com](https://example.com). Inert: <script>alert('x')</script> [bad link](javascript:alert(1)) ![external image](https://images.example.com/chart.png)",
].join("\n");

function mockActions(input: ProviderInput): unknown[] {
  const out: unknown[] = [];
  const open = /\bopen\s+(\/[\w\-/]*)/i.exec(input.query);
  if (open) out.push({ type: "navigate", to: open[1], label: `Open ${open[1]}` });
  // "run command NAME": a ui_command button, so host apps can try their registered commands (runs only on click)
  const run = /\brun command ([a-z][a-z0-9_]{0,63})\b/i.exec(input.query);
  if (run) out.push({ type: "ui_command", command: run[1].toLowerCase(), label: `Run ${run[1].toLowerCase()}` });
  if (/\bhelp\b|도움/i.test(input.query) && input.project.suggestions?.length) {
    out.push({ type: "suggest_replies", replies: input.project.suggestions.slice(0, 3) });
  }
  return out;
}

/**
 * Tool calls, like a model with tool calling would make (2.8), when the server offered tools:
 *   "go to page ID"            -> open_page { page: ID }   (only an id the server offered)
 *   "use tool NAME {json}"     -> NAME with those arguments (the server still checks name, roles and parameters)
 */
function mockToolCalls(input: ProviderInput): ProviderChunk[] {
  if (!input.tools?.length) return [];
  const out: ProviderChunk[] = [];
  const page = /\bgo to page ([a-z0-9][a-z0-9_-]{0,63})\b/i.exec(input.query);
  if (page && input.tools.some((t) => t.name === "open_page")) out.push({ type: "tool_call", name: "open_page", arguments: { page: page[1].toLowerCase() } });
  const tool = /\buse tool ([a-z][a-z0-9_]{0,63})\b\s*(\{[^}]*\})?/i.exec(input.query);
  if (tool) {
    let args: unknown = {};
    try {
      args = tool[2] ? JSON.parse(tool[2]) : {};
    } catch {
      args = { unparsed: tool[2] };
    }
    out.push({ type: "tool_call", name: tool[1].toLowerCase(), arguments: args });
  }
  return out;
}

/** Split into word-sized pieces that keep whitespace, so the concatenation equals the original. */
export function chunk(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

function firstSentence(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  const m = /^(.{20,200}?[.!?。])(\s|$)/.exec(t);
  return m ? m[1] : t.slice(0, 160);
}

function countWords(text: string): number {
  return (text.match(/\S+/g) ?? []).length;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}
