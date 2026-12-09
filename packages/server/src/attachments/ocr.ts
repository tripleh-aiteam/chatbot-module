/**
 * OCR hook: off by default. A project may name an HTTP service that turns an image into text.
 *
 * The module ships no OCR engine and sends no image anywhere unless the project config says so. The config must state
 * `location`: "local" (the service runs on this machine or network) or "remote" (images leave it). That statement is
 * the operator's; the module cannot verify where a URL really goes, so it is logged and shown in the review page.
 *
 * Request:  POST <url>, body = the image bytes, content-type = the image type, plus configured headers.
 * Response: JSON; the text is read from `textPath` (default "text").
 */
import { fetchWithTimeout, ensureOk, resolveHeaders } from "../providers/http-util.js";

export interface OcrConfig {
  kind: "http";
  url: string;
  location: "local" | "remote";
  headers?: Record<string, string>;
  textPath?: string;
  timeoutMs?: number;
  /** Image types sent to the service (default png, jpeg, webp). */
  types?: string[];
}

export const DEFAULT_OCR_TYPES = ["image/png", "image/jpeg", "image/webp"];

export class OcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OcrError";
  }
}

export interface OcrEngine {
  readonly location: "local" | "remote";
  accepts(contentType: string): boolean;
  recognize(bytes: Buffer, contentType: string, signal?: AbortSignal): Promise<string>;
}

export function httpOcr(config: OcrConfig): OcrEngine {
  const types = config.types ?? DEFAULT_OCR_TYPES;
  return {
    location: config.location,
    accepts: (t) => types.includes(t),
    async recognize(bytes, contentType, signal) {
      let res: Response;
      try {
        res = await fetchWithTimeout(
          config.url,
          { method: "POST", headers: { "content-type": contentType, ...resolveHeaders(config.headers) }, body: new Uint8Array(bytes) },
          config.timeoutMs ?? 30_000,
          signal,
        );
        await ensureOk(res, "The OCR service");
      } catch (e) {
        throw new OcrError((e as Error).message);
      }
      const data = (await res.json().catch(() => null)) as unknown;
      let v: unknown = data;
      for (const k of (config.textPath ?? "text").split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
      if (typeof v !== "string") throw new OcrError(`The OCR service's answer has no text at "${config.textPath ?? "text"}"`);
      return v;
    },
  };
}

export function validateOcr(o: unknown, where: string): void {
  if (o === undefined) return;
  const c = o as Partial<OcrConfig>;
  if (!c || typeof c !== "object" || c.kind !== "http") throw new Error(`${where}: attachments.ocr.kind must be "http"`);
  if (typeof c.url !== "string" || !/^https?:\/\//.test(c.url)) throw new Error(`${where}: attachments.ocr.url must be an http(s) URL`);
  if (c.location !== "local" && c.location !== "remote") {
    throw new Error(`${where}: attachments.ocr.location must be "local" or "remote" (say whether images leave this machine or network)`);
  }
  if (c.timeoutMs !== undefined && (!Number.isInteger(c.timeoutMs) || c.timeoutMs < 1000 || c.timeoutMs > 300_000)) {
    throw new Error(`${where}: attachments.ocr.timeoutMs must be an integer from 1000 to 300000`);
  }
  if (c.types !== undefined && (!Array.isArray(c.types) || !c.types.every((t) => typeof t === "string" && t.startsWith("image/")))) {
    throw new Error(`${where}: attachments.ocr.types must be a list of image types`);
  }
}
