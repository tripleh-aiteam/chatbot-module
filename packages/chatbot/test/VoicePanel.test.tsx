/**
 * Voice in the React panel (2.9) against the REAL reference server in-process. The microphone is a SIMULATED device
 * (it hands over a real recorded WebM/Opus fixture); read-aloud uses a SIMULATED speech player. Transcription is the
 * server's deterministic MOCK service. No real microphone, voice or speech recognition is involved.
 */
import { Blob as NodeBlob } from "node:buffer";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ChatPanel } from "../src/react/index";
import { CaptureError, type AudioCapture, type CaptureOptions, type SpeakOptions, type SpeechPlayer } from "../src/voice/index";
import { project as projectConfig, testApp } from "../../server/test/helpers";
import type { ChatProvider } from "../../server/src/providers/index";
import { MOCK_TRANSCRIPTS } from "../../server/src/voice/transcribers";

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../apps/showcase/public/review-fixtures");
const WEBM = readFileSync(path.join(FIX, "voice-en.recorded.webm"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Answers wait until released, so "a transcript arrives while an answer is generated" can be tested. */
const calls: { query: string; release: () => void }[] = [];
const provider: ChatProvider = {
  kind: "gated",
  async *stream(input, signal) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    calls.push({ query: input.query, release });
    yield { type: "text", delta: `**Answer** to ${input.query}. See https://example.com/x [1].` };
    await Promise.race([gate, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
    if (!signal.aborted) yield { type: "text", delta: " Done." };
  },
};

let app: FastifyInstance;
let base: string;
beforeAll(async () => {
  const v = (id: string, delayMs: number, over = {}) => projectConfig({ id, rag: { kind: "none" }, rateLimitPerMinute: 10_000, voice: { transcription: { kind: "mock", delayMs } }, ...over });
  const t = await testApp({
    projects: [v("voice", 30), v("voice-slow", 1500), projectConfig({ id: "novoice", rag: { kind: "none" }, rateLimitPerMinute: 10_000 }), v("voice-nospeech", 30, { voice: { transcription: { kind: "mock", delayMs: 30 }, speech: { mode: "off" } } })],
    providerFor: () => provider,
    queue: { tickMs: 20 },
  });
  app = t.app;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterAll(async () => {
  app.server.closeAllConnections();
  await app.close();
});
afterEach(async () => {
  cleanup();
  localStorage.clear();
  for (const c of calls) c.release();
  await sleep(50);
  calls.length = 0;
});

let n = 0;
const fresh = () => `voice-user-${++n}`;

/** A SIMULATED microphone: start() succeeds (or fails like a browser), stop() returns the real WebM fixture. */
function simulatedMic(opts: { deny?: CaptureError["code"] } = {}) {
  const log = { starts: 0, stops: 0, cancels: 0, limits: null as null | ((r: "duration" | "bytes") => void) };
  const make = (): AudioCapture => {
    let rec = false;
    return {
      get recording() {
        return rec;
      },
      async start(o?: CaptureOptions) {
        log.starts++;
        if (opts.deny) throw new CaptureError(opts.deny);
        rec = true;
        log.limits = o?.onLimit ?? null;
        o?.onTick?.(1250);
      },
      async stop() {
        log.stops++;
        rec = false;
        return { blob: new NodeBlob([WEBM], { type: "audio/webm;codecs=opus" }) as unknown as Blob, mimeType: "audio/webm;codecs=opus", durationMs: 3700, bytes: WEBM.length };
      },
      cancel() {
        log.cancels++;
        rec = false;
      },
    };
  };
  return { make, log };
}

/** A SIMULATED speech player that records what it was asked to say. */
function simulatedSpeech(opts: { available?: boolean; fail?: boolean } = {}) {
  const said: string[] = [];
  let stops = 0;
  let current: SpeakOptions | null = null;
  const player: SpeechPlayer = {
    available: () => opts.available !== false,
    speak(text, o) {
      said.push(text);
      current = o;
      if (opts.fail) setTimeout(() => o.onError?.("failed"), 5);
    },
    stop() {
      stops++;
      current = null;
    },
    get speaking() {
      return current !== null;
    },
  };
  return { player, said, stops: () => stops, finish: () => current?.onEnd?.() };
}

/** Counts transcription requests and whether they were aborted. */
function countingFetch(over?: (u: string) => Response | null) {
  const log = { transcriptions: 0, aborted: 0 };
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (/\/transcriptions/.test(u)) {
      log.transcriptions++;
      init?.signal?.addEventListener("abort", () => log.aborted++, { once: true });
      const r = over?.(u);
      if (r) return r;
    }
    return fetch(url, init);
  }) as typeof fetch;
  return { f, log };
}

const input = () => screen.getByTestId("chatbot-input") as HTMLTextAreaElement;
const click = async (id: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(id));
  });
};
async function record() {
  await click("chatbot-mic");
  await screen.findByTestId("chatbot-recording");
}

describe("voice input in the panel (simulated microphone, mock transcription)", () => {
  it("is shown only when the host turns it on and the project offers it", async () => {
    const mic = simulatedMic();
    const v1 = render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} />);
    await waitFor(() => expect(screen.getByTestId("chatbot-send")).toBeTruthy());
    await sleep(100);
    expect(screen.queryByTestId("chatbot-mic")).toBeNull(); // the host did not ask for voice
    v1.unmount();
    const v2 = render(<ChatPanel baseUrl={base} projectId="novoice" userId={fresh()} voice={{ capture: mic.make }} />);
    await sleep(200);
    expect(screen.queryByTestId("chatbot-mic")).toBeNull(); // the project offers none
    v2.unmount();
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} voice={{ capture: mic.make }} />);
    expect(await screen.findByTestId("chatbot-mic")).toBeTruthy();
  });

  it("record -> stop -> transcript in the box for review; nothing is sent until the user edits and presses Send", async () => {
    const mic = simulatedMic();
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    await record();
    expect(screen.getByTestId("chatbot-recording-time").textContent).toMatch(/0:01 \/ 1:00/);
    expect(screen.getByTestId("chatbot-voice").getAttribute("data-phase")).toBe("recording");
    await click("chatbot-recording-stop");
    await waitFor(() => expect(input().value).toBe(MOCK_TRANSCRIPTS.en), { timeout: 5000 });
    expect(screen.getByTestId("chatbot-voice-note").textContent).toMatch(/press Send/);
    await sleep(200);
    expect(calls).toHaveLength(0); // never sent on its own
    expect(screen.queryAllByTestId("chatbot-turn-user")).toHaveLength(0);
    fireEvent.change(input(), { target: { value: "Please open the April sales report." } });
    await click("chatbot-send");
    await waitFor(() => expect(calls.map((c) => c.query)).toEqual(["Please open the April sales report."]));
  });

  it("Discard ends the recording without transcribing it", async () => {
    const mic = simulatedMic();
    const { f, log } = countingFetch();
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} fetch={f} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    await record();
    await click("chatbot-recording-discard");
    expect(mic.log.cancels).toBe(1);
    await sleep(200);
    expect(log.transcriptions).toBe(0);
    expect(input().value).toBe("");
    expect(screen.getByTestId("chatbot-voice-note").textContent).toMatch(/discarded/);
  });

  it("Cancel transcription abandons the request and a late result never reaches the box", async () => {
    const mic = simulatedMic();
    const { f, log } = countingFetch();
    render(<ChatPanel baseUrl={base} projectId="voice-slow" userId={fresh()} fetch={f} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    await record();
    await click("chatbot-recording-stop");
    await screen.findByTestId("chatbot-transcribing");
    await click("chatbot-transcription-cancel");
    expect(log.aborted).toBe(1);
    await sleep(1800);
    expect(input().value).toBe("");
    expect(screen.getByTestId("chatbot-voice-note").textContent).toMatch(/cancelled/);
  });

  it("explains a denied microphone permission and keeps the mic usable", async () => {
    const mic = simulatedMic({ deny: "permission_denied" });
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    await click("chatbot-mic");
    expect((await screen.findByTestId("chatbot-voice-note")).textContent).toMatch(/permission was denied/);
    expect(screen.getByTestId("chatbot-voice-note").getAttribute("data-kind")).toBe("error");
    expect(screen.getByTestId("chatbot-mic")).toBeTruthy();
  });

  it("a recording stopped by the time limit is transcribed for review, not sent", async () => {
    const mic = simulatedMic();
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} voice={{ capture: mic.make, maxSeconds: 5 }} />);
    await screen.findByTestId("chatbot-mic");
    await record();
    expect(screen.getByTestId("chatbot-recording-time").textContent).toMatch(/\/ 0:05/);
    await act(async () => mic.log.limits!("duration"));
    await waitFor(() => expect(input().value).toBe(MOCK_TRANSCRIPTS.en), { timeout: 5000 });
    expect(calls).toHaveLength(0);
  });

  it("a transcript finished while an answer is written stays editable; Send queues it; Stop recording does not stop the answer", async () => {
    const mic = simulatedMic();
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    fireEvent.change(input(), { target: { value: "first question" } });
    await click("chatbot-send");
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.getByTestId("chatbot-stop")).toBeTruthy(); // generating
    await record();
    await click("chatbot-recording-stop");
    await waitFor(() => expect(input().value).toBe(MOCK_TRANSCRIPTS.en), { timeout: 5000 });
    expect(screen.getByTestId("chatbot-stop")).toBeTruthy(); // the answer is still being written
    expect(screen.getByTestId("chatbot-turn-assistant").getAttribute("data-status")).toBe("streaming");
    fireEvent.change(input(), { target: { value: `${input().value} Thanks.` } });
    await click("chatbot-send");
    expect(await screen.findByTestId("chatbot-queued-item")).toBeTruthy();
    await act(async () => calls[0].release());
    await waitFor(() => expect(calls.map((c) => c.query)).toEqual(["first question", `${MOCK_TRANSCRIPTS.en} Thanks.`]), { timeout: 4000 });
  });

  it("a transcript arriving after the user or conversation changed is dropped", async () => {
    const mic = simulatedMic();
    const view = render(<ChatPanel baseUrl={base} projectId="voice-slow" userId={fresh()} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    await record();
    await click("chatbot-recording-stop");
    await screen.findByTestId("chatbot-transcribing");
    view.rerender(<ChatPanel baseUrl={base} projectId="voice-slow" userId={fresh()} voice={{ capture: mic.make }} />);
    await sleep(1800);
    expect(input().value).toBe("");
    expect(screen.queryByTestId("chatbot-transcribing")).toBeNull();
  });

  it("unmounting releases the microphone and abandons a transcription", async () => {
    const mic = simulatedMic();
    const a = render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    await record();
    a.unmount();
    expect(mic.log.cancels).toBe(1);

    const { f, log } = countingFetch();
    const b = render(<ChatPanel baseUrl={base} projectId="voice-slow" userId={fresh()} fetch={f} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    await record();
    await click("chatbot-recording-stop");
    await screen.findByTestId("chatbot-transcribing");
    b.unmount();
    expect(log.aborted).toBe(1);
  });

  it("an expired sign-in keeps the typed text, says so, and sends nothing", async () => {
    const mic = simulatedMic();
    const { f } = countingFetch(() => new Response(JSON.stringify({ error: { code: "token_expired", message: "expired" } }), { status: 401 }));
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} fetch={f} voice={{ capture: mic.make }} />);
    await screen.findByTestId("chatbot-mic");
    fireEvent.change(input(), { target: { value: "typed before" } });
    await record();
    await click("chatbot-recording-stop");
    expect((await screen.findByTestId("chatbot-voice-note")).textContent).toMatch(/sign-in expired/);
    expect(input().value).toBe("typed before");
    await sleep(200);
    expect(calls).toHaveLength(0);
  });

  it("Korean labels and a Korean transcript", async () => {
    const mic = simulatedMic();
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} language="ko" voice={{ capture: mic.make }} />);
    expect((await screen.findByTestId("chatbot-mic")).getAttribute("aria-label")).toBe("음성 메시지 녹음");
    await record();
    expect(screen.getByTestId("chatbot-recording-stop").textContent).toMatch(/녹음 중지/);
    await click("chatbot-recording-stop");
    await waitFor(() => expect(input().value).toBe(MOCK_TRANSCRIPTS.ko), { timeout: 5000 });
  });
});

describe("read aloud in the panel (simulated speech player)", () => {
  async function answered(sp: ReturnType<typeof simulatedSpeech>, extra: object = {}) {
    render(<ChatPanel baseUrl={base} projectId="voice" userId={fresh()} voice={{ capture: simulatedMic().make, speech: sp.player, ...extra }} />);
    await screen.findByTestId("chatbot-mic");
    fireEvent.change(input(), { target: { value: "report" } });
    await click("chatbot-send");
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => calls[0].release());
    await waitFor(() => expect(screen.getByTestId("chatbot-turn-assistant").getAttribute("data-status")).toBe("complete"));
  }

  it("reads an answer only on request, as clean text, and Stop speaking ends it", async () => {
    const sp = simulatedSpeech();
    await answered(sp);
    expect(sp.said).toEqual([]); // auto-read is off by default
    expect((screen.getByTestId("chatbot-autoread") as HTMLInputElement).checked).toBe(false);
    await click("chatbot-read-aloud");
    expect(sp.said).toHaveLength(1);
    expect(sp.said[0]).toContain("Answer to report");
    expect(sp.said[0]).not.toMatch(/\*\*|https?:|\[1\]/);
    expect(screen.getByTestId("chatbot-read-aloud").textContent).toMatch(/Stop speaking/);
    expect(screen.getByTestId("chatbot-speaking")).toBeTruthy();
    await click("chatbot-read-aloud");
    expect(sp.stops()).toBeGreaterThan(0);
    expect(screen.getByTestId("chatbot-read-aloud").textContent).toMatch(/Read aloud/);
  });

  it("auto-read, once switched on, reads the next finished answer", async () => {
    const sp = simulatedSpeech();
    await answered(sp);
    await act(async () => {
      fireEvent.click(screen.getByTestId("chatbot-autoread"));
    });
    fireEvent.change(input(), { target: { value: "again" } });
    await click("chatbot-send");
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => calls[1].release());
    await waitFor(() => expect(screen.getAllByTestId("chatbot-turn-assistant").map((e) => e.getAttribute("data-status"))).toEqual(["complete", "complete"]), { timeout: 4000 });
    await waitFor(() => expect(sp.said).toHaveLength(1));
    expect(sp.said[0]).toContain("Answer to again");
  });

  it("New chat stops speaking", async () => {
    const sp = simulatedSpeech();
    await answered(sp);
    await click("chatbot-read-aloud");
    const before = sp.stops();
    await act(async () => {
      fireEvent.click(screen.getByText("New chat"));
    });
    await waitFor(() => expect(sp.stops()).toBeGreaterThan(before));
  });

  it("explains unavailable speech and failures; hidden when the project turns speech off", async () => {
    const off = simulatedSpeech({ available: false });
    await answered(off);
    expect(screen.getByTestId("chatbot-read-aloud").getAttribute("aria-disabled")).toBe("true");
    await click("chatbot-read-aloud");
    expect(screen.getByTestId("chatbot-voice-note").textContent).toMatch(/not available/);
    cleanup();
    calls.length = 0;

    const bad = simulatedSpeech({ fail: true });
    await answered(bad);
    await click("chatbot-read-aloud");
    await waitFor(() => expect(screen.getByTestId("chatbot-voice-note").textContent).toMatch(/could not be read aloud/));
    cleanup();
    calls.length = 0;

    render(<ChatPanel baseUrl={base} projectId="voice-nospeech" userId={fresh()} voice={{ capture: simulatedMic().make, speech: simulatedSpeech().player }} />);
    await screen.findByTestId("chatbot-mic");
    expect(screen.queryByTestId("chatbot-autoread")).toBeNull();
  });
});
