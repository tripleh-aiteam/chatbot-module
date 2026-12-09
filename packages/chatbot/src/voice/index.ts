/**
 * Voice (2.9): replaceable interfaces and browser implementations for recording and read-aloud. Transcription itself
 * runs on the server (ChatClient.transcribe); nothing here needs a server-only dependency.
 */
export { BrowserAudioCapture, CaptureError, PREFERRED_RECORDING_TYPES, captureSupport, type AudioCapture, type AudioClip, type CaptureErrorCode, type CaptureOptions } from "./capture.js";
export { BrowserSpeechPlayer, pickVoice, prepareSpeechText, speechChunks, type SpeakOptions, type SpeechLanguage, type SpeechPlayer } from "./speech.js";
