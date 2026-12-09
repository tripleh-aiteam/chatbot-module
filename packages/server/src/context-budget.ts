/**
 * Model-aware context budgeting (2.5). Decides how much retrieved evidence, attachment text and earlier conversation
 * fit into one model call, so nothing is cut off silently by the model service.
 *
 * Token counts are ESTIMATES (there is no tokenizer per model): Hangul, CJK and kana count one token per character,
 * other text one token per 4 characters, rounded up, plus a small cost per message. The estimate errs on the large
 * side for English and is close for Korean. `contextWindow` should be the model's documented window.
 *
 * Priority: system rules and the user's message (always) > evidence (best-ranked first, at most rag.contextTokens)
 * > attachments > earlier conversation (newest first). What does not fit is left out and reported in BudgetReport.
 * A passage or attachment that is cut gets an explicit "[… cut to fit]" marker, so the model knows it is partial.
 */
import type { PromptMessage } from "./providers/index.js";

export const DEFAULT_CONTEXT_WINDOW = 8_192;
export const DEFAULT_ANSWER_TOKENS = 1_024;
export const DEFAULT_EVIDENCE_TOKENS = 2_500;
/** Below this many tokens a cut passage is not worth sending. */
const MIN_PIECE = 120;
const PER_MESSAGE = 4;
export const CUT_MARKER = "[… cut to fit]";

const WIDE = /[ᄀ-ᇿ぀-ヿ㄰-㆏㐀-䶿一-鿿가-힯豈-﫿]/gu;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const wide = text.match(WIDE)?.length ?? 0;
  return wide + Math.ceil((text.length - wide) / 4);
}

/** Tool definitions as sent to a model (2.8.1): their JSON, plus a small per-tool overhead for the provider's framing. */
export function estimateToolTokens(tools: readonly unknown[] | undefined): number {
  if (!tools?.length) return 0;
  return estimateTokens(JSON.stringify(tools)) + tools.length * 8;
}

/** The longest prefix of `text` that fits in `tokens`, cut at a word or line boundary when one is near. */
export function cutToTokens(text: string, tokens: number): string {
  if (estimateTokens(text) <= tokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= tokens) lo = mid;
    else hi = mid - 1;
  }
  const head = text.slice(0, lo);
  const space = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\n"));
  return space > lo * 0.8 ? head.slice(0, space) : head;
}

export interface BudgetLimits {
  contextWindow: number;
  answerTokens: number;
  evidenceTokens: number;
}

export interface BudgetInput<E extends { text: string }> {
  fixed: string[];
  /** Tool definitions sent with the call (2.8.1); always included, counted like fixed text. */
  tools?: readonly unknown[];
  evidence: E[];
  attachments: { name: string; text: string }[];
  history: PromptMessage[];
}

export interface BudgetReport {
  limits: BudgetLimits;
  /** System rules, the application block and the user's message. */
  fixedTokens: number;
  /** Tool definitions sent with the call (2.8.1). */
  tools: { count: number; tokens: number };
  evidence: { given: number; cut: number; dropped: number; tokens: number };
  attachments: { given: number; cut: number; dropped: number; tokens: number };
  history: { given: number; dropped: number; tokens: number };
  /** Estimated input tokens of the whole call. */
  totalTokens: number;
}

export interface BudgetResult<E> {
  evidence: (E & { text: string })[];
  attachments: { name: string; text: string; cut: boolean }[];
  history: PromptMessage[];
  report: BudgetReport;
}

export class ContextTooLargeError extends Error {
  readonly code = "input_too_large";
}

export function planContext<E extends { text: string }>(input: BudgetInput<E>, limits: BudgetLimits): BudgetResult<E> {
  const fixedTokens = input.fixed.reduce((n, t) => n + estimateTokens(t) + PER_MESSAGE, 0);
  const toolTokens = estimateToolTokens(input.tools);
  let room = limits.contextWindow - limits.answerTokens - fixedTokens - toolTokens;
  if (room < 0) throw new ContextTooLargeError("The message and instructions alone do not fit the model's context window.");

  // evidence, best first; the last one that only partly fits is cut (with a marker) when enough of it remains
  const evidence: (E & { text: string })[] = [];
  let evTokens = 0;
  let evCut = 0;
  let evBudget = Math.min(limits.evidenceTokens, room);
  for (const e of input.evidence) {
    const cost = estimateTokens(e.text) + PER_MESSAGE;
    if (cost <= evBudget) {
      evidence.push(e);
      evBudget -= cost;
      evTokens += cost;
      continue;
    }
    if (evBudget >= MIN_PIECE) {
      const text = `${cutToTokens(e.text, evBudget - PER_MESSAGE - estimateTokens(CUT_MARKER) - 1)} ${CUT_MARKER}`;
      const t = estimateTokens(text) + PER_MESSAGE;
      evidence.push({ ...e, text });
      evTokens += t;
      evCut++;
    }
    break;
  }
  room -= evTokens;

  const attachments: { name: string; text: string; cut: boolean }[] = [];
  let atTokens = 0;
  let atCut = 0;
  for (const a of input.attachments) {
    const cost = estimateTokens(a.text) + PER_MESSAGE;
    if (cost <= room) {
      attachments.push({ ...a, cut: false });
      room -= cost;
      atTokens += cost;
    } else if (room >= MIN_PIECE) {
      const text = `${cutToTokens(a.text, room - PER_MESSAGE - estimateTokens(CUT_MARKER) - 1)} ${CUT_MARKER}`;
      const t = estimateTokens(text) + PER_MESSAGE;
      attachments.push({ ...a, text, cut: true });
      room -= t;
      atTokens += t;
      atCut++;
    }
  }

  // newest history first, whole messages only, kept in their original order
  const kept: PromptMessage[] = [];
  let hTokens = 0;
  for (let i = input.history.length - 1; i >= 0; i--) {
    const cost = estimateTokens(input.history[i].content) + PER_MESSAGE;
    if (cost > room) break;
    kept.unshift(input.history[i]);
    room -= cost;
    hTokens += cost;
  }

  return {
    evidence,
    attachments,
    history: kept,
    report: {
      limits,
      fixedTokens,
      tools: { count: input.tools?.length ?? 0, tokens: toolTokens },
      evidence: { given: evidence.length, cut: evCut, dropped: input.evidence.length - evidence.length, tokens: evTokens },
      attachments: { given: attachments.length, cut: atCut, dropped: input.attachments.length - attachments.length, tokens: atTokens },
      history: { given: kept.length, dropped: input.history.length - kept.length, tokens: hTokens },
      totalTokens: fixedTokens + toolTokens + evTokens + atTokens + hTokens,
    },
  };
}
