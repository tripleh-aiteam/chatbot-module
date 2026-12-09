/**
 * Voice in the chat panel (2.9): Record -> Transcribe -> review/edit in the message box -> the user presses Send.
 * A transcript is NEVER sent on its own. Read aloud is per answer and only on request (auto-read is off by default).
 *
 * Four different stops, never mixed up:
 *  - Stop recording: ends the recording and transcribes it;
 *  - Discard / Cancel transcription: throws the recording or its result away;
 *  - Stop speaking: ends read-aloud;
 *  - Stop (generation): the panel's existing button for the answer being written.
 *
 * Late results are dropped: a transcript that arrives after the project, user or conversation changed (or after
 * Cancel, or after the panel unmounted) never reaches a message box.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatbotError, type ChatClient } from "../client/index.js";
import type { VoiceInfo } from "../protocol/index.js";
import { BrowserAudioCapture, CaptureError, captureSupport, type AudioCapture, type AudioClip } from "../voice/capture.js";
import { BrowserSpeechPlayer, prepareSpeechText, type SpeechPlayer } from "../voice/speech.js";
import type { ChatText } from "./strings.js";
import type { ChatTurn } from "./useChat.js";

/** The panel's `voice` prop. `true` uses the browser's microphone and speech voices. */
export interface VoiceOptions {
  /** Initial state of the "Read new answers aloud" switch. Default false. */
  autoRead?: boolean;
  /** Show Read aloud on answers (when the project allows it). Default true. */
  readAloud?: boolean;
  /** A shorter recording limit than the project's (seconds). */
  maxSeconds?: number;
  /** Replace the recorder (tests, native shells). Called for every recording. */
  capture?: () => AudioCapture;
  /** Replace the speech player (tests, a self-hosted voice). */
  speech?: SpeechPlayer;
}

export type VoicePhase = { kind: "idle" } | { kind: "starting" } | { kind: "recording"; elapsedMs: number; maxMs: number } | { kind: "transcribing" };
type Note = { kind: "info" | "error"; text: string } | null;

interface Args {
  client: ChatClient;
  info: VoiceInfo | undefined;
  option: boolean | VoiceOptions | undefined;
  language: "en" | "ko";
  /** "project|user|conversation": a change drops anything in flight. */
  sessionKey: string;
  /** Sign-in expired: no new recording until the host reconnects. */
  authRequired: boolean;
  turns: ChatTurn[];
  /** An answer is being generated (the panel's Stop is shown). */
  generating: boolean;
  t: ChatText;
  /** Put the transcript in the message box (never send it). */
  onTranscript: (text: string) => void;
}

export interface Voice {
  /** The panel shows voice controls at all (the host enabled it and the project offers it). */
  enabled: boolean;
  mic: { show: boolean; available: boolean; reason?: string };
  phase: VoicePhase;
  note: Note;
  clearNote: () => void;
  start: () => void;
  stopRecording: () => void;
  discard: () => void;
  cancelTranscription: () => void;
  speech: {
    show: boolean;
    available: boolean;
    speakingId: string | null;
    autoRead: boolean;
    setAutoRead: (on: boolean) => void;
    toggle: (turn: ChatTurn) => void;
    stop: () => void;
  };
}

export function useVoice(a: Args): Voice {
  const opts: VoiceOptions = typeof a.option === "object" ? a.option : {};
  const enabled = !!a.option && !!a.info;
  const tr = enabled ? a.info!.transcription : undefined;

  const [support, setSupport] = useState<{ supported: boolean; reason?: string } | null>(null);
  useEffect(() => {
    // checked after mount (no navigator during server rendering); a custom recorder is trusted to work
    setSupport(opts.capture ? { supported: true } : captureSupport());
  }, [!!opts.capture]); // eslint-disable-line react-hooks/exhaustive-deps

  const [phase, setPhase] = useState<VoicePhase>({ kind: "idle" });
  const [note, setNote] = useState<Note>(null);
  const capRef = useRef<AudioCapture | null>(null);
  const ctlRef = useRef<AbortController | null>(null);
  const genRef = useRef(0);
  const mounted = useRef(true);
  const latest = useRef(a);
  latest.current = a;

  /** Drop everything in flight: the recording (microphone released), the transcription request and its result. */
  const dropAll = useCallback(() => {
    genRef.current++;
    capRef.current?.cancel();
    capRef.current = null;
    ctlRef.current?.abort();
    ctlRef.current = null;
  }, []);

  const transcribe = useCallback(async (clip: AudioClip | null) => {
    const gen = genRef.current;
    const { t } = latest.current;
    if (!clip || !clip.bytes) {
      setPhase({ kind: "idle" });
      setNote({ kind: "error", text: t.voiceUnavailable("empty") });
      return;
    }
    const ctl = new AbortController();
    ctlRef.current = ctl;
    setPhase({ kind: "transcribing" });
    try {
      const r = await latest.current.client.transcribe(clip.blob, { contentType: clip.mimeType, language: latest.current.language, durationMs: clip.durationMs, signal: ctl.signal });
      if (gen !== genRef.current || !mounted.current) return; // cancelled, or another project/user/conversation by now
      const text = r.text.trim();
      if (!text) setNote({ kind: "error", text: latest.current.t.voiceEmpty });
      else {
        latest.current.onTranscript(text);
        setNote({ kind: "info", text: latest.current.t.voiceReady });
      }
    } catch (e) {
      if (gen !== genRef.current || !mounted.current) return;
      if ((e as Error)?.name === "AbortError") return;
      const code = e instanceof ChatbotError ? (e.authRequired ? "auth" : e.code) : "failed";
      // never re-sent on our own: the user decides whether to record again
      setNote({ kind: "error", text: latest.current.t.voiceUnavailable(code) });
    } finally {
      if (gen === genRef.current && mounted.current) {
        ctlRef.current = null;
        setPhase({ kind: "idle" });
      }
    }
  }, []);

  const start = useCallback(() => {
    const cur = latest.current;
    if (!enabled || !tr) return;
    if (cur.authRequired) return setNote({ kind: "error", text: cur.t.voiceUnavailable("auth") });
    if (support && !support.supported) return setNote({ kind: "error", text: cur.t.voiceUnavailable(support.reason ?? "unsupported") });
    if (capRef.current || ctlRef.current) return;
    setNote(null);
    const cap = opts.capture ? opts.capture() : new BrowserAudioCapture();
    capRef.current = cap;
    const gen = genRef.current;
    const maxMs = Math.max(1, Math.min(opts.maxSeconds ?? tr.maxSeconds, tr.maxSeconds)) * 1000;
    setPhase({ kind: "starting" });
    // start() asks for the microphone right away, inside this click (a user gesture)
    cap
      .start({
        maxMs,
        maxBytes: tr.maxBytes,
        onTick: (ms) => gen === genRef.current && setPhase({ kind: "recording", elapsedMs: Math.min(ms, maxMs), maxMs }),
        onLimit: () => {
          if (gen !== genRef.current) return;
          setNote({ kind: "info", text: latest.current.t.voiceLimit });
          capRef.current = null;
          void cap.stop().then((clip) => gen === genRef.current && void transcribe(clip));
        },
      })
      .then(() => gen === genRef.current && mounted.current && setPhase((cur) => (cur.kind === "recording" ? cur : { kind: "recording", elapsedMs: 0, maxMs })))
      .catch((e) => {
        if (gen !== genRef.current || !mounted.current) return;
        capRef.current = null;
        setPhase({ kind: "idle" });
        setNote({ kind: "error", text: latest.current.t.voiceUnavailable(e instanceof CaptureError ? e.code : "failed") });
      });
  }, [enabled, tr, support, opts.capture, opts.maxSeconds, transcribe]);

  const stopRecording = useCallback(() => {
    const cap = capRef.current;
    if (!cap) return;
    capRef.current = null;
    const gen = genRef.current;
    void cap.stop().then((clip) => gen === genRef.current && mounted.current && void transcribe(clip));
  }, [transcribe]);

  const discard = useCallback(() => {
    dropAll();
    setPhase({ kind: "idle" });
    setNote({ kind: "info", text: latest.current.t.voiceDiscarded });
  }, [dropAll]);

  const cancelTranscription = useCallback(() => {
    dropAll();
    setPhase({ kind: "idle" });
    setNote({ kind: "info", text: latest.current.t.voiceCancelled });
  }, [dropAll]);

  // ---- read aloud ----
  const speechInfo = enabled ? a.info!.speech : undefined;
  const showSpeech = !!speechInfo && speechInfo.mode === "browser" && opts.readAloud !== false;
  const player = useMemo<SpeechPlayer | null>(
    () => (showSpeech ? (opts.speech ?? new BrowserSpeechPlayer({ localVoicesOnly: speechInfo!.localVoicesOnly })) : null),
    [showSpeech, opts.speech, speechInfo?.localVoicesOnly], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [speechAvailable, setSpeechAvailable] = useState(false);
  useEffect(() => setSpeechAvailable(!!player?.available()), [player]);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [autoRead, setAutoRead] = useState(!!opts.autoRead);

  const stopSpeaking = useCallback(() => {
    player?.stop();
    setSpeakingId(null);
  }, [player]);

  const speak = useCallback(
    (turn: ChatTurn) => {
      if (!player) return;
      const { t, language } = latest.current;
      if (!player.available()) return setNote({ kind: "error", text: t.voiceSpeechUnavailable });
      setSpeakingId(turn.id);
      player.speak(prepareSpeechText(turn.text, language), {
        language,
        onEnd: () => mounted.current && setSpeakingId((cur) => (cur === turn.id ? null : cur)),
        onError: (code) => {
          if (!mounted.current) return;
          setSpeakingId((cur) => (cur === turn.id ? null : cur));
          setNote({ kind: "error", text: code === "unavailable" ? t.voiceSpeechUnavailable : code === "no_voice" ? t.voiceNoVoice : t.voiceSpeechFailed });
        },
      });
    },
    [player],
  );

  const toggle = useCallback((turn: ChatTurn) => (speakingId === turn.id ? stopSpeaking() : speak(turn)), [speakingId, speak, stopSpeaking]);

  // auto-read (only when switched on): an answer that settled after this panel saw an answer streaming. Answers
  // loaded from history are never read on their own. (A settled answer may get a new id, so ids are not matched.)
  const known = useRef(new Set<string>());
  const sawStream = useRef(false);
  useEffect(() => {
    let settled: ChatTurn | null = null;
    if (a.generating) sawStream.current = true;
    for (const turn of a.turns) {
      if (turn.role !== "assistant") continue;
      if (turn.status === "streaming") {
        sawStream.current = true;
        continue;
      }
      if (!known.current.has(turn.id)) {
        known.current.add(turn.id);
        settled = turn;
      }
    }
    if (!settled || !sawStream.current) return;
    sawStream.current = a.generating || a.turns.some((x) => x.status === "streaming");
    if (autoRead && settled.status === "complete" && settled.text.trim()) speak(settled);
  }, [a.turns, a.generating, autoRead, speak]);

  // another project, user or conversation: drop the recording, the transcription and its result; stop speaking
  // (a new chat receiving its first id is the same conversation, not a switch)
  const lastKey = useRef(a.sessionKey);
  useEffect(() => {
    const prev = lastKey.current;
    lastKey.current = a.sessionKey;
    if (prev === a.sessionKey) return;
    const [p0, p1, p2] = prev.split("|");
    const [n0, n1] = a.sessionKey.split("|");
    if (p0 === n0 && p1 === n1 && !p2) return;
    dropAll();
    setPhase({ kind: "idle" });
    setNote(null);
    known.current.clear();
    sawStream.current = false;
    stopSpeaking();
  }, [a.sessionKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // unmount: release the microphone, abandon the request, stop speaking
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      dropAll();
      player?.stop();
    };
  }, [dropAll, player]);

  const reason = !tr ? undefined : a.authRequired ? "auth" : support && !support.supported ? support.reason : undefined;
  return {
    enabled,
    mic: { show: enabled && !!tr, available: !!tr && !!support?.supported && !a.authRequired, reason },
    phase,
    note,
    clearNote: () => setNote(null),
    start,
    stopRecording,
    discard,
    cancelTranscription,
    speech: { show: showSpeech, available: speechAvailable, speakingId, autoRead, setAutoRead, toggle, stop: stopSpeaking },
  };
}

const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** The microphone button (placed in the composer). Unavailable: still focusable, and a press explains why. */
export function MicButton({ v, t }: { v: Voice; t: ChatText }) {
  if (!v.mic.show || v.phase.kind !== "idle") return null;
  const why = v.mic.reason ? t.voiceUnavailable(v.mic.reason) : undefined;
  return (
    <button
      type="button"
      className="thcb-btn thcb-voice-btn"
      data-testid="chatbot-mic"
      aria-label={why ? `${t.voiceRecord}: ${why}` : t.voiceRecord}
      title={why ?? t.voiceRecord}
      aria-disabled={!v.mic.available || undefined}
      data-available={v.mic.available}
      onClick={v.start}
    >
      🎤
    </button>
  );
}

/** Recording / transcribing bar above the composer, the voice notes, and the auto-read switch. */
export function VoiceBar({ v, t }: { v: Voice; t: ChatText }) {
  if (!v.enabled) return null;
  const p = v.phase;
  const active = p.kind !== "idle";
  const speaking = v.speech.speakingId !== null;
  if (!active && !v.note && !(v.speech.show && v.speech.available) && !speaking) return null;
  return (
    <div data-testid="chatbot-voice" data-phase={p.kind} style={{ padding: "6px 14px", borderTop: "1px solid var(--thcb-border)", display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
      <div role="status" aria-live="polite" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {(p.kind === "starting" || p.kind === "recording") && (
          <>
            <span data-testid="chatbot-recording" className="thcb-rec" aria-label={t.voiceRecording}>
              <span className="thcb-rec-dot" aria-hidden />
              <strong>{t.voiceRecording}</strong>{" "}
              {p.kind === "recording" && (
                <span data-testid="chatbot-recording-time">
                  {clock(p.elapsedMs)} / {clock(p.maxMs)}
                </span>
              )}
            </span>
            <span style={{ flex: 1 }} />
            <button type="button" className="thcb-btn-primary thcb-voice-btn" data-testid="chatbot-recording-stop" onClick={v.stopRecording} disabled={p.kind === "starting"}>
              ■ {t.voiceStopRecording}
            </button>
            <button type="button" className="thcb-btn thcb-voice-btn" data-testid="chatbot-recording-discard" onClick={v.discard}>
              {t.voiceDiscard}
            </button>
          </>
        )}
        {p.kind === "transcribing" && (
          <>
            <span data-testid="chatbot-transcribing">
              <strong>{t.voiceTranscribing}</strong>
            </span>
            <span style={{ flex: 1 }} />
            <button type="button" className="thcb-btn thcb-voice-btn" data-testid="chatbot-transcription-cancel" onClick={v.cancelTranscription}>
              {t.voiceCancelTranscription}
            </button>
          </>
        )}
        {!active && v.note && (
          <span data-testid="chatbot-voice-note" data-kind={v.note.kind} className={v.note.kind === "error" ? "thcb-error" : "thcb-muted"} style={{ flex: 1 }}>
            {v.note.text}{" "}
            <button type="button" className="thcb-link" aria-label="×" onClick={v.clearNote} style={{ textDecoration: "none" }}>
              ×
            </button>
          </span>
        )}
        {speaking && (
          <span data-testid="chatbot-speaking" className="thcb-muted">
            🔊 {t.voiceSpeaking}{" "}
            <button type="button" className="thcb-btn thcb-voice-btn" data-testid="chatbot-speech-stop-all" onClick={v.speech.stop}>
              {t.voiceStopSpeaking}
            </button>
          </span>
        )}
      </div>
      {(active || (v.note?.kind === "info" && v.mic.show)) && (
        <span className="thcb-muted" data-testid="chatbot-voice-hint">
          {t.voiceHint}
        </span>
      )}
      {v.speech.show && v.speech.available && (
        <label className="thcb-muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, minHeight: 32 }}>
          <input type="checkbox" data-testid="chatbot-autoread" checked={v.speech.autoRead} onChange={(e) => v.speech.setAutoRead(e.target.checked)} />
          {t.voiceAutoRead}
        </label>
      )}
    </div>
  );
}

/** Read aloud / Stop speaking on one answer. */
export function ReadAloudButton({ v, t, turn }: { v: Voice; t: ChatText; turn: ChatTurn }) {
  if (!v.speech.show || !turn.text.trim()) return null;
  const on = v.speech.speakingId === turn.id;
  return (
    <button
      type="button"
      className="thcb-btn"
      data-testid="chatbot-read-aloud"
      aria-pressed={on}
      aria-disabled={!v.speech.available || undefined}
      title={v.speech.available ? undefined : t.voiceSpeechUnavailable}
      onClick={() => v.speech.toggle(turn)}
    >
      {on ? `■ ${t.voiceStopSpeaking}` : `🔊 ${t.voiceReadAloud}`}
    </button>
  );
}
