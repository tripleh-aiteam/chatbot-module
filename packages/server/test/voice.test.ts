/**
 * Stage F (2.9): voice input on the server.
 *
 * What is real here and what is not:
 *  - the audio checks run on REAL recordings: fictional sentences spoken by the Windows SAPI voices (WAV) and the same
 *    WAV played through Chrome's simulated microphone into a real MediaRecorder (WebM/Opus); see
 *    apps/showcase/public/review-fixtures/voice-fixtures.json for how they were made;
 *  - the transcription service is the deterministic MOCK (it returns a fixed sentence, it does not listen) or a FAKE
 *    Whisper-compatible HTTP server in this file. No real speech recognition runs in these tests;
 *  - API scenarios run against the memory store and, when TEST_DATABASE_URL is set, PostgreSQL.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertAuthPolicy } from "../src/auth/index.js";
import { migrate } from "../src/db/migrator.js";
import { ProjectRegistry, type ProjectConfig } from "../src/projects.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import type { Storage } from "../src/storage/types.js";
import { AudioError, containerOfType, inspectAudio, sniffContainer } from "../src/voice/audio.js";
import { publicVoiceInfo, validateVoice, type TranscriptionConfig } from "../src/voice/config.js";
import { registerVoiceRoutes } from "../src/voice/routes.js";
import { MOCK_TRANSCRIPTS, WhisperHttpTranscriber } from "../src/voice/transcribers.js";
import { USERS, bearer, makeKey, secureProject, signToken } from "./auth-helpers.js";
import { ORIGIN, project, testApp } from "./helpers.js";

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../apps/showcase/public/review-fixtures");
const fixture = (name: string) => readFileSync(path.join(FIX, name));
const FIXTURES = JSON.parse(readFileSync(path.join(FIX, "voice-fixtures.json"), "utf8"));

/** A silent 16 kHz mono 16-bit WAV of the given length (for limit tests). */
function makeWav(ms: number): Buffer {
  const samples = Math.round((16_000 * ms) / 1000);
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24);
  b.writeUInt32LE(32_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples * 2, 40);
  return b;
}

// ------------------------------------------------------------------------------------------------ the audio itself
describe("audio checks on real recordings", () => {
  it("measures the real fixtures from their bytes", () => {
    const en = inspectAudio(fixture("voice-en.wav"));
    expect(en).toMatchObject({ container: "wav", codec: "pcm" });
    expect(Math.abs(en.durationMs! - 3380)).toBeLessThan(60);
    const ko = inspectAudio(fixture("voice-ko.wav"));
    expect(Math.abs(ko.durationMs! - 3615)).toBeLessThan(60);
    for (const name of ["voice-en.recorded.webm", "voice-ko.recorded.webm"]) {
      const r = inspectAudio(fixture(name));
      expect(r.container).toBe("webm");
      expect(r.codec).toBe("opus");
      expect(r.durationMs).toBeGreaterThan(3000);
      expect(r.durationMs).toBeLessThan(5000);
    }
    expect(FIXTURES.fixtures?.length ?? Object.keys(FIXTURES).length).toBeGreaterThan(0);
  });

  it("decides the container from the bytes, not the name or the declared type", () => {
    expect(sniffContainer(fixture("voice-en.wav"))).toBe("wav");
    expect(sniffContainer(fixture("voice-en.recorded.webm"))).toBe("webm");
    expect(sniffContainer(Buffer.from("not audio at all, just text"))).toBeNull();
    expect(containerOfType("audio/webm;codecs=opus")).toBe("webm");
    expect(containerOfType("audio/x-wav")).toBe("wav");
    expect(containerOfType("text/plain")).toBeNull();
  });

  it("refuses truncated, malformed and video data", () => {
    const wav = fixture("voice-en.wav");
    expect(() => inspectAudio(wav.subarray(0, 20))).toThrow(AudioError);
    expect(() => inspectAudio(Buffer.from("garbage bytes that are not any container"))).toThrow(AudioError);
    const webm = fixture("voice-en.recorded.webm");
    expect(() => inspectAudio(webm.subarray(0, 30))).toThrow(AudioError);
    // an AVI is RIFF but not WAVE
    const avi = Buffer.from(wav);
    avi.write("AVI ", 8);
    expect(() => inspectAudio(avi)).toThrow(AudioError);
  });
});

// ------------------------------------------------------------------------------------------------ configuration
describe("voice configuration", () => {
  const base = (t: Partial<TranscriptionConfig> | undefined, over: Partial<ProjectConfig> = {}): ProjectConfig => project({ id: "v", voice: { transcription: t as TranscriptionConfig }, ...over });

  it("refuses remote transcription for local-only projects, and remote without explicit permission", () => {
    const remote = { kind: "whisper-http", url: "https://stt.example.invalid/v1/audio/transcriptions", model: "whisper-1", location: "remote" } as const;
    expect(() => validateVoice(base(remote, { providerPolicy: { localOnly: true } } as Partial<ProjectConfig>), "p")).toThrow(/localOnly/);
    expect(() => validateVoice(base(remote), "p")).toThrow(/allowRemote/);
    expect(() => validateVoice(base({ ...remote, allowRemote: true }), "p")).not.toThrow();
    // a whisper-http service must say where the audio goes
    expect(() => validateVoice(base({ kind: "whisper-http", url: "http://127.0.0.1:9000/x", model: "m" }), "p")).toThrow(/location/);
    // keys only by reference
    expect(() => validateVoice(base({ ...remote, allowRemote: true, apiKey: "sk-live-123" }), "p")).toThrow(/apiKey/);
    // faults are for the mock only
    expect(() => validateVoice(base({ kind: "whisper-http", url: "http://127.0.0.1:9000/x", model: "m", location: "local", faults: true }), "p")).toThrow(/faults/);
  });

  it("keeps browser speech off under local-only unless local voices are required", () => {
    const lo = { providerPolicy: { localOnly: true } } as Partial<ProjectConfig>;
    expect(publicVoiceInfo(base({ kind: "mock" }, lo))!.speech).toEqual({ mode: "off", localVoicesOnly: false });
    expect(() => validateVoice(project({ ...lo, voice: { speech: { mode: "browser", localVoicesOnly: false } } }), "p")).toThrow(/localVoicesOnly/);
    expect(publicVoiceInfo(project({ ...lo, voice: { speech: { mode: "browser" } } }))!.speech).toEqual({ mode: "browser", localVoicesOnly: true });
    expect(publicVoiceInfo(project({ voice: { enabled: false, transcription: { kind: "mock" } } }))).toBeUndefined();
  });

  it("refuses simulated transcription faults outside development", () => {
    const reg = new ProjectRegistry([project({ id: "f", auth: { kind: "demo" }, voice: { transcription: { kind: "mock", faults: true } } })]);
    expect(() => assertAuthPolicy(reg, { environment: "production", allowDemoAuth: false })).toThrow(/voice.transcription.faults/);
  });

  it("tells clients no service address, model or key", async () => {
    process.env.TEST_STT_KEY = "secret-stt-key-value";
    const p = project({
      id: "pub",
      voice: { transcription: { kind: "whisper-http", url: "http://127.0.0.1:9/v1/audio/transcriptions", model: "secret-model-name", location: "local", apiKey: "env:TEST_STT_KEY" } },
    });
    const { app } = await testApp({ projects: [p] });
    const r = await app.inject({ url: "/v1/projects/pub", headers: { "x-chatbot-user": "alice" } });
    expect(r.statusCode).toBe(200);
    expect(r.json().features.voice.transcription).toMatchObject({ service: "whisper-http", location: "local", maxSeconds: 60 });
    expect(r.body).not.toMatch(/127\.0\.0\.1:9|secret-model-name|TEST_STT_KEY|secret-stt-key-value/);
    await app.close();
  });
});

// ------------------------------------------------------------------------------------------------ through the API
const URL_PG = process.env.TEST_DATABASE_URL;
const pools: { end(): Promise<void> }[] = [];
const STORES: [string, () => Storage][] = [["memory", () => createMemoryStorage()]];
if (URL_PG) {
  STORES.push([
    "postgres",
    () => {
      const { storage, pool } = createPostgresStorage(URL_PG);
      pools.push(pool);
      return storage;
    },
  ]);
}
beforeAll(async () => {
  if (URL_PG) await migrate(URL_PG, () => {});
}, 60_000);
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

const user = (name: string) => ({ "x-chatbot-user": name });

describe.each(STORES)("transcription through the API (%s store)", (_kind, makeStorage) => {
  async function setup(t: Partial<TranscriptionConfig> = {}, over: Partial<ProjectConfig> = {}) {
    const pid = `voice-${randomUUID().slice(0, 8)}`;
    const p = project({ id: pid, voice: { transcription: { kind: "mock", delayMs: 0, faults: true, ...t } as TranscriptionConfig }, ...over });
    const { app, storage } = await testApp({ projects: [p], storage: makeStorage() });
    const post = (audio: Buffer, type: string, who = "alice", query = "") =>
      app.inject({ method: "POST", url: `/v1/projects/${pid}/transcriptions${query}`, payload: audio, headers: { "content-type": type, ...user(who) } });
    return { app, pid, post, storage };
  }

  it("turns a real English WAV and a real Korean browser recording into text for review", async () => {
    const { app, post } = await setup();
    const en = await post(fixture("voice-en.wav"), "audio/wav", "alice", "?language=en");
    expect(en.statusCode, en.body).toBe(200);
    expect(en.json()).toMatchObject({ text: MOCK_TRANSCRIPTS.en, language: "en", container: "wav", codec: "pcm", durationVerified: true, service: { kind: "mock", location: "local" } });
    const ko = await post(fixture("voice-ko.recorded.webm"), "audio/webm;codecs=opus", "alice", "?language=ko");
    expect(ko.statusCode, ko.body).toBe(200);
    expect(ko.json()).toMatchObject({ text: MOCK_TRANSCRIPTS.ko, container: "webm", codec: "opus" });
    await app.close();
  });

  it("does not create a conversation or a message: the transcript is only returned", async () => {
    const { app, post, pid } = await setup();
    expect((await post(fixture("voice-en.wav"), "audio/wav")).statusCode).toBe(200);
    const list = await app.inject({ url: `/v1/projects/${pid}/conversations`, headers: user("alice") });
    expect(list.statusCode).toBe(200);
    expect(list.json().conversations).toEqual([]);
    await app.close();
  });

  it("counts audio seconds in usage, not chat requests, and enforces a daily audio budget", async () => {
    const { app, post, pid } = await setup({ dailySecondsPerUser: 3 });
    expect((await post(fixture("voice-en.wav"), "audio/wav")).statusCode).toBe(200);
    const usage = (await app.inject({ url: `/v1/projects/${pid}/me/usage`, headers: user("alice") })).json();
    expect(usage.user.audioSeconds).toBe(3);
    expect(usage.user.requests).toBe(0);
    const over = await post(fixture("voice-en.wav"), "audio/wav");
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("budget_exceeded");
    // another user has their own budget
    expect((await post(fixture("voice-en.wav"), "audio/wav", "bob")).statusCode).toBe(200);
    await app.close();
  });

  it("refuses wrong, mismatched, malformed, oversized, too long and too short audio", async () => {
    const { app, post } = await setup({ maxBytes: 200_000, maxSeconds: 3, perUserPerMinute: 20 });
    const code = async (r: Promise<{ statusCode: number; json(): any }>) => {
      const x = await r;
      return `${x.statusCode} ${x.json().error?.code}`;
    };
    expect(await code(post(fixture("voice-en.wav"), "text/plain"))).toBe("415 unsupported_audio");
    expect(await code(post(fixture("voice-en.wav"), "audio/webm"))).toBe("415 unsupported_audio"); // bytes are WAV
    expect(await code(post(fixture("voice-en.recorded.webm"), "audio/wav"))).toBe("415 unsupported_audio");
    expect(await code(post(Buffer.from("RIFF\0\0\0\0WAVEjunkjunkjunkjunk"), "audio/wav"))).toBe("400 malformed_audio");
    expect(await code(post(Buffer.from("plain text pretending to be audio"), "audio/ogg"))).toMatch(/^(400 malformed_audio|415 unsupported_audio)$/);
    expect(await code(post(Buffer.alloc(0), "audio/wav"))).toBe("400 malformed_audio");
    expect(await code(post(makeWav(10_000), "audio/wav"))).toBe("413 audio_too_large"); // 320 KB
    // the limit allows 500 ms of recorder overshoot: 3.38 s passes a 3 s limit, 3.6 s does not
    expect(await code(post(fixture("voice-en.wav"), "audio/wav"))).toBe("200 undefined");
    expect(await code(post(makeWav(3600), "audio/wav"))).toBe("422 audio_too_long");
    expect(await code(post(makeWav(100), "audio/wav"))).toBe("422 audio_too_short");
    expect(await code(post(makeWav(2000), "audio/wav"))).toBe("200 undefined");
    await app.close();
  });

  it("is not offered when the project has no voice (or switched it off)", async () => {
    for (const voice of [undefined, { enabled: false, transcription: { kind: "mock" as const } }]) {
      const pid = `nov-${randomUUID().slice(0, 6)}`;
      const { app } = await testApp({ projects: [project({ id: pid, voice })], storage: makeStorage() });
      const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/transcriptions`, payload: fixture("voice-en.wav"), headers: { "content-type": "audio/wav", ...user("alice") } });
      expect(r.statusCode).toBe(404);
      expect(r.json().error.code).toBe("voice_not_enabled");
      const info = (await app.inject({ url: `/v1/projects/${pid}`, headers: user("alice") })).json();
      expect(info.features.voice).toBeUndefined();
      await app.close();
    }
  });

  it("reports failures and empty results honestly", async () => {
    const { app, post } = await setup();
    const fail = await post(fixture("voice-en.wav"), "audio/wav", "alice", "?fault=fail");
    expect(fail.statusCode).toBe(502);
    expect(fail.json().error.code).toBe("transcription_failed");
    const empty = await post(fixture("voice-en.wav"), "audio/wav", "alice", "?fault=empty");
    expect(empty.statusCode).toBe(200);
    expect(empty.json().text).toBe("");
    await app.close();
  });

  it("ignores ?fault= when the project does not allow simulated faults", async () => {
    const { app, post } = await setup({ faults: false });
    const r = await post(fixture("voice-en.wav"), "audio/wav", "alice", "?fault=fail");
    expect(r.statusCode).toBe(200);
    expect(r.json().text).toBe(MOCK_TRANSCRIPTS.en);
    await app.close();
  });

  it("stops at the deadline with 504 and holds nothing afterwards", async () => {
    const { app, post, pid } = await setup({ timeoutMs: 1000 });
    const started = Date.now();
    const r = await post(fixture("voice-en.wav"), "audio/wav", "alice", "?fault=hang");
    expect(r.statusCode).toBe(504);
    expect(r.json().error.code).toBe("transcription_timeout");
    expect(Date.now() - started).toBeLessThan(5000);
    expect((await app.inject({ url: `/v1/projects/${pid}/transcriptions/state`, headers: user("alice") })).json()).toEqual({ inFlight: 0, heldBytes: 0 });
    await app.close();
  });

  it("allows one transcription per user at a time, a per-minute rate and a project ceiling", async () => {
    const { app, post } = await setup({ delayMs: 300, perUserPerMinute: 3, maxConcurrent: 2 });
    const [a, b] = await Promise.all([post(fixture("voice-en.wav"), "audio/wav", "alice"), post(fixture("voice-en.wav"), "audio/wav", "alice")]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 429]);
    expect([a, b].find((x) => x.statusCode === 429)!.json().error.code).toBe("transcription_busy");
    // project ceiling of 2: a third user at the same time is turned away
    const three = await Promise.all(["u1", "u2", "u3"].map((u) => post(fixture("voice-en.wav"), "audio/wav", u)));
    expect(three.map((x) => x.statusCode).sort()).toEqual([200, 200, 429]);
    // a busy refusal does not use up the allowance: alice has used 1 of 3, so two more are allowed, then the limit
    expect((await post(fixture("voice-en.wav"), "audio/wav", "alice")).statusCode).toBe(200);
    expect((await post(fixture("voice-en.wav"), "audio/wav", "alice")).statusCode).toBe(200);
    const limited = await post(fixture("voice-en.wav"), "audio/wav", "alice");
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("rate_limited");
    await app.close();
  });
});

describe("transcription cancellation over real HTTP", () => {
  it("abandons the service call when the client disconnects (Cancel) and releases the recording", async () => {
    const pid = `cancel-${randomUUID().slice(0, 6)}`;
    const { app } = await testApp({ projects: [project({ id: pid, voice: { transcription: { kind: "mock", faults: true, delayMs: 0 } } })] });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const ctl = new AbortController();
    const req = fetch(`${base}/v1/projects/${pid}/transcriptions?fault=hang`, { method: "POST", body: fixture("voice-en.wav"), headers: { "content-type": "audio/wav", ...user("alice") }, signal: ctl.signal });
    const state = async () => (await fetch(`${base}/v1/projects/${pid}/transcriptions/state`, { headers: user("alice") })).json() as Promise<{ inFlight: number; heldBytes: number }>;
    for (let i = 0; i < 50 && (await state()).inFlight === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect((await state()).inFlight).toBe(1);
    expect((await state()).heldBytes).toBe(fixture("voice-en.wav").length);
    ctl.abort();
    await expect(req).rejects.toThrow();
    let s = await state();
    for (let i = 0; i < 100 && s.inFlight !== 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      s = await state();
    }
    expect(s).toEqual({ inFlight: 0, heldBytes: 0 });
    // the user can transcribe again straight away (no stuck "busy")
    const again = await fetch(`${base}/v1/projects/${pid}/transcriptions`, { method: "POST", body: fixture("voice-en.wav"), headers: { "content-type": "audio/wav", ...user("alice") } });
    expect(again.status).toBe(200);
    await app.close();
  });
});

describe("browsers", () => {
  it("allow the recording's length header in a cross-origin request (CORS preflight)", async () => {
    const { app } = await testApp({ projects: [project({ id: "cors", voice: { transcription: { kind: "mock", delayMs: 0 } } })] });
    const r = await app.inject({
      method: "OPTIONS",
      url: "/v1/projects/cors/transcriptions",
      headers: { origin: ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-audio-duration-ms,authorization" },
    });
    expect(r.statusCode).toBeLessThan(300);
    expect(String(r.headers["access-control-allow-headers"])).toMatch(/x-audio-duration-ms/);
    expect(r.headers["access-control-allow-origin"]).toBe(ORIGIN);
    await app.close();
  });
});

describe("verified identity", () => {
  it("refuses a request without a valid sign-in before reading the recording", async () => {
    const key = await makeKey("voice-1");
    process.env.TEST_VOICE_JWT_PUB = key.spki;
    const pid = `sec-${randomUUID().slice(0, 6)}`;
    const p = secureProject("TEST_VOICE_JWT_PUB", { id: pid, voice: { transcription: { kind: "mock", delayMs: 0 } } });
    const { app } = await testApp({ projects: [p] });
    const anon = await app.inject({ method: "POST", url: `/v1/projects/${pid}/transcriptions`, payload: fixture("voice-en.wav"), headers: { "content-type": "audio/wav" } });
    expect(anon.statusCode).toBe(401);
    const spoof = await app.inject({ method: "POST", url: `/v1/projects/${pid}/transcriptions`, payload: fixture("voice-en.wav"), headers: { "content-type": "audio/wav", "x-chatbot-user": "alice" } });
    expect(spoof.statusCode).toBe(401);
    const tok = await signToken({ key, ...USERS.alice, projects: [pid] });
    const ok = await app.inject({ method: "POST", url: `/v1/projects/${pid}/transcriptions`, payload: fixture("voice-en.wav"), headers: { "content-type": "audio/wav", ...bearer(tok) } });
    expect(ok.statusCode, ok.body).toBe(200);
    await app.close();
  });
});

// ------------------------------------------------------------------------------------------------ Whisper-compatible
describe("whisper-http adapter (against a FAKE local server, not real recognition)", () => {
  let srv: Server;
  let url = "";
  const seen: { auth?: string; contentType?: string; body: Buffer }[] = [];
  let reply: { status: number; body: string } = { status: 200, body: JSON.stringify({ text: "fake transcript" }) };
  beforeAll(async () => {
    srv = createServer((req: IncomingMessage, res) => {
      const parts: Buffer[] = [];
      req.on("data", (d) => parts.push(d));
      req.on("end", () => {
        seen.push({ auth: req.headers.authorization, contentType: req.headers["content-type"], body: Buffer.concat(parts) });
        res.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/audio/transcriptions`;
  });
  afterAll(async () => {
    await new Promise((r) => srv.close(r));
  });

  it("sends the documented multipart fields with the verified container and the key only server-side", async () => {
    process.env.TEST_WHISPER_KEY = "whisper-test-key";
    const t = new WhisperHttpTranscriber(url, "whisper-test-model", "local", "env:TEST_WHISPER_KEY");
    const audio = fixture("voice-en.recorded.webm");
    const out = await t.transcribe({ audio, container: "webm", contentType: "audio/webm", language: "en" }, new AbortController().signal);
    expect(out.text).toBe("fake transcript");
    const last = seen.at(-1)!;
    expect(last.auth).toBe("Bearer whisper-test-key");
    expect(last.contentType).toMatch(/^multipart\/form-data; boundary=/);
    const text = last.body.toString("latin1");
    expect(text).toMatch(/name="file"; filename="recording\.webm"\r\nContent-Type: audio\/webm/);
    expect(text).toMatch(/name="model"\r\n\r\nwhisper-test-model\r\n/);
    expect(text).toMatch(/name="language"\r\n\r\nen\r\n/);
    expect(text).toMatch(/name="response_format"\r\n\r\njson\r\n/);
    expect(last.body.includes(audio)).toBe(true);
  });

  it("maps service errors and unreachable services, once (no retry)", async () => {
    const t = new WhisperHttpTranscriber(url, "m", "local");
    const before = seen.length;
    reply = { status: 500, body: "{}" };
    await expect(t.transcribe({ audio: fixture("voice-en.wav"), container: "wav", contentType: "audio/wav" }, new AbortController().signal)).rejects.toMatchObject({ code: "transcription_unavailable" });
    reply = { status: 400, body: "{}" };
    await expect(t.transcribe({ audio: fixture("voice-en.wav"), container: "wav", contentType: "audio/wav" }, new AbortController().signal)).rejects.toMatchObject({ code: "transcription_failed" });
    reply = { status: 200, body: "not json" };
    await expect(t.transcribe({ audio: fixture("voice-en.wav"), container: "wav", contentType: "audio/wav" }, new AbortController().signal)).rejects.toMatchObject({ code: "transcription_failed" });
    expect(seen.length - before).toBe(3);
    reply = { status: 200, body: JSON.stringify({ text: "fake transcript" }) };
    const down = new WhisperHttpTranscriber("http://127.0.0.1:9/v1/audio/transcriptions", "m", "local");
    await expect(down.transcribe({ audio: fixture("voice-en.wav"), container: "wav", contentType: "audio/wav" }, new AbortController().signal)).rejects.toMatchObject({ code: "transcription_unavailable" });
  });

  it("works through the API with a whisper-http project", async () => {
    const pid = `wh-${randomUUID().slice(0, 6)}`;
    const { app } = await testApp({ projects: [project({ id: pid, voice: { transcription: { kind: "whisper-http", url, model: "m", location: "local" } } })] });
    const r = await app.inject({ method: "POST", url: `/v1/projects/${pid}/transcriptions?language=ko`, payload: fixture("voice-ko.wav"), headers: { "content-type": "audio/wav", ...user("alice") } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ text: "fake transcript", service: { kind: "whisper-http", location: "local" } });
    expect(seen.at(-1)!.body.toString("latin1")).toMatch(/name="file"; filename="recording\.wav"/);
    await app.close();
  });
});

describe("logs", () => {
  it("record the outcome and sizes, never the transcript or the audio", async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: false });
    const p = project({ id: "logs", voice: { transcription: { kind: "mock", delayMs: 0, faults: true } } });
    const usage = createMemoryStorage().usage;
    const log = { info: (o: object, m: string) => lines.push(JSON.stringify({ ...o, m })), warn: (o: object, m: string) => lines.push(JSON.stringify({ ...o, m })) };
    registerVoiceRoutes(
      app,
      async (req) => {
        (req as unknown as { project: ProjectConfig }).project = p;
        (req as unknown as { principal: object }).principal = { subject: "alice", tenantId: "t", projectId: "logs", roles: [], groups: [], method: "jwt", demo: false };
      },
      { usage, log },
    );
    const r = await app.inject({ method: "POST", url: "/v1/projects/logs/transcriptions?language=ko", payload: fixture("voice-ko.wav"), headers: { "content-type": "audio/wav" } });
    expect(r.statusCode, r.body).toBe(200);
    await app.inject({ method: "POST", url: "/v1/projects/logs/transcriptions?fault=fail", payload: fixture("voice-en.wav"), headers: { "content-type": "audio/wav" } });
    expect(lines.length).toBe(2);
    const all = lines.join("\n");
    expect(all).toMatch(/"outcome":"ok"/);
    expect(all).toMatch(/"chars":\d+/);
    expect(all).not.toContain(MOCK_TRANSCRIPTS.ko);
    expect(all).not.toContain(MOCK_TRANSCRIPTS.en);
    expect(all).not.toMatch(/RIFF|WAVE/);
    await app.close();
  });
});
