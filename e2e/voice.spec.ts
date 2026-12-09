import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

/**
 * Voice (2.9) in real Chrome. The microphone is Chrome's SIMULATED capture device, fed with a fictional WAV spoken by
 * an operating-system voice: getUserMedia, MediaRecorder and the recording's real WebM/Opus bytes are the browser's own,
 * but no real microphone or person is involved. Transcription is the server's MOCK service (a fixed sentence per
 * language, no recognition). Read-aloud uses a STUB of speechSynthesis (headless Chrome has no voices to hear).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const WAV = path.resolve(here, "../apps/showcase/public/review-fixtures/voice-en.wav");
const MOCK_EN = "Please open the monthly sales report for March.";
const MOCK_KO = "삼월 월간 판매 보고서를 열어 주세요.";

test.use({
  launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${WAV}%noloop`] },
  permissions: ["microphone"],
});

/** STUB speechSynthesis: records what would be spoken; ends each utterance after 400 ms unless cancelled. */
async function stubSpeech(page: Page) {
  await page.addInitScript(() => {
    const said: string[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    (window as unknown as { __said: string[] }).__said = said;
    class U {
      lang = "";
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      constructor(readonly text: string) {}
    }
    const synth = {
      speaking: false,
      getVoices: () => [
        { name: "Stub English", lang: "en-US", localService: true, default: true },
        { name: "Stub Korean", lang: "ko-KR", localService: true, default: false },
      ],
      speak(u: U) {
        said.push(u.text);
        timer = setTimeout(() => u.onend?.(), 400);
      },
      cancel() {
        if (timer) clearTimeout(timer);
      },
      addEventListener() {},
    };
    Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
    Object.defineProperty(window, "SpeechSynthesisUtterance", { value: U, configurable: true });
  });
}

async function openVoice(page: Page) {
  await page.goto("/review.html#voice");
  const section = page.getByTestId("review-voice");
  await expect(section.getByTestId("voice-active-service")).toContainText("mock (local");
  const panel = section.getByTestId("chatbot-panel");
  await expect(panel.getByTestId("chatbot-mic")).toHaveAttribute("data-available", "true", { timeout: 15_000 });
  return { section, panel };
}

test("voice: Chrome records from its SIMULATED microphone, the transcript waits in the box, and only Send sends it", async ({ page }) => {
  test.setTimeout(60_000);
  const formats = await page.evaluate(() => ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm"].map((t) => `${t}=${MediaRecorder.isTypeSupported(t)}`));
  test.info().annotations.push({ type: "recording formats (this Chrome)", description: formats.join(", ") });
  expect(formats[0]).toBe("audio/webm;codecs=opus=true");

  const { panel } = await openVoice(page);
  const transcriptions: { type: string }[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/transcriptions") && r.method() === "POST") transcriptions.push({ type: r.headers()["content-type"] });
  });
  await panel.getByTestId("chatbot-mic").click();
  await expect(panel.getByTestId("chatbot-recording-time")).toContainText("0:02 / 0:30", { timeout: 10_000 });
  const transcribed = page.waitForResponse((r) => r.url().includes("/transcriptions") && r.request().method() === "POST");
  await panel.getByTestId("chatbot-recording-stop").click();
  const res = await transcribed;
  const body = await res.json();
  // the server measured a real browser recording
  expect(res.status()).toBe(200);
  expect(body).toMatchObject({ container: "webm", codec: "opus", durationVerified: true, text: MOCK_EN });
  expect(body.durationMs).toBeGreaterThan(1500);
  expect(transcriptions[0].type).toMatch(/^audio\/webm/);

  const input = panel.getByTestId("chatbot-input");
  await expect(input).toHaveValue(MOCK_EN);
  await expect(panel.getByTestId("chatbot-voice-note")).toContainText("press Send");
  await page.waitForTimeout(800);
  await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(0); // never sent on its own
  await input.fill("Please open the April sales report.");
  await panel.getByTestId("chatbot-send").click();
  await expect(panel.getByTestId("chatbot-turn-user").last()).toContainText("Please open the April sales report.");
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
});

test("voice: Discard and Cancel transcription leave the box empty", async ({ page }) => {
  test.setTimeout(60_000);
  const { panel } = await openVoice(page);
  await panel.getByTestId("chatbot-mic").click();
  await expect(panel.getByTestId("chatbot-recording-time")).toBeVisible();
  await panel.getByTestId("chatbot-recording-discard").click();
  await expect(panel.getByTestId("chatbot-voice-note")).toContainText("discarded");
  await expect(panel.getByTestId("chatbot-input")).toHaveValue("");

  await panel.getByTestId("chatbot-mic").click();
  await expect(panel.getByTestId("chatbot-recording-time")).toContainText("0:01");
  await panel.getByTestId("chatbot-recording-stop").click();
  await panel.getByTestId("chatbot-transcription-cancel").click(); // the review project takes 0.6 s to transcribe
  await expect(panel.getByTestId("chatbot-voice-note")).toContainText("cancelled");
  await page.waitForTimeout(1200);
  await expect(panel.getByTestId("chatbot-input")).toHaveValue("");
});

test("voice: a transcript finished while another answer is written stays editable, and Send queues it", async ({ page }) => {
  test.setTimeout(90_000);
  const { panel } = await openVoice(page);
  const input = panel.getByTestId("chatbot-input");
  await input.fill("[slow] write a long answer about the quarterly plan");
  await input.press("Enter");
  await expect(panel.getByTestId("chatbot-stop")).toBeVisible({ timeout: 10_000 });
  await panel.getByTestId("chatbot-mic").click();
  await expect(panel.getByTestId("chatbot-recording-time")).toContainText("0:01");
  await panel.getByTestId("chatbot-recording-stop").click();
  await expect(input).toHaveValue(MOCK_EN, { timeout: 10_000 });
  await expect(panel.getByTestId("chatbot-stop")).toBeVisible(); // Stop recording did not stop the answer
  await input.fill(`${MOCK_EN} Only the totals, please.`);
  await input.press("Enter");
  await expect(panel.getByTestId("chatbot-queued-item")).toHaveCount(1);
  await expect(panel.getByTestId("chatbot-turn-user")).toHaveCount(2, { timeout: 60_000 });
  await expect(panel.getByTestId("chatbot-turn-assistant").last()).toHaveAttribute("data-status", "complete", { timeout: 60_000 });
});

test("voice: Read aloud and Stop speaking (STUB speech), Korean labels and transcript", async ({ page }) => {
  test.setTimeout(60_000);
  await stubSpeech(page);
  const { section, panel } = await openVoice(page);
  const input = panel.getByTestId("chatbot-input");
  await input.fill("Summarise the **report** and link https://example.com");
  await input.press("Enter");
  const answer = panel.getByTestId("chatbot-turn-assistant").last();
  await expect(answer).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(panel.getByTestId("chatbot-autoread")).not.toBeChecked();
  expect(await page.evaluate(() => (window as unknown as { __said: string[] }).__said.length)).toBe(0); // nothing read on its own
  await answer.getByTestId("chatbot-read-aloud").click();
  await expect(answer.getByTestId("chatbot-read-aloud")).toContainText("Stop speaking");
  await expect(panel.getByTestId("chatbot-speaking")).toBeVisible();
  await answer.getByTestId("chatbot-read-aloud").click();
  await expect(answer.getByTestId("chatbot-read-aloud")).toContainText("Read aloud");
  const said = await page.evaluate(() => (window as unknown as { __said: string[] }).__said);
  expect(said.length).toBeGreaterThan(0);
  expect(said.join(" ")).not.toMatch(/https?:|\*\*/);

  await section.getByTestId("voice-language").selectOption("ko");
  const ko = section.getByTestId("chatbot-panel");
  await expect(ko.getByTestId("chatbot-mic")).toHaveAttribute("aria-label", "음성 메시지 녹음", { timeout: 15_000 });
  await ko.getByTestId("chatbot-mic").click();
  await expect(ko.getByTestId("chatbot-recording-stop")).toContainText("녹음 중지");
  await page.waitForTimeout(1200);
  await ko.getByTestId("chatbot-recording-stop").click();
  await expect(ko.getByTestId("chatbot-input")).toHaveValue(MOCK_KO, { timeout: 10_000 });
});

test("voice: a refused microphone permission (SIMULATED refusal) is explained", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
  });
  const { panel } = await openVoice(page);
  await panel.getByTestId("chatbot-mic").click();
  await expect(panel.getByTestId("chatbot-voice-note")).toContainText("permission was denied");
  await expect(panel.getByTestId("chatbot-voice-note")).toHaveAttribute("data-kind", "error");
});
