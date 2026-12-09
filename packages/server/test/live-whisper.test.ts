/**
 * OPT-IN: real speech recognition on the voice fixtures with a Whisper-compatible HTTP service YOU run, for example
 * a local faster-whisper / whisper.cpp server exposing POST /v1/audio/transcriptions.
 *
 *   LIVE_WHISPER_URL=http://127.0.0.1:9000/v1/audio/transcriptions LIVE_WHISPER_MODEL=base \
 *     npx vitest run --project server packages/server/test/live-whisper.test.ts
 *
 * Skipped when LIVE_WHISPER_URL is not set (it is not part of `verify`). Nothing is downloaded by this test. Scored with
 * the rubric in docs/VOICE.md: words for English (WER), characters for Korean (CER), after normalising case,
 * punctuation, spaces and number words, so punctuation differences never fail a result.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { inspectAudio } from "../src/voice/audio.js";
import { WhisperHttpTranscriber } from "../src/voice/transcribers.js";

const URL = process.env.LIVE_WHISPER_URL;
const MODEL = process.env.LIVE_WHISPER_MODEL ?? "base";
const LOCATION = process.env.LIVE_WHISPER_LOCATION === "remote" ? "remote" : "local";
const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../apps/showcase/public/review-fixtures");
const FIXTURES: { file: string; language: "en" | "ko"; text: string }[] = JSON.parse(readFileSync(path.join(FIX, "voice-fixtures.json"), "utf8")).fixtures;

/** Rubric normalisation: lower case, no punctuation, single spaces, a few number words as digits. */
export function normalise(s: string): string {
  const words: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };
  return s
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => words[w] ?? w)
    .join(" ");
}

function distance<T>(a: T[], b: T[]): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** English: word error rate. Korean: character error rate without spaces (spacing varies between systems). */
export function errorRate(expected: string, got: string, language: "en" | "ko"): number {
  const e = normalise(expected);
  const g = normalise(got);
  const unit = (s: string) => (language === "ko" ? [...s.replace(/\s/g, "")] : s.split(" ").filter(Boolean));
  const ref = unit(e);
  return ref.length ? distance(ref, unit(g)) / ref.length : 0;
}

describe("rubric", () => {
  it("ignores punctuation and case, and counts real mistakes", () => {
    expect(errorRate("Please open the monthly sales report for March.", "please open the monthly sales report for march", "en")).toBe(0);
    expect(errorRate("Please open the monthly sales report for March.", "Please open the weekly sales report for March", "en")).toBeCloseTo(1 / 8);
    expect(errorRate("삼월 월간 판매 보고서를 열어 주세요.", "삼월 월간판매 보고서를 열어주세요", "ko")).toBe(0);
  });
});

describe.skipIf(!URL)(`LIVE Whisper-compatible service at ${URL ?? "(not set)"}`, () => {
  for (const f of FIXTURES) {
    it(`${f.file}: error rate within the rubric (en WER <= 0.25, ko CER <= 0.25)`, async () => {
      const audio = readFileSync(path.join(FIX, f.file));
      const info = inspectAudio(audio);
      const t = new WhisperHttpTranscriber(URL!, MODEL, LOCATION, process.env.LIVE_WHISPER_KEY ? "env:LIVE_WHISPER_KEY" : undefined);
      const out = await t.transcribe({ audio, container: info.container, contentType: info.container === "wav" ? "audio/wav" : "audio/webm", language: f.language }, AbortSignal.timeout(120_000));
      const rate = errorRate(f.text, out.text, f.language);
      console.log(`[live-whisper] ${f.file} (${f.language}): "${out.text}" -> ${f.language === "ko" ? "CER" : "WER"} ${rate.toFixed(3)}`);
      expect(rate).toBeLessThanOrEqual(0.25);
    }, 180_000);
  }
});
