/**
 * PDF text through unpdf (a serverless build of Mozilla's PDF.js), one string per page.
 *
 * PDF.js parses on the thread that calls it. A large or hostile PDF must not stall the chat server, so parsing runs in
 * a worker thread with a heap limit and a deadline; past the deadline the worker is terminated. PDF.js is given
 * `isEvalSupported: false`, so it never compiles code from a file.
 *
 * Text only: scanned pages without a text layer come back empty (this module does not OCR PDF pages). Fonts without
 * a Unicode mapping (some CJK PDFs) can come back empty or garbled; those pages count as having no text.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

export type PdfFailure = "encrypted" | "corrupt" | "timeout" | "too_large";

export class PdfError extends Error {
  constructor(
    message: string,
    readonly reason: PdfFailure,
  ) {
    super(message);
    this.name = "PdfError";
  }
}

export interface PdfOptions {
  /** Deadline for the whole file (default 20 s). */
  timeoutMs?: number;
  /** Most pages read; later pages are skipped and the result says so (default 300). */
  maxPages?: number;
  /** Heap limit of the worker in MiB (default 256). */
  maxHeapMb?: number;
  /** Stop reading pages once this many characters were collected. */
  maxChars?: number;
}

export interface PdfText {
  totalPages: number;
  /** Text of the pages read, in order. */
  pages: string[];
}

// Runs in the worker (CommonJS eval). Kept small: it only talks to PDF.js and posts plain data back.
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  let pdf;
  try {
    const { getDocumentProxy } = await import(workerData.unpdf);
    pdf = await getDocumentProxy(new Uint8Array(workerData.bytes), { isEvalSupported: false, disableFontFace: true, stopAtErrors: false });
    const total = pdf.numPages;
    const pages = [];
    let chars = 0;
    for (let i = 1; i <= Math.min(total, workerData.maxPages); i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const text = content.items.map((it) => (typeof it.str === "string" ? it.str : "") + (it.hasEOL ? "\\n" : "")).join("");
      pages.push(text);
      page.cleanup();
      chars += text.length;
      if (chars >= workerData.maxChars) break;
    }
    parentPort.postMessage({ ok: true, totalPages: total, pages });
  } catch (e) {
    parentPort.postMessage({ ok: false, name: (e && e.name) || "Error", message: String((e && e.message) || e) });
  } finally {
    try { if (pdf) await pdf.destroy(); } catch {}
  }
})();
`;

let unpdfUrl: string | undefined;
function resolveUnpdf(): string {
  unpdfUrl ??= pathToFileURL(createRequire(import.meta.url).resolve("unpdf")).href;
  return unpdfUrl;
}

export function isPdf(bytes: Uint8Array): boolean {
  // "%PDF-" within the first 1 KiB (some writers put bytes before the header)
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  return head.includes("%PDF-");
}

/**
 * At most this many PDFs are parsed at once per process (each worker may use up to its heap limit). Others wait their
 * turn; their deadline starts when their own parsing starts.
 */
export const MAX_CONCURRENT_PDF = 2;
let running = 0;
const waiting: (() => void)[] = [];

/** PDFs being parsed now and waiting (for tests and diagnostics). */
export function pdfQueueStats(): { running: number; waiting: number } {
  return { running, waiting: waiting.length };
}

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT_PDF) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

export function pdfText(bytes: Buffer, options: PdfOptions = {}): Promise<PdfText> {
  return withSlot(() => parse(bytes, options));
}

function parse(bytes: Buffer, options: PdfOptions): Promise<PdfText> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  return new Promise<PdfText>((resolve, reject) => {
    const worker = new Worker(WORKER, {
      eval: true,
      workerData: { bytes, unpdf: resolveUnpdf(), maxPages: options.maxPages ?? 300, maxChars: options.maxChars ?? Number.MAX_SAFE_INTEGER },
      resourceLimits: { maxOldGenerationSizeMb: options.maxHeapMb ?? 256 },
      stdout: true,
      stderr: true,
    });
    // PDF.js warns on stdout/stderr for damaged files; those messages could carry file text, so they are dropped.
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
      void worker.terminate();
    };
    const timer = setTimeout(() => done(() => reject(new PdfError(`reading the PDF took longer than ${timeoutMs} ms`, "timeout"))), timeoutMs);
    worker.once("message", (m: { ok: true; totalPages: number; pages: string[] } | { ok: false; name: string; message: string }) => {
      if (m.ok) done(() => resolve({ totalPages: m.totalPages, pages: m.pages }));
      else if (m.name === "PasswordException") done(() => reject(new PdfError("the PDF is password-protected", "encrypted")));
      else done(() => reject(new PdfError(`the PDF could not be read (${m.name})`, "corrupt")));
    });
    worker.once("error", (e: Error & { code?: string }) => {
      const tooLarge = e.code === "ERR_WORKER_OUT_OF_MEMORY";
      done(() => reject(new PdfError(tooLarge ? "reading the PDF needed more memory than allowed" : `the PDF reader failed (${e.name})`, tooLarge ? "too_large" : "corrupt")));
    });
    worker.once("exit", (code) => done(() => reject(new PdfError(`the PDF reader stopped (exit ${code})`, "corrupt"))));
  });
}
