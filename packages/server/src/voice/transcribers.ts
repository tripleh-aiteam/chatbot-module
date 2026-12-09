/**
 * Transcription adapters (2.9). Server side only; credentials stay in the server environment.
 *
 *   mock          Deterministic text per language, for tests and reviews. No audio is analysed.
 *   whisper-http  An OpenAI-compatible POST …/audio/transcriptions endpoint (multipart: file, model, language,
 *                 response_format=json). Self-hosted Whisper servers (for example faster-whisper or whisper.cpp
 *                 servers that implement this route) and OpenAI's own API speak it. Where it runs is declared with
 *                 `location`; a "remote" one needs the project's explicit permission (voice.transcription.allowRemote).
 *
 * Nothing here retries: a request whose outcome is uncertain is reported, never sent again. Cancelling aborts the
 * HTTP request; a server that already received the audio may still finish its work (it cannot be recalled).
 */
import { resolveSecret } from "../config.js";
import { fetchWithTimeout } from "../providers/http-util.js";
import type { AudioContainer } from "./audio.js";

export interface TranscribeInput {
  audio: Uint8Array;
  container: AudioContainer;
  contentType: string;
  /** "en", "ko", or undefined to let the service detect it. */
  language?: string;
  /** DEVELOPMENT ONLY (mock with faults): "fail", "slow", "hang" or "empty". */
  fault?: string;
}

export interface Transcript {
  text: string;
  language?: string;
}

export interface Transcriber {
  readonly kind: "mock" | "whisper-http";
  readonly location: "local" | "remote";
  transcribe(input: TranscribeInput, signal: AbortSignal): Promise<Transcript>;
}

export class TranscriptionError extends Error {
  constructor(
    readonly code: "transcription_failed" | "transcription_timeout" | "transcription_unavailable" | "transcription_cancelled",
    message: string,
  ) {
    super(message);
  }
}

export const MOCK_TRANSCRIPTS: Record<string, string> = {
  en: "Please open the monthly sales report for March.",
  ko: "삼월 월간 판매 보고서를 열어 주세요.",
};

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(new TranscriptionError("transcription_cancelled", "Cancelled."))), { once: true });
  });

export class MockTranscriber implements Transcriber {
  readonly kind = "mock" as const;
  readonly location = "local" as const;

  constructor(
    private readonly delayMs = 150,
    private readonly faults = false,
  ) {}

  async transcribe(input: TranscribeInput, signal: AbortSignal): Promise<Transcript> {
    const fault = this.faults ? input.fault : undefined;
    if (fault === "hang") await wait(10 * 60_000, signal);
    await wait(fault === "slow" ? 4_000 : this.delayMs, signal);
    if (fault === "fail") throw new TranscriptionError("transcription_failed", "The transcription service failed (simulated).");
    if (fault === "empty") return { text: "", language: input.language };
    const language = input.language === "ko" ? "ko" : "en";
    return { text: MOCK_TRANSCRIPTS[language], language };
  }
}

const EXT: Record<AudioContainer, string> = { webm: "webm", ogg: "ogg", mp4: "m4a", wav: "wav" };

export class WhisperHttpTranscriber implements Transcriber {
  readonly kind = "whisper-http" as const;

  constructor(
    private readonly url: string,
    private readonly model: string,
    readonly location: "local" | "remote",
    private readonly apiKey?: string,
  ) {}

  async transcribe(input: TranscribeInput, signal: AbortSignal): Promise<Transcript> {
    const key = this.apiKey ? resolveSecret(this.apiKey) : undefined;
    if (this.apiKey && !key) throw new TranscriptionError("transcription_unavailable", "The transcription service has no key configured.");
    const form = new FormData();
    // the type and the extension name the container that was verified from the bytes, not what the client claimed
    form.append("file", new Blob([new Uint8Array(input.audio)], { type: input.contentType }), `recording.${EXT[input.container]}`);
    form.append("model", this.model);
    form.append("response_format", "json");
    if (input.language) form.append("language", input.language);
    let res: Response;
    try {
      // the overall deadline is the caller's signal; this timeout only guards a connection that never answers
      res = await fetchWithTimeout(this.url, { method: "POST", headers: key ? { authorization: `Bearer ${key}` } : {}, body: form }, 10 * 60_000, signal);
    } catch (e) {
      if (signal.aborted) throw new TranscriptionError("transcription_cancelled", "Cancelled.");
      throw new TranscriptionError("transcription_unavailable", `The transcription service could not be reached (${(e as { code?: string }).code ?? "network"}).`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new TranscriptionError(res.status >= 500 || res.status === 429 ? "transcription_unavailable" : "transcription_failed", `The transcription service answered ${res.status}.`);
    }
    let body: { text?: unknown; language?: unknown };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new TranscriptionError("transcription_failed", "The transcription service returned something unreadable.");
    }
    if (typeof body?.text !== "string") throw new TranscriptionError("transcription_failed", "The transcription service returned no text.");
    return { text: body.text, language: typeof body.language === "string" ? body.language : input.language };
  }
}
