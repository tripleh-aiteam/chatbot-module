/**
 * Voice settings of a project (2.9; docs/VOICE.md). Omit `voice` (or set enabled: false) and nothing about voice is
 * offered: no route accepts audio and the panel shows no microphone or read-aloud controls.
 */
import type { VoiceInfo } from "@triple-h/chatbot/protocol";
import type { ProjectConfig } from "../projects.js";

export interface TranscriptionConfig {
  /** "mock" (tests and reviews) or "whisper-http" (an OpenAI-compatible …/audio/transcriptions endpoint). */
  kind: "mock" | "whisper-http";
  /** whisper-http: the full endpoint URL, or "env:NAME". */
  url?: string;
  /** whisper-http: the model name the endpoint expects (for example "whisper-1" or "Systran/faster-whisper-small"). */
  model?: string;
  /** whisper-http: optional key, only as "env:NAME" or "file:PATH". */
  apiKey?: string;
  /** whisper-http: REQUIRED. "local" only for a service on infrastructure you control. mock is always local. */
  location?: "local" | "remote";
  /** Required to send audio to a "remote" service. Refused entirely under providerPolicy.localOnly. */
  allowRemote?: boolean;
  /** Longest recording accepted, in seconds (default 60, 1-600). */
  maxSeconds?: number;
  /** Largest upload accepted, in bytes (default 5 MiB, at most 25 MiB). */
  maxBytes?: number;
  /** Deadline for one transcription in milliseconds (default 30000, 1000-300000). */
  timeoutMs?: number;
  /** Transcriptions running at once for the whole project in this server process (default 4, 1-64). */
  maxConcurrent?: number;
  /** Transcriptions per user per minute (default 10, 1-120). One at a time per user, always. */
  perUserPerMinute?: number;
  /** Audio seconds per user per UTC day (optional). */
  dailySecondsPerUser?: number;
  /** mock only: delay before answering, in milliseconds (default 150). */
  delayMs?: number;
  /** DEVELOPMENT ONLY (mock): `?fault=fail|slow|hang|empty` simulates failures. Refused in production. */
  faults?: boolean;
}

export interface VoiceConfig {
  enabled?: boolean;
  transcription?: TranscriptionConfig;
  /**
   * Reading answers aloud. "browser" uses the browser's speech voices; "off" offers no read-aloud. Default: "browser",
   * except "off" under providerPolicy.localOnly (browser voices are not guaranteed to run on this device).
   * localVoicesOnly: use only voices the browser marks as local (`localService`); default true under localOnly.
   */
  speech?: { mode?: "browser" | "off"; localVoicesOnly?: boolean };
}

export const VOICE_DEFAULTS = { maxSeconds: 60, maxBytes: 5 * 1024 * 1024, timeoutMs: 30_000, maxConcurrent: 4, perUserPerMinute: 10, delayMs: 150 };
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const int = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);

/** Where audio goes: mock is local; whisper-http says so explicitly. */
export function transcriptionLocation(t: TranscriptionConfig): "local" | "remote" {
  return t.kind === "mock" ? "local" : (t.location ?? "remote");
}

export function voiceEnabled(p: ProjectConfig): boolean {
  return !!p.voice && p.voice.enabled !== false;
}

export function validateVoice(p: ProjectConfig, where: string): void {
  const v = p.voice;
  if (v === undefined) return;
  const w = `${where}: voice`;
  if (!v || typeof v !== "object") throw new Error(`${w} must be an object`);
  if (v.enabled !== undefined && typeof v.enabled !== "boolean") throw new Error(`${w}.enabled must be true or false`);
  const localOnly = !!p.providerPolicy?.localOnly;
  const t = v.transcription;
  if (t !== undefined) {
    const tw = `${w}.transcription`;
    if (!t || typeof t !== "object" || (t.kind !== "mock" && t.kind !== "whisper-http")) throw new Error(`${tw}.kind must be "mock" or "whisper-http"`);
    if (t.kind === "whisper-http") {
      if (typeof t.url !== "string" || !/^https?:\/\//.test(t.url)) throw new Error(`${tw}.url must be an http(s) URL (or "env:NAME")`);
      if (typeof t.model !== "string" || !t.model) throw new Error(`${tw}.model is required for whisper-http`);
      if (t.location !== "local" && t.location !== "remote") throw new Error(`${tw}.location must be "local" or "remote" (say where the audio goes)`);
      if (t.apiKey !== undefined && !(typeof t.apiKey === "string" && /^(env|file):./.test(t.apiKey))) throw new Error(`${tw}.apiKey must be "env:NAME" or "file:PATH"`);
    } else if (t.url || t.model || t.apiKey || t.location === "remote") {
      throw new Error(`${tw}: url, model, apiKey and a remote location are only for whisper-http`);
    }
    if (t.faults !== undefined && (typeof t.faults !== "boolean" || (t.faults && t.kind !== "mock"))) throw new Error(`${tw}.faults is only for the mock`);
    if (transcriptionLocation(t) === "remote") {
      if (localOnly) throw new Error(`${tw}: providerPolicy.localOnly is set, so audio cannot go to a remote transcription service`);
      if (t.allowRemote !== true) throw new Error(`${tw}: the service is remote; set allowRemote: true to permit sending recordings there`);
    }
    if (!int(t.maxSeconds, 1, 600)) throw new Error(`${tw}.maxSeconds must be an integer from 1 to 600`);
    if (!int(t.maxBytes, 1024, MAX_AUDIO_BYTES)) throw new Error(`${tw}.maxBytes must be an integer from 1024 to ${MAX_AUDIO_BYTES}`);
    if (!int(t.timeoutMs, 1000, 300_000)) throw new Error(`${tw}.timeoutMs must be an integer from 1000 to 300000`);
    if (!int(t.maxConcurrent, 1, 64)) throw new Error(`${tw}.maxConcurrent must be an integer from 1 to 64`);
    if (!int(t.perUserPerMinute, 1, 120)) throw new Error(`${tw}.perUserPerMinute must be an integer from 1 to 120`);
    if (!int(t.dailySecondsPerUser, 1, 86_400)) throw new Error(`${tw}.dailySecondsPerUser must be an integer from 1 to 86400`);
    if (!int(t.delayMs, 0, 10_000)) throw new Error(`${tw}.delayMs must be an integer from 0 to 10000`);
  }
  const s = v.speech;
  if (s !== undefined) {
    if (!s || typeof s !== "object") throw new Error(`${w}.speech must be an object`);
    if (s.mode !== undefined && s.mode !== "browser" && s.mode !== "off") throw new Error(`${w}.speech.mode must be "browser" or "off"`);
    if (s.localVoicesOnly !== undefined && typeof s.localVoicesOnly !== "boolean") throw new Error(`${w}.speech.localVoicesOnly must be true or false`);
    if (localOnly && s.mode === "browser" && s.localVoicesOnly === false) {
      throw new Error(`${w}.speech: providerPolicy.localOnly is set; browser speech needs localVoicesOnly (voices that may use a network service are refused)`);
    }
  }
}

/** What clients may know about voice (no URLs, keys or models). Undefined when voice is off. */
export function publicVoiceInfo(p: ProjectConfig): VoiceInfo | undefined {
  if (!voiceEnabled(p)) return undefined;
  const v = p.voice!;
  const localOnly = !!p.providerPolicy?.localOnly;
  const t = v.transcription;
  const mode = v.speech?.mode ?? (localOnly ? "off" : "browser");
  return {
    transcription: t
      ? {
          service: t.kind,
          location: transcriptionLocation(t),
          maxSeconds: t.maxSeconds ?? VOICE_DEFAULTS.maxSeconds,
          maxBytes: t.maxBytes ?? VOICE_DEFAULTS.maxBytes,
          formats: ["audio/webm (Opus)", "audio/ogg (Opus)", "audio/mp4 (AAC)", "audio/wav (PCM)"],
          ...(t.faults ? { simulatedFaults: true } : {}),
        }
      : undefined,
    speech: { mode, localVoicesOnly: mode === "browser" ? (v.speech?.localVoicesOnly ?? localOnly) : false },
  };
}
