#!/usr/bin/env node
/**
 * Re-creates the browser-recorded voice fixtures (2.9) from the spoken WAV fixtures:
 *   apps/showcase/public/review-fixtures/voice-en.wav, voice-ko.wav  (made with the operating system's speech voices;
 *   known text in apps/showcase/public/review-fixtures/voice-fixtures.json)
 * Each WAV is played into Chrome's SIMULATED microphone (--use-file-for-fake-audio-capture) and recorded with the
 * browser's own MediaRecorder, so the outputs are real MediaRecorder files (WebM/Opus here). No real microphone is used.
 *
 *   node scripts/record-voice-fixtures.mjs        (needs Google Chrome, or E2E_BROWSER_CHANNEL="" for Playwright's Chromium)
 */
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "apps", "showcase", "public", "review-fixtures");
const page = `<!doctype html><meta charset="utf-8"><script>
window.record = async (ms) => {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const type = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
  const rec = new MediaRecorder(stream, { mimeType: type });
  const parts = [];
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  const done = new Promise((r) => (rec.onstop = r));
  rec.start(500);
  await new Promise((r) => setTimeout(r, ms));
  rec.stop();
  await done;
  stream.getTracks().forEach((t) => t.stop());
  const blob = new Blob(parts, { type: rec.mimeType });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return { type: rec.mimeType, base64: btoa(s) };
};
</script>`;

const server = createServer((_q, r) => r.writeHead(200, { "content-type": "text/html" }).end(page));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;
const channel = process.env.E2E_BROWSER_CHANNEL ?? "chrome";
for (const lang of ["en", "ko"]) {
  const wav = path.join(dir, `voice-${lang}.wav`);
  const browser = await chromium.launch({
    ...(channel ? { channel } : {}),
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`],
  });
  const p = await browser.newPage();
  await p.goto(url);
  const seconds = readFileSync(wav).length / 32_000; // 16 kHz, 16-bit mono
  const out = await p.evaluate((ms) => window.record(ms), Math.round(seconds * 1000) + 400);
  const ext = out.type.startsWith("audio/webm") ? "webm" : out.type.startsWith("audio/ogg") ? "ogg" : "m4a";
  writeFileSync(path.join(dir, `voice-${lang}.recorded.${ext}`), Buffer.from(out.base64, "base64"));
  console.log(`voice-${lang}.recorded.${ext}  ${out.type}  ${Buffer.from(out.base64, "base64").length} bytes`);
  await browser.close();
}
server.close();
