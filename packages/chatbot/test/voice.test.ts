/**
 * Voice building blocks (2.9), without a browser:
 *  - recording runs against a SIMULATED microphone and MediaRecorder defined in this file (no real device);
 *  - read-aloud runs against a SIMULATED speechSynthesis (no real voice is heard);
 *  - the headless client sends REAL recorded audio (the review fixtures) to the REAL reference server in-process,
 *    whose transcription service is the deterministic MOCK (no speech recognition).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatClient, ChatbotError } from "../src/client/index";
import { BrowserAudioCapture, BrowserSpeechPlayer, CaptureError, captureSupport, pickVoice, prepareSpeechText, speechChunks } from "@triple-h/chatbot/voice";
import { _resetCaptureForTests } from "../src/voice/capture";
import { project as projectConfig, testApp } from "../../server/test/helpers";
import { MOCK_TRANSCRIPTS } from "../../server/src/voice/transcribers";

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../apps/showcase/public/review-fixtures");
const fixture = (name: string) => readFileSync(path.join(FIX, name));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------------------------------ simulated device
interface FakeTrack {
  stopped: boolean;
  stop(): void;
}
const recorders: FakeRecorder[] = [];
let supportedTypes = ["audio/webm;codecs=opus", "audio/webm"];
class FakeRecorder {
  static isTypeSupported = (t: string) => supportedTypes.includes(t);
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly mimeType: string;
  constructor(
    readonly stream: { getTracks(): FakeTrack[] },
    opts: { mimeType: string },
  ) {
    this.mimeType = opts.mimeType;
    recorders.push(this);
  }
  start() {
    this.state = "recording";
  }
  emit(bytes: number) {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) });
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    setTimeout(() => {
      this.emit(100);
      this.onstop?.();
    }, 0);
  }
}
let tracks: FakeTrack[] = [];
let gum: () => Promise<{ getTracks(): FakeTrack[] }>;
const stream = () => {
  const t: FakeTrack = { stopped: false, stop: () => (t.stopped = true) };
  tracks.push(t);
  return { getTracks: () => [t] };
};
const listeners = new Map<string, () => void>();

function installDevice(over: { secure?: boolean; noRecorder?: boolean } = {}) {
  vi.stubGlobal("isSecureContext", over.secure ?? true);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => gum() } });
  vi.stubGlobal("MediaRecorder", over.noRecorder ? undefined : FakeRecorder);
  vi.stubGlobal("addEventListener", (t: string, f: () => void) => listeners.set(t, f));
  vi.stubGlobal("removeEventListener", (t: string) => listeners.delete(t));
}

describe("recording with a SIMULATED microphone", () => {
  beforeEach(() => {
    recorders.length = 0;
    tracks = [];
    listeners.clear();
    supportedTypes = ["audio/webm;codecs=opus", "audio/webm"];
    gum = async () => stream();
    _resetCaptureForTests();
    installDevice();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reports what the browser can record, without asking for the microphone", () => {
    expect(captureSupport()).toEqual({ supported: true, types: ["audio/webm;codecs=opus", "audio/webm"] });
    supportedTypes = ["audio/mp4"];
    expect(captureSupport().types).toEqual(["audio/mp4"]); // negotiated, not assumed
    supportedTypes = [];
    expect(captureSupport()).toMatchObject({ supported: false, reason: "no_supported_format" });
    expect(captureSupport({ isSecureContext: false })).toMatchObject({ supported: false, reason: "insecure_context" });
    expect(captureSupport({ isSecureContext: true, navigator: {} })).toMatchObject({ supported: false, reason: "unsupported" });
  });

  it("records in the negotiated type, returns the clip and releases the microphone", async () => {
    supportedTypes = ["audio/mp4"];
    const cap = new BrowserAudioCapture();
    const ticks: number[] = [];
    await cap.start({ onTick: (ms) => ticks.push(ms) });
    expect(cap.recording).toBe(true);
    expect(recorders[0].mimeType).toBe("audio/mp4");
    expect(listeners.has("pagehide")).toBe(true);
    recorders[0].emit(500);
    await sleep(300);
    const clip = await cap.stop();
    expect(clip).toMatchObject({ mimeType: "audio/mp4", bytes: 600 });
    expect(clip!.durationMs).toBeGreaterThanOrEqual(250);
    expect(ticks.length).toBeGreaterThan(0);
    expect(tracks.every((t) => t.stopped)).toBe(true);
    expect(listeners.has("pagehide")).toBe(false);
  });

  it("explains a denied permission, a missing or busy microphone, and an unsupported browser", async () => {
    const fail = async (name: string) => {
      gum = async () => Promise.reject(Object.assign(new Error(name), { name }));
      return new BrowserAudioCapture().start().catch((e: CaptureError) => e.code);
    };
    expect(await fail("NotAllowedError")).toBe("permission_denied");
    expect(await fail("NotFoundError")).toBe("no_microphone");
    expect(await fail("NotReadableError")).toBe("microphone_busy");
    // a refusal does not leave the page "busy"
    gum = async () => stream();
    await new BrowserAudioCapture().start();
    _resetCaptureForTests();
    installDevice({ noRecorder: true });
    expect(await new BrowserAudioCapture().start().catch((e: CaptureError) => e.code)).toBe("unsupported");
    installDevice({ secure: false });
    expect(await new BrowserAudioCapture().start().catch((e: CaptureError) => e.code)).toBe("insecure_context");
  });

  it("allows one recording at a time in the page", async () => {
    const a = new BrowserAudioCapture();
    await a.start();
    await expect(new BrowserAudioCapture().start()).rejects.toMatchObject({ code: "busy" });
    a.cancel();
    const b = new BrowserAudioCapture();
    await b.start();
    expect(b.recording).toBe(true);
    b.cancel();
  });

  it("stops on its own at the time limit and at the size limit", async () => {
    const limits: string[] = [];
    const a = new BrowserAudioCapture();
    await a.start({ maxMs: 60, onLimit: (r) => limits.push(r) });
    await sleep(120);
    expect(limits).toEqual(["duration"]);
    expect(tracks[0].stopped).toBe(true);
    expect(await a.stop()).toMatchObject({ bytes: 100 });

    const b = new BrowserAudioCapture();
    await b.start({ maxBytes: 1000, onLimit: (r) => limits.push(r) });
    recorders[1].emit(1200);
    expect(limits).toEqual(["duration", "bytes"]);
    expect(tracks[1].stopped).toBe(true);
    expect((await b.stop())!.bytes).toBeGreaterThanOrEqual(1200);
  });

  it("cancel throws the recording away; leaving the page cancels too", async () => {
    const a = new BrowserAudioCapture();
    await a.start();
    recorders[0].emit(500);
    a.cancel();
    expect(tracks[0].stopped).toBe(true);
    expect(await a.stop()).toBeNull();

    const b = new BrowserAudioCapture();
    await b.start();
    listeners.get("pagehide")!();
    expect(tracks[1].stopped).toBe(true);
    expect(b.recording).toBe(false);
  });

  it("a recording cancelled while the permission prompt is open releases the late microphone", async () => {
    let grant!: () => void;
    gum = () => new Promise((r) => (grant = () => r(stream())));
    const a = new BrowserAudioCapture();
    const started = a.start();
    await sleep(0);
    a.dispose();
    grant();
    await expect(started).rejects.toBeInstanceOf(CaptureError);
    expect(tracks[0].stopped).toBe(true);
    expect(recorders).toHaveLength(0);
  });
});

// ------------------------------------------------------------------------------------------------ read aloud
describe("read-aloud text", () => {
  it("removes formatting, code, raw URLs and citation markers but keeps words and numbers", () => {
    const md = [
      "## Monthly report",
      "",
      "Sales rose **3.5%** to 1,204 units [1]. See [the dashboard](https://intranet.example/reports?id=7) or https://example.com/x.",
      "",
      "- First item",
      "- Second _item_",
      "",
      "```js",
      "const secret = fetch('https://api.example.com');",
      "```",
      "",
      "| Month | Units |",
      "|---|--:|",
      "| March | 1,204 |",
    ].join("\n");
    const s = prepareSpeechText(md, "en");
    expect(s).toContain("Monthly report.");
    expect(s).toContain("Sales rose 3.5% to 1,204 units");
    expect(s).toContain("the dashboard");
    expect(s).toContain("link");
    expect(s).toContain("Code omitted.");
    expect(s).toContain("A table follows.");
    expect(s).toContain("March, 1,204.");
    expect(s).not.toMatch(/https?:|\*\*|##|\||```|\[1\]|const secret|_item_/);
    const ko = prepareSpeechText("**삼월** 판매는 1,204개입니다 [2].\n\n```\ncode\n```\n자세한 내용: https://example.com", "ko");
    expect(ko).toContain("삼월 판매는 1,204개입니다");
    expect(ko).toContain("코드는 생략합니다.");
    expect(ko).toContain("링크");
    expect(ko).not.toMatch(/https?:|\*\*|\[2\]/);
  });

  it("splits long text at sentences without breaking decimals", () => {
    expect(speechChunks("Version 2.9 is out. It costs 3.50 dollars! Next")).toEqual(["Version 2.9 is out.", "It costs 3.50 dollars!", "Next"]);
    expect(speechChunks("word ".repeat(100), 50).every((c) => c.length <= 50)).toBe(true);
  });

  it("chooses a voice for the language, regional and local voices first, with a fallback", () => {
    const voices = [
      { name: "Online English", lang: "en-GB", localService: false, default: true },
      { name: "Zira", lang: "en-US", localService: true, default: false },
      { name: "Heami", lang: "ko-KR", localService: true, default: false },
      { name: "Online Korean", lang: "ko_KR", localService: false, default: false },
    ];
    expect(pickVoice(voices, "en", false)!.name).toBe("Zira");
    expect(pickVoice(voices, "ko", false)!.name).toBe("Heami");
    expect(pickVoice(voices.filter((v) => v.name !== "Zira"), "en", false)!.name).toBe("Online English");
    expect(pickVoice(voices.filter((v) => v.name !== "Zira"), "en", true)).toBeNull();
  });
});

describe("speech with a SIMULATED speechSynthesis", () => {
  class FakeUtterance {
    lang = "";
    voice: unknown = null;
    onend: (() => void) | null = null;
    onerror: ((e: { error?: string }) => void) | null = null;
    constructor(readonly text: string) {}
  }
  function synth(voices = [{ name: "Heami", lang: "ko-KR", localService: true, default: false }], fail?: string) {
    const spoken: FakeUtterance[] = [];
    let cancels = 0;
    const s = {
      speak(u: unknown) {
        const x = u as FakeUtterance;
        spoken.push(x);
        setTimeout(() => (fail ? x.onerror?.({ error: fail }) : x.onend?.()), 5);
      },
      cancel: () => cancels++,
      getVoices: () => voices,
    };
    return { s, spoken, cancels: () => cancels };
  }

  it("reads chunk by chunk in the language's voice and reports the end", async () => {
    const f = synth();
    const p = new BrowserSpeechPlayer({}, f.s, FakeUtterance);
    const ended = vi.fn();
    p.speak("첫 문장입니다. 두 번째 문장입니다.", { language: "ko", onEnd: ended });
    expect(p.speaking).toBe(true);
    await sleep(50);
    expect(f.spoken.map((u) => u.text)).toEqual(["첫 문장입니다.", "두 번째 문장입니다."]);
    expect(f.spoken[0]).toMatchObject({ lang: "ko-KR", voice: { name: "Heami" } });
    expect(ended).toHaveBeenCalledTimes(1);
    expect(p.speaking).toBe(false);
  });

  it("Stop ends it at once and no later chunk or end callback follows", async () => {
    const f = synth();
    const p = new BrowserSpeechPlayer({}, f.s, FakeUtterance);
    const ended = vi.fn();
    p.speak("One. Two. Three.", { language: "en", onEnd: ended });
    p.stop();
    await sleep(50);
    expect(f.spoken).toHaveLength(1);
    expect(f.cancels()).toBeGreaterThanOrEqual(1);
    expect(ended).not.toHaveBeenCalled();
    expect(p.speaking).toBe(false);
  });

  it("reports unavailable speech, a missing local voice and failures", async () => {
    const errs: string[] = [];
    new BrowserSpeechPlayer({}, undefined, undefined).speak("Hi.", { language: "en", onError: (c) => errs.push(c) });
    new BrowserSpeechPlayer({ localVoicesOnly: true }, synth([]).s, FakeUtterance).speak("Hi.", { language: "en", onError: (c) => errs.push(c) });
    new BrowserSpeechPlayer({}, synth(undefined, "synthesis-failed").s, FakeUtterance).speak("Hi.", { language: "ko", onError: (c) => errs.push(c) });
    new BrowserSpeechPlayer({}, synth(undefined, "not-allowed").s, FakeUtterance).speak("Hi.", { language: "ko", onError: (c) => errs.push(c) });
    await sleep(30);
    expect(errs).toEqual(["unavailable", "no_voice", "failed", "unavailable"]);
  });
});

// ------------------------------------------------------------------------------------------------ headless client
describe("headless client transcription (real fixtures, MOCK service, no browser APIs)", () => {
  let base = "";
  let close: () => Promise<void>;
  beforeAll(async () => {
    const { app } = await testApp({
      projects: [projectConfig({ id: "hv", voice: { transcription: { kind: "mock", delayMs: 0, faults: true } } }), projectConfig({ id: "hv-slow", voice: { transcription: { kind: "mock", delayMs: 2000 } } })],
    });
    base = await app.listen({ port: 0, host: "127.0.0.1" });
    close = () => app.close();
  });
  afterAll(async () => close());

  it("sends bytes (Buffer / ArrayBuffer) and gets text back for review; nothing is sent as a message", async () => {
    const client = new ChatClient({ baseUrl: base, projectId: "hv", userId: "headless" });
    const ko = await client.transcribe(fixture("voice-ko.recorded.webm"), { contentType: "audio/webm;codecs=opus", language: "ko" });
    expect(ko).toMatchObject({ text: MOCK_TRANSCRIPTS.ko, container: "webm", codec: "opus", durationVerified: true });
    const wav = fixture("voice-en.wav");
    const en = await client.transcribe(wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength), { contentType: "audio/wav", language: "en" });
    expect(en.text).toBe(MOCK_TRANSCRIPTS.en);
    expect(await client.listConversations()).toEqual([]);
  });

  it("surfaces server refusals as typed errors and does not retry", async () => {
    let posts = 0;
    const counting = (async (u: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") posts++;
      return fetch(u, init);
    }) as typeof fetch;
    const client = new ChatClient({ baseUrl: base, projectId: "hv", userId: "headless2", fetch: counting });
    const err = await client.transcribe(fixture("voice-en.wav"), { contentType: "audio/webm" }).catch((e) => e);
    expect(err).toBeInstanceOf(ChatbotError);
    expect(err).toMatchObject({ code: "unsupported_audio", status: 415 });
    expect(posts).toBe(1);
  });

  it("can be cancelled with an AbortSignal", async () => {
    const client = new ChatClient({ baseUrl: base, projectId: "hv-slow", userId: "headless3" });
    const ctl = new AbortController();
    const p = client.transcribe(fixture("voice-en.wav"), { contentType: "audio/wav", signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});
