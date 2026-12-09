/**
 * Speech playback (2.9): reading an answer aloud with the browser's speech voices (Web Speech API).
 *
 * Browser and operating-system voices are NOT guaranteed to run on the device: some (for example many "Google" or
 * "Natural" voices) send the text to an online service. `localVoicesOnly` keeps only voices the browser marks as
 * local (`localService`); that is the browser's claim, not something this module can verify.
 */

export type SpeechLanguage = "en" | "ko";

export interface SpeakOptions {
  language: SpeechLanguage;
  onEnd?: () => void;
  onError?: (code: "unavailable" | "no_voice" | "failed") => void;
}

export interface SpeechPlayer {
  /** True when this player can speak at all in this browser. */
  available(): boolean;
  /** Speak (stopping anything already being spoken). */
  speak(text: string, opts: SpeakOptions): void;
  /** Stop speaking now. Safe to call at any time. */
  stop(): void;
  readonly speaking: boolean;
}

interface VoiceLike {
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
}

/** The best voice for a language: exact region first (en-US, ko-KR), then any of the language; local voices first. */
export function pickVoice<V extends VoiceLike>(voices: readonly V[], language: SpeechLanguage, localOnly: boolean): V | null {
  const want = language === "ko" ? "ko-kr" : "en-us";
  const pool = voices.filter((v) => v.lang.toLowerCase().replace("_", "-").startsWith(language) && (!localOnly || v.localService));
  if (!pool.length) return null;
  const score = (v: V) => (v.lang.toLowerCase().replace("_", "-") === want ? 4 : 0) + (v.localService ? 2 : 0) + (v.default ? 1 : 0);
  return [...pool].sort((a, b) => score(b) - score(a))[0];
}

/** Sentences no longer than `max` characters (long utterances are cut off by some browsers). */
export function speechChunks(text: string, max = 220): string[] {
  const out: string[] = [];
  // split after sentence punctuation followed by a space (so "3.5" or "v2.9" stay whole), and at line ends
  for (const sentence of text.split(/(?<=[.!?。！？])\s+|\n+/)) {
    let s = sentence.trim();
    while (s.length > max) {
      const cut = s.lastIndexOf(" ", max) > max / 2 ? s.lastIndexOf(" ", max) : max;
      out.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
    }
    if (s) out.push(s);
  }
  return out;
}

const SAY = {
  en: { code: "Code omitted.", link: "link", table: "A table follows." },
  ko: { code: "코드는 생략합니다.", link: "링크", table: "다음은 표입니다." },
};

/**
 * Speakable text from an answer's Markdown: formatting marks, code blocks, raw URLs, images, HTML and citation
 * markers are removed or replaced with a short word; words and numbers are kept as written.
 */
export function prepareSpeechText(markdown: string, language: SpeechLanguage = "en"): string {
  const say = SAY[language];
  let t = markdown.replace(/\r\n?/g, "\n");
  t = t.replace(/^(```|~~~)[^\n]*\n[\s\S]*?(\n\1[^\n]*|$)/gm, `\n${say.code}\n`); // fenced code blocks
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt); // images: their description only
  t = t.replace(/\[([^\]]+)\]\((?:[^)(]|\([^)]*\))*\)/g, "$1"); // links: their text
  t = t.replace(/<https?:\/\/[^>]+>/g, say.link);
  t = t.replace(/\bhttps?:\/\/[^\s)]+/g, say.link); // bare URLs are not read out
  t = t.replace(/<[^>\n]+>/g, ""); // HTML tags
  t = t.replace(/`([^`\n]+)`/g, "$1"); // inline code: its text
  t = t.replace(/\[(\d{1,3})\](?!\()/g, ""); // citation markers like [1]
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, ""); // headings
  t = t.replace(/^\s{0,3}>\s?/gm, ""); // quotes
  t = t.replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+/gm, ""); // list markers
  t = t.replace(/^\s*\|?\s*:?-{3,}.*$/gm, ""); // table separator rows
  if (/^\s*\|.*\|\s*$/m.test(t)) t = `${t.replace(/^(\s*\|.*\|\s*)$/m, `${say.table}\n$1`)}`;
  t = t.replace(/^\s*\|(.*)\|\s*$/gm, (_m, row: string) => `${row.split("|").map((c) => c.trim()).filter(Boolean).join(", ")}.`); // table rows
  t = t.replace(/(\*\*|__)(.+?)\1/g, "$2").replace(/(^|[^*\w])\*(?!\s)([^*\n]+)\*(?!\w)/g, "$1$2").replace(/(^|\W)_(?!\s)([^_\n]+)_(?!\w)/g, "$1$2").replace(/~~(.+?)~~/g, "$1");
  t = t.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, ""); // rules
  t = t.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n").trim();
  // end each line as a sentence so the voice pauses between items
  return t
    .split("\n")
    .map((l) => (/[.!?。！？:,]$/.test(l) ? l : `${l}.`))
    .join(" ");
}

type SynthLike = {
  speak(u: unknown): void;
  cancel(): void;
  getVoices(): VoiceLike[];
  speaking?: boolean;
  addEventListener?: (t: string, f: () => void) => void;
};

export class BrowserSpeechPlayer implements SpeechPlayer {
  private generation = 0;
  private active = false;

  constructor(
    private readonly opts: { localVoicesOnly?: boolean } = {},
    private readonly synth: SynthLike | undefined = (globalThis as { speechSynthesis?: SynthLike }).speechSynthesis,
    private readonly Utterance: (new (text: string) => { lang: string; voice: unknown; onend: (() => void) | null; onerror: ((e: { error?: string }) => void) | null }) | undefined = (
      globalThis as unknown as { SpeechSynthesisUtterance?: never }
    ).SpeechSynthesisUtterance,
  ) {}

  available(): boolean {
    return !!this.synth && typeof this.Utterance === "function";
  }

  get speaking(): boolean {
    return this.active;
  }

  speak(text: string, opts: SpeakOptions): void {
    this.stop();
    if (!this.available()) return opts.onError?.("unavailable");
    const voice = pickVoice(this.synth!.getVoices() ?? [], opts.language, !!this.opts.localVoicesOnly);
    // without a matching voice the browser picks one from the language tag; under localVoicesOnly that is refused
    if (!voice && this.opts.localVoicesOnly) return opts.onError?.("no_voice");
    const chunks = speechChunks(text);
    if (!chunks.length) return opts.onEnd?.();
    const gen = ++this.generation;
    this.active = true;
    let i = 0;
    const next = () => {
      if (gen !== this.generation) return;
      if (i >= chunks.length) {
        this.active = false;
        return opts.onEnd?.();
      }
      const u = new this.Utterance!(chunks[i++]);
      u.lang = opts.language === "ko" ? "ko-KR" : "en-US";
      if (voice) u.voice = voice;
      u.onend = next;
      u.onerror = (e) => {
        if (gen !== this.generation) return; // stopped on purpose ("interrupted"/"canceled")
        this.active = false;
        opts.onError?.(e?.error === "not-allowed" ? "unavailable" : "failed");
      };
      this.synth!.speak(u);
    };
    next();
  }

  stop(): void {
    this.generation++;
    this.active = false;
    try {
      this.synth?.cancel();
    } catch {
      /* nothing to stop */
    }
  }
}
