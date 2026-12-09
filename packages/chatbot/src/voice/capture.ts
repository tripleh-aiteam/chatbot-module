/**
 * Audio capture (2.9). A small, replaceable interface plus the browser implementation on MediaRecorder.
 *
 * Rules the browser implementation keeps:
 *  - the microphone is only requested from start(), which the panel calls from a click (a user gesture);
 *  - the recording type is negotiated at run time (no browser is assumed to record audio/webm);
 *  - one recording at a time in the whole page; a second start() fails with "busy";
 *  - recording stops on its own at maxMs (default 60 s) or maxBytes, and reports why;
 *  - stop(), cancel(), dispose() and leaving the page all stop every microphone track. No object URLs are created.
 */

export interface AudioClip {
  blob: Blob;
  /** The container/codec the browser actually produced, for example "audio/webm;codecs=opus". */
  mimeType: string;
  durationMs: number;
  bytes: number;
}

export type CaptureErrorCode =
  | "insecure_context"
  | "unsupported"
  | "no_supported_format"
  | "permission_denied"
  | "no_microphone"
  | "microphone_busy"
  | "busy"
  | "empty"
  | "failed";

export class CaptureError extends Error {
  constructor(
    readonly code: CaptureErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

export interface CaptureOptions {
  /** Stop on its own after this long (default 60000). */
  maxMs?: number;
  /** Stop on its own once this many bytes were recorded (default 5 MiB). */
  maxBytes?: number;
  /** Called about every 250 ms while recording, with the elapsed time. */
  onTick?: (elapsedMs: number) => void;
  /** Called when a limit stopped the recording; the clip is then available from stop(). */
  onLimit?: (reason: "duration" | "bytes") => void;
}

export interface AudioCapture {
  /** Ask for the microphone and start recording. Must be called from a user gesture (a click). */
  start(opts?: CaptureOptions): Promise<void>;
  /** Stop and return the recording, or null when there was nothing to keep. */
  stop(): Promise<AudioClip | null>;
  /** Stop and throw the recording away. */
  cancel(): void;
  readonly recording: boolean;
}

/** Recording types tried in order; the first the browser supports is used. */
export const PREFERRED_RECORDING_TYPES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm"];

type Env = { isSecureContext?: boolean; navigator?: { mediaDevices?: { getUserMedia?: unknown } }; MediaRecorder?: unknown };

/** What this browser can record, without asking for the microphone. */
export function captureSupport(env: Env = globalThis as Env): { supported: boolean; reason?: CaptureErrorCode; types: string[] } {
  if (env.isSecureContext === false) return { supported: false, reason: "insecure_context", types: [] };
  if (typeof env.navigator?.mediaDevices?.getUserMedia !== "function" || typeof env.MediaRecorder !== "function") return { supported: false, reason: "unsupported", types: [] };
  const MR = env.MediaRecorder as { isTypeSupported?: (t: string) => boolean };
  const types = typeof MR.isTypeSupported === "function" ? PREFERRED_RECORDING_TYPES.filter((t) => MR.isTypeSupported!(t)) : [];
  if (!types.length) return { supported: false, reason: "no_supported_format", types };
  return { supported: true, types };
}

let active: BrowserAudioCapture | null = null;

export class BrowserAudioCapture implements AudioCapture {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private parts: Blob[] = [];
  private bytes = 0;
  private startedAt = 0;
  private stoppedAt = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private limitTimer: ReturnType<typeof setTimeout> | null = null;
  private finished: Promise<void> | null = null;
  private discard = false;
  private readonly onPageHide = () => this.cancel();

  get recording(): boolean {
    return !!this.recorder && this.recorder.state === "recording";
  }

  async start(opts: CaptureOptions = {}): Promise<void> {
    if (active && active !== this) throw new CaptureError("busy", "Another recording is in progress.");
    if (this.recorder) throw new CaptureError("busy", "Already recording.");
    const support = captureSupport();
    if (!support.supported) throw new CaptureError(support.reason!, `Recording is not available (${support.reason}).`);
    active = this;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      active = null;
      const name = (e as { name?: string })?.name;
      if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") throw new CaptureError("permission_denied", "Microphone permission was denied.");
      if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") throw new CaptureError("no_microphone", "No microphone was found.");
      if (name === "NotReadableError" || name === "AbortError") throw new CaptureError("microphone_busy", "The microphone could not be opened (it may be in use).");
      throw new CaptureError("failed", "The microphone could not be opened.");
    }
    // cancelled (or disposed) while the permission prompt was open
    if (active !== this) {
      stream.getTracks().forEach((t) => t.stop());
      throw new CaptureError("failed", "Recording was cancelled.");
    }
    const maxMs = opts.maxMs ?? 60_000;
    const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType: support.types[0] });
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      active = null;
      throw new CaptureError("no_supported_format", "This browser cannot record audio in a supported format.");
    }
    this.stream = stream;
    this.recorder = recorder;
    this.parts = [];
    this.bytes = 0;
    this.discard = false;
    this.finished = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      recorder.onerror = () => resolve();
    });
    recorder.ondataavailable = (e: BlobEvent) => {
      if (!e.data?.size || this.discard) return;
      this.parts.push(e.data);
      this.bytes += e.data.size;
      if (this.bytes >= maxBytes && recorder.state === "recording") {
        opts.onLimit?.("bytes");
        this.halt();
      }
    };
    this.startedAt = Date.now();
    this.stoppedAt = 0;
    recorder.start(1000);
    this.ticker = setInterval(() => opts.onTick?.(Date.now() - this.startedAt), 250);
    this.limitTimer = setTimeout(() => {
      if (this.recorder?.state === "recording") {
        opts.onLimit?.("duration");
        this.halt();
      }
    }, maxMs);
    globalThis.addEventListener?.("pagehide", this.onPageHide);
  }

  /** Stop the recorder and release the microphone (the clip stays until stop() collects it). */
  private halt() {
    if (this.ticker) clearInterval(this.ticker);
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.ticker = this.limitTimer = null;
    if (!this.stoppedAt) this.stoppedAt = Date.now();
    try {
      if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
    } catch {
      /* already stopped */
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  async stop(): Promise<AudioClip | null> {
    const recorder = this.recorder;
    if (!recorder) return null;
    this.halt();
    await this.finished;
    const out = this.discard || !this.parts.length ? null : { blob: new Blob(this.parts, { type: recorder.mimeType }), mimeType: recorder.mimeType, durationMs: this.stoppedAt - this.startedAt, bytes: this.bytes };
    this.reset();
    return out;
  }

  cancel(): void {
    this.discard = true;
    this.halt();
    this.reset();
  }

  /** Same as cancel(); for unmounting. */
  dispose(): void {
    this.cancel();
  }

  private reset() {
    this.parts = [];
    this.bytes = 0;
    this.recorder = null;
    this.finished = null;
    globalThis.removeEventListener?.("pagehide", this.onPageHide);
    if (active === this) active = null;
  }
}

/** For tests: forget any page-wide active recording. */
export function _resetCaptureForTests(): void {
  active = null;
}
