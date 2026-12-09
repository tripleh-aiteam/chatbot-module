/**
 * Transcription route (2.9; docs/VOICE.md).
 *
 *   POST /v1/projects/:projectId/transcriptions?language=en|ko|auto
 *        body: the recording itself (Content-Type audio/webm, audio/ogg, audio/mp4 or audio/wav)
 *        optional header x-audio-duration-ms: the client's own measurement (used only when the container has none)
 *   -> 200 TranscriptionResult: text for the user to REVIEW. Nothing is sent as a chat message by this route.
 *
 * Order of checks: verified identity (before any audio is read) -> declared size -> per-user one-at-a-time, per-user
 * rate, project concurrency, daily audio budget -> the bytes: container, codec and duration -> the service, under a
 * deadline. A client that disconnects cancels the service call.
 *
 * Privacy: the recording is held in memory only for the length of the request and is never written to disk, logged
 * or stored; a crash leaves nothing behind to clean up. The transcript is returned once and not stored or logged.
 * Logs carry sizes, durations, formats and outcomes only.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { TranscriptionResult } from "@triple-h/chatbot/protocol";
import { utcDay } from "../chat-service.js";
import type { ProjectConfig } from "../projects.js";
import type { Principal } from "../auth/types.js";
import type { UsageStore } from "../storage/types.js";
import { AudioError, containerOfType, inspectAudio } from "./audio.js";
import { MAX_AUDIO_BYTES, VOICE_DEFAULTS, transcriptionLocation, voiceEnabled, type TranscriptionConfig } from "./config.js";
import { MockTranscriber, TranscriptionError, WhisperHttpTranscriber, type Transcriber } from "./transcribers.js";

type Pre = (req: FastifyRequest<{ Params: { projectId: string } }>, reply: FastifyReply) => Promise<unknown>;
type T = { Params: { projectId: string }; Querystring: { language?: string; fault?: string }; Body: Buffer };

/** Shortest recording worth sending (shorter ones are almost always an accidental tap). */
const MIN_MS = 300;

function send(reply: FastifyReply, status: number, code: string, message: string, retryable = false) {
  return reply.code(status).type("application/json").send({ error: { code, message, retryable } });
}

/** Requests in progress, per project, for limits and the development review (bytes held in memory right now). */
export class TranscriptionGauge {
  private readonly byProject = new Map<string, { running: number; bytes: number; users: Set<string> }>();

  of(projectId: string) {
    let g = this.byProject.get(projectId);
    if (!g) this.byProject.set(projectId, (g = { running: 0, bytes: 0, users: new Set() }));
    return g;
  }

  state(projectId: string): { inFlight: number; heldBytes: number } {
    const g = this.byProject.get(projectId);
    return { inFlight: g?.running ?? 0, heldBytes: g?.bytes ?? 0 };
  }
}

export function createTranscriber(t: TranscriptionConfig): Transcriber {
  if (t.kind === "mock") return new MockTranscriber(t.delayMs ?? VOICE_DEFAULTS.delayMs, !!t.faults);
  return new WhisperHttpTranscriber(t.url!, t.model!, transcriptionLocation(t), t.apiKey);
}

export function registerVoiceRoutes(
  app: FastifyInstance,
  withPrincipal: Pre,
  deps: {
    usage: UsageStore;
    log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
    /** Tests replace the service. */
    transcriberFor?: (project: ProjectConfig) => Transcriber;
    gauge?: TranscriptionGauge;
  },
): void {
  const gauge = deps.gauge ?? new TranscriptionGauge();
  const services = new Map<string, Transcriber>();
  const serviceFor = (p: ProjectConfig) => {
    if (deps.transcriberFor) return deps.transcriberFor(p);
    let s = services.get(p.id);
    if (!s) services.set(p.id, (s = createTranscriber(p.voice!.transcription!)));
    return s;
  };
  const perMinute = new Map<string, { start: number; count: number }>();
  const rateOk = (key: string, limit: number) => {
    const now = Date.now();
    const w = perMinute.get(key);
    if (!w || now - w.start >= 60_000) {
      perMinute.set(key, { start: now, count: 1 });
      if (perMinute.size > 10_000) for (const [k, x] of perMinute) if (now - x.start >= 60_000) perMinute.delete(k);
      return true;
    }
    return ++w.count <= limit;
  };

  // audio bodies are read as bytes, in this route's scope only (identity is verified before the body is read)
  app.register(async (scope) => {
    scope.addContentTypeParser(/^(audio|video)\/|^application\/(ogg|octet-stream)/, { parseAs: "buffer", bodyLimit: MAX_AUDIO_BYTES }, (_req, body, done) => done(null, body));

    scope.post<T>(
      "/v1/projects/:projectId/transcriptions",
      {
        bodyLimit: MAX_AUDIO_BYTES,
        onRequest: async (req, reply) => {
          await withPrincipal(req as never, reply);
          if (reply.sent) return reply;
          const project = req.project!;
          const t = voiceEnabled(project) ? project.voice?.transcription : undefined;
          if (!t) return send(reply, 404, "voice_not_enabled", "This assistant does not accept voice input.");
          const declared = Number(req.headers["content-length"] ?? NaN);
          if (Number.isFinite(declared) && declared > (t.maxBytes ?? VOICE_DEFAULTS.maxBytes)) {
            return send(reply, 413, "audio_too_large", `The recording is larger than ${Math.round((t.maxBytes ?? VOICE_DEFAULTS.maxBytes) / 1024)} KiB.`);
          }
          if (!containerOfType(req.headers["content-type"])) return send(reply, 415, "unsupported_audio", "Send the recording as audio/webm, audio/ogg, audio/mp4 or audio/wav.");
        },
      },
      async (req, reply) => {
        const project = req.project!;
        const principal = req.principal as Principal;
        const t = project.voice!.transcription!;
        const maxBytes = t.maxBytes ?? VOICE_DEFAULTS.maxBytes;
        const maxMs = (t.maxSeconds ?? VOICE_DEFAULTS.maxSeconds) * 1000;
        const audio = req.body;
        if (!Buffer.isBuffer(audio) || !audio.length) return send(reply, 400, "malformed_audio", "The request carried no recording.");
        if (audio.length > maxBytes) return send(reply, 413, "audio_too_large", `The recording is larger than ${Math.round(maxBytes / 1024)} KiB.`);

        // limits: one at a time per user, a per-user rate, a project-wide ceiling, an optional daily audio budget
        const g = gauge.of(project.id);
        const userKey = `${principal.tenantId}|${principal.subject}`;
        if (g.users.has(userKey)) return send(reply, 429, "transcription_busy", "Another recording of yours is being transcribed. Wait for it to finish.", true);
        if (!rateOk(`${project.id}|${userKey}`, t.perUserPerMinute ?? VOICE_DEFAULTS.perUserPerMinute)) return send(reply, 429, "rate_limited", "Too many recordings. Try again in a minute.", true);
        if (g.running >= (t.maxConcurrent ?? VOICE_DEFAULTS.maxConcurrent)) return send(reply, 429, "transcription_busy", "Voice input is busy right now. Try again shortly.", true);
        const day = utcDay();
        if (t.dailySecondsPerUser !== undefined) {
          const used = await deps.usage.totals({ tenantId: principal.tenantId, projectId: project.id, day, subject: principal.subject });
          if (used.audioMs >= t.dailySecondsPerUser * 1000) return send(reply, 429, "budget_exceeded", "Your daily voice limit for this assistant has been reached. It resets at midnight UTC.");
        }

        // the bytes decide what this is: the Content-Type must agree with the container found in them
        let info;
        try {
          info = inspectAudio(audio);
        } catch (e) {
          if (e instanceof AudioError) return send(reply, e.code === "unsupported_audio" ? 415 : 400, e.code, e.message);
          throw e;
        }
        if (containerOfType(req.headers["content-type"]) !== info.container) {
          return send(reply, 415, "unsupported_audio", `The recording is ${info.container}, but it was sent as ${String(req.headers["content-type"]).split(";")[0]}.`);
        }
        if (info.durationMs !== null && info.durationMs > maxMs + 500) return send(reply, 422, "audio_too_long", `The recording is longer than ${maxMs / 1000} seconds.`);
        if (info.durationMs !== null && info.durationMs < MIN_MS) return send(reply, 422, "audio_too_short", "The recording is too short. Hold the microphone a little longer.");
        const claimed = Number(req.headers["x-audio-duration-ms"]);
        const usageMs = info.durationMs ?? (Number.isFinite(claimed) && claimed > 0 ? Math.min(claimed, maxMs) : maxMs);

        const language = req.query.language === "en" || req.query.language === "ko" ? req.query.language : undefined;
        const service = serviceFor(project);
        const ctl = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => ((timedOut = true), ctl.abort()), t.timeoutMs ?? VOICE_DEFAULTS.timeoutMs);
        // the client went away (Cancel, a closed tab): stop waiting for the service
        const gone = () => !reply.raw.writableEnded && ctl.abort();
        reply.raw.on("close", gone);
        g.running++;
        g.bytes += audio.length;
        g.users.add(userKey);
        const started = Date.now();
        const base = { project: project.id, service: service.kind, location: service.location, container: info.container, codec: info.codec, bytes: audio.length, durationMs: info.durationMs };
        try {
          const out = await service.transcribe({ audio, container: info.container, contentType: String(req.headers["content-type"]).split(";")[0], language, fault: req.query.fault }, ctl.signal);
          const text = out.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, 5000);
          // recorded before answering, so the daily budget holds for a quick next recording
          await deps.usage
            .add({ tenantId: principal.tenantId, projectId: project.id, subject: principal.subject, day, provider: `transcription:${service.kind}`, inputTokens: 0, outputTokens: 0, estimated: info.durationMs === null, audioMs: usageMs })
            .catch(() => undefined);
          deps.log.info({ ...base, ms: Date.now() - started, outcome: "ok", chars: text.length }, "transcription");
          const result: TranscriptionResult = {
            text,
            language: out.language,
            ...(info.durationMs !== null ? { durationMs: info.durationMs } : {}),
            durationVerified: info.durationMs !== null,
            container: info.container,
            codec: info.codec,
            service: { kind: service.kind, location: service.location },
          };
          return result;
        } catch (e) {
          const outcome = timedOut ? "timeout" : ctl.signal.aborted ? "cancelled" : e instanceof TranscriptionError ? e.code : "error";
          deps.log.warn({ ...base, ms: Date.now() - started, outcome }, "transcription did not complete");
          if (timedOut) {
            return send(reply, 504, "transcription_timeout", "Transcription took too long and was stopped. Nothing was sent; you can record again.");
          }
          if (ctl.signal.aborted) return send(reply, 499, "transcription_cancelled", "Cancelled.");
          if (e instanceof TranscriptionError) {
            const status = e.code === "transcription_unavailable" ? 503 : 502;
            return send(reply, status, e.code, status === 503 ? "The transcription service is not available right now." : "The recording could not be transcribed.");
          }
          throw e;
        } finally {
          clearTimeout(timer);
          reply.raw.off("close", gone);
          g.running--;
          g.bytes -= audio.length;
          g.users.delete(userKey);
        }
      },
    );

    // DEVELOPMENT REVIEW ONLY (projects with simulated faults): how many recordings this process holds right now
    scope.get<{ Params: { projectId: string } }>("/v1/projects/:projectId/transcriptions/state", { preHandler: withPrincipal as never }, async (req, reply) => {
      if (!req.project!.voice?.transcription?.faults) return send(reply, 404, "not_found", "Not available.");
      return gauge.state(req.project!.id);
    });
  });
}
