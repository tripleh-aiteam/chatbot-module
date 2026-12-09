/**
 * Stage C (2.6): reading uploaded files. Fictional files only, built in memory (test/fixtures/files.ts).
 * Kinds: [mock/adapter] throughout; the OCR service is a local fake HTTP server started by the test.
 * The storage round trip also runs against PostgreSQL (isolated database chatbot_files_test) when TEST_DATABASE_URL is set.
 */
import { createServer, type Server } from "node:http";
import pg from "pg";
import type { AddressInfo } from "node:net";
import { deflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOCX, PPTX, XLSX, contentMismatch, readAttachment } from "../src/attachments/index.js";
import { docxText, pptxText, xlsxText } from "../src/attachments/office.js";
import { httpOcr, type OcrEngine } from "../src/attachments/ocr.js";
import { pdfQueueStats, pdfText, PdfError } from "../src/attachments/pdf.js";
import { openZip, ZipError } from "../src/attachments/zip.js";
import { attachmentLabel, withPageMarks } from "../src/chat-service.js";
import { migrate } from "../src/db/migrator.js";
import { ProjectRegistry } from "../src/projects.js";
import { createMemoryStorage } from "../src/storage/memory.js";
import { createPostgresStorage } from "../src/storage/postgres.js";
import type { Storage } from "../src/storage/types.js";
import { TINY_PNG, makeDocx, makePdf, makePptx, makeXlsx, makeZip } from "./fixtures/files.js";
import { project, recordingProvider, streamChat, testApp } from "./helpers.js";

const deflate = (d: Uint8Array) => new Uint8Array(deflateRawSync(d));
const buf = (u: Uint8Array) => Buffer.from(u);

function upload(name: string, type: string, bytes: Uint8Array, user = "alice") {
  const boundary = "----filesboundary";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, Buffer.from(bytes), tail]), headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "x-chatbot-user": user } };
}

describe("ZIP reader", () => {
  it("reads stored and deflated entries", () => {
    const zip = openZip(buf(makeZip([{ name: "a.txt", data: "stored text" }, { name: "b.txt", data: "deflated text", deflate }])));
    expect(zip.names()).toEqual(["a.txt", "b.txt"]);
    expect(zip.text("a.txt")).toBe("stored text");
    expect(zip.text("b.txt")).toBe("deflated text");
    expect(zip.read("missing")).toBeUndefined();
  });

  it("refuses ZIP bombs, encrypted entries, too many entries and non-ZIP data", () => {
    const bomb = buf(makeZip([{ name: "zeros", data: new Uint8Array(4 * 1024 * 1024), deflate }]));
    expect(bomb.length).toBeLessThan(10_000); // a tiny file that inflates to 4 MiB
    expect(() => openZip(bomb, { maxEntryBytes: 1024 * 1024 }).read("zeros")).toThrow(expect.objectContaining({ reason: "too_large" }));
    // the total budget counts across entries
    const two = buf(makeZip([{ name: "x", data: new Uint8Array(600_000), deflate }, { name: "y", data: new Uint8Array(600_000), deflate }]));
    const z = openZip(two, { maxTotalBytes: 1_000_000 });
    z.read("x");
    expect(() => z.read("y")).toThrow(expect.objectContaining({ reason: "too_large" }));
    expect(() => openZip(buf(makeZip([{ name: "s", data: "x", encrypted: true }]))).read("s")).toThrow(expect.objectContaining({ reason: "encrypted" }));
    const many = buf(makeZip(Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, data: "x" }))));
    expect(() => openZip(many, { maxEntries: 10 })).toThrow(expect.objectContaining({ reason: "too_large" }));
    expect(() => openZip(Buffer.from("not a zip at all, just text"))).toThrow(ZipError);
  });
});

describe("Office readers", () => {
  it("DOCX: headings become Markdown headings, tables become rows, entities are decoded but never expanded", () => {
    const text = docxText(
      openZip(
        buf(
          makeDocx(
            [
              { heading: 1, text: "Brightleaf warranty & care" },
              { text: "Kettles are covered for <two> years." },
              { heading: 2, text: "Prices" },
              { table: [["Model", "Price"], ["K-300", "49 | coins"]] },
            ],
            deflate,
          ),
        ),
      ),
    );
    expect(text).toBe(
      ["# Brightleaf warranty & care", "Kettles are covered for <two> years.", "## Prices", "| Model | Price |", "| --- | --- |", "| K-300 | 49 \\| coins |"].join("\n"),
    );
  });

  it("DOCX: an entity declaration in the file is not expanded", () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY big "EXPANDED">]><w:document xmlns:w="x"><w:body><w:p><w:r><w:t>a &big; b &#65; &#x42;</w:t></w:r></w:p></w:body></w:document>`;
    const text = docxText(openZip(buf(makeZip([{ name: "word/document.xml", data: xml }]))));
    expect(text).toBe("a &big; b A B");
    expect(text).not.toContain("EXPANDED");
  });

  it("XLSX: one section per sheet; shared strings, numbers, booleans and dates", () => {
    const text = xlsxText(
      openZip(
        buf(
          makeXlsx(
            [
              { name: "Prices", rows: [["Model", "Price", "Since"], ["K-300", 49, { date: "2026-03-01" }], ["T-10", true, null]] },
              { name: "Notes", rows: [["Fictional data only"]] },
            ],
            deflate,
          ),
        ),
      ),
    );
    expect(text).toContain("# Sheet: Prices\n\n| Model | Price | Since |\n| --- | --- | --- |\n| K-300 | 49 | 2026-03-01 |\n| T-10 | TRUE |");
    expect(text).toContain("# Sheet: Notes");
    expect(text).toContain("| Fictional data only |");
  });

  it("PPTX: one page per slide", () => {
    expect(pptxText(openZip(buf(makePptx([["Launch plan", "Fictional"], ["Timeline"]]))))).toBe("Launch plan\nFictional\fTimeline");
  });
});

describe("PDF reader (unpdf in a worker)", () => {
  it("returns one string per page", async () => {
    const r = await pdfText(buf(makePdf([["Brightleaf K-300 kettle", "Price: 49 coins"], ["Descale every month"]])));
    expect(r.totalPages).toBe(2);
    expect(r.pages[0]).toContain("Price: 49 coins");
    expect(r.pages[1]).toContain("Descale every month");
  });

  it("reports password-protected, damaged and slow files without crashing", async () => {
    await expect(pdfText(buf(makePdf([["secret"]], { encrypt: true })))).rejects.toMatchObject({ reason: "encrypted" });
    await expect(pdfText(Buffer.from("%PDF-1.4\nthis is not really a PDF"))).rejects.toMatchObject({ reason: "corrupt" });
    await expect(pdfText(buf(makePdf([["x"]])), { timeoutMs: 1 })).rejects.toBeInstanceOf(PdfError);
  });

  it("parses at most two PDFs at a time; the rest wait and all finish", async () => {
    const pending = Array.from({ length: 5 }, (_, i) => pdfText(buf(makePdf([[`file ${i}`]]))));
    expect(pdfQueueStats()).toEqual({ running: 2, waiting: 3 });
    const results = await Promise.all(pending);
    expect(pdfQueueStats()).toEqual({ running: 0, waiting: 0 });
    expect(results.map((r) => r.pages[0].trim())).toEqual(["file 0", "file 1", "file 2", "file 3", "file 4"]);
  });

  it("stops at the page limit", async () => {
    const r = await pdfText(buf(makePdf([["one"], ["two"], ["three"]])), { maxPages: 2 });
    expect(r).toMatchObject({ totalPages: 3 });
    expect(r.pages).toHaveLength(2);
  });
});

describe("readAttachment", () => {
  const opts = { maxChars: 20_000 };

  it("PDF: pages are kept apart; an empty first page keeps the numbering", async () => {
    const r = await readAttachment("application/pdf", "a.pdf", buf(makePdf([[], ["Only page two has text"]])), opts);
    expect(r.reading).toMatchObject({ status: "read", format: "pdf", pages: 2 });
    expect(r.text!.split("\f")).toHaveLength(2);
    expect(withPageMarks(r.text!)).toContain("[page 2]\nOnly page two has text");
  });

  it("PDF without a text layer is 'not read: no text', not an empty success", async () => {
    const r = await readAttachment("application/pdf", "scan.pdf", buf(makePdf([[], []])), opts);
    expect(r).toEqual({ reading: { status: "not_read", reason: "no_text", format: "pdf", pages: 2 } });
  });

  it("truncates long files and says so", async () => {
    const r = await readAttachment("text/plain", "long.txt", Buffer.from("word ".repeat(1000)), { maxChars: 1000 });
    expect(r.text).toHaveLength(1000);
    expect(r.reading).toMatchObject({ status: "read", truncated: true, chars: 1000 });
    const pages = await readAttachment("application/pdf", "p.pdf", buf(makePdf([["a"], ["b"], ["c"]])), { maxChars: 1000, pdf: { maxPages: 2 } });
    expect(pages.reading).toMatchObject({ status: "read", pages: 3, pagesRead: 2, truncated: true });
    expect(attachmentLabel({ name: "p.pdf", reading: pages.reading })).toBe("p.pdf (3 pages; only the first 2 were read)");
  });

  it("DOCX, XLSX and PPTX by content type", async () => {
    expect((await readAttachment(DOCX, "a.docx", buf(makeDocx([{ heading: 1, text: "Care" }, { text: "Rinse." }])), opts)).text).toBe("# Care\nRinse.");
    expect((await readAttachment(XLSX, "a.xlsx", buf(makeXlsx([{ name: "S", rows: [["a", 1]] }])), opts)).text).toContain("| a | 1 |");
    const ppt = await readAttachment(PPTX, "a.pptx", buf(makePptx([["One"], ["Two"]])), opts);
    expect(ppt.reading).toMatchObject({ status: "read", pages: 2 });
    expect(attachmentLabel({ name: "a.pptx", reading: ppt.reading })).toBe("a.pptx (2 slides)");
  });

  it("a damaged Office file fails with a reason instead of throwing", async () => {
    const r = await readAttachment(DOCX, "bad.docx", buf(makeZip([{ name: "other.xml", data: "<x/>" }])), opts);
    expect(r.reading).toMatchObject({ status: "failed", reason: "corrupt", format: "docx" });
    const bomb = await readAttachment(XLSX, "bomb.xlsx", buf(makeZip([{ name: "xl/workbook.xml", data: new Uint8Array(40 * 1024 * 1024), deflate }])), opts);
    expect(bomb.reading).toMatchObject({ status: "failed", reason: "too_large" });
  });

  it("images: not read without OCR; read with an OCR engine; OCR failure is reported", async () => {
    expect((await readAttachment("image/png", "a.png", buf(TINY_PNG), opts)).reading).toEqual({ status: "not_read", reason: "ocr_not_configured", format: "image" });
    const ocr: OcrEngine = { location: "local", accepts: () => true, recognize: async () => "Receipt: 12 fictional coins" };
    expect(await readAttachment("image/png", "a.png", buf(TINY_PNG), { ...opts, ocr })).toMatchObject({ text: "Receipt: 12 fictional coins", reading: { status: "read", ocr: "local" } });
    const broken: OcrEngine = { location: "local", accepts: () => true, recognize: async () => Promise.reject(new (await import("../src/attachments/ocr.js")).OcrError("down")) };
    expect((await readAttachment("image/png", "a.png", buf(TINY_PNG), { ...opts, ocr: broken })).reading).toMatchObject({ status: "failed", reason: "ocr_failed" });
  });

  it("HTML: scripts and styles are dropped, entities decoded", async () => {
    const r = await readAttachment("text/html", "a.html", Buffer.from("<p>Tea &amp; kettles&nbsp;sale</p><script>alert(1)</script><style>p{}</style>"), opts);
    expect(r.text).toBe("Tea & kettles sale");
  });
});

describe("content check", () => {
  it("refuses files whose bytes do not match the claimed type", () => {
    expect(contentMismatch("application/pdf", "a.pdf", TINY_PNG)).toMatch(/PDF/);
    expect(contentMismatch(DOCX, "a.docx", Buffer.from("plain text pretending"))).toMatch(/ZIP/);
    expect(contentMismatch("image/jpeg", "a.jpg", TINY_PNG)).toMatch(/image/);
    expect(contentMismatch("text/plain", "a.txt", Uint8Array.from([0x4d, 0x5a, 0x00, 0x01]))).toMatch(/binary/);
    expect(contentMismatch("text/plain", "a.txt", makeZip([{ name: "x", data: "y" }]))).toMatch(/binary data|not plain text/);
    expect(contentMismatch("application/pdf", "a.pdf", makePdf([["ok"]]))).toBeNull();
    expect(contentMismatch("image/png", "a.png", TINY_PNG)).toBeNull();
    expect(contentMismatch("text/plain; charset=utf-8", "a.txt", Buffer.from("안녕하세요"))).toBeNull();
  });
});

describe("project config", () => {
  const base = { ...project(), attachments: { enabled: true } };
  it("OCR needs an http(s) URL and an explicit location", () => {
    expect(() => new ProjectRegistry([{ ...base, attachments: { enabled: true, ocr: { kind: "http", url: "http://127.0.0.1:9/ocr" } as never } }])).toThrow(/location must be "local" or "remote"/);
    expect(() => new ProjectRegistry([{ ...base, attachments: { enabled: true, ocr: { kind: "http", url: "file:///x", location: "local" } } }])).toThrow(/http\(s\) URL/);
    expect(() => new ProjectRegistry([{ ...base, attachments: { enabled: true, maxChars: 10 } }])).toThrow(/maxChars/);
    expect(() => new ProjectRegistry([{ ...base, attachments: { enabled: true, pdf: { maxPages: 0 } } }])).toThrow(/maxPages/);
    expect(() => new ProjectRegistry([{ ...base, attachments: { enabled: true, ocr: { kind: "http", url: "http://127.0.0.1:9/ocr", location: "local" } } }])).not.toThrow();
  });
});

describe("API: uploads and knowledge from files", () => {
  let ocrServer: Server;
  let ocrUrl = "";
  const ocrCalls: { type?: string; bytes: number }[] = [];
  beforeAll(async () => {
    ocrServer = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        ocrCalls.push({ type: req.headers["content-type"], bytes: Buffer.concat(parts).length });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ result: { text: "Fictional receipt total: 12 coins" } }));
      });
    });
    await new Promise<void>((r) => ocrServer.listen(0, "127.0.0.1", r));
    ocrUrl = `http://127.0.0.1:${(ocrServer.address() as AddressInfo).port}/ocr`;
  });
  afterAll(() => new Promise<void>((r) => ocrServer.close(() => r())));

  it("a PDF upload reports pages and gives the model page-marked text", async () => {
    const { provider, seen } = recordingProvider([{ type: "text", delta: "ok" }]);
    const { app } = await testApp({ providerFor: () => provider });
    const up = await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("guide.pdf", "application/pdf", makePdf([["Kettle guide"], ["Descale monthly"]])) });
    expect(up.statusCode).toBe(201);
    const ref = up.json();
    expect(ref).toMatchObject({ name: "guide.pdf", textExtracted: true, reading: { status: "read", format: "pdf", pages: 2 } });
    await streamChat(app, "demo", { message: "How often?", attachmentIds: [ref.id] }, { "x-chatbot-user": "alice" });
    const prompt = seen[0].messages.map((m: { content: string }) => m.content).join("\n");
    expect(prompt).toContain("--- guide.pdf (2 pages) ---");
    expect(prompt).toContain("[page 2]\nDescale monthly");
  });

  it("a file whose bytes do not match its type is refused and not stored", async () => {
    const { app, dir } = await testApp();
    const res = await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("fake.pdf", "application/pdf", Buffer.from("MZ not a pdf")) });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({ error: { code: "type_mismatch" } });
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("an image without OCR is stored but marked as not read; the model is told it could not read it", async () => {
    const { provider, seen } = recordingProvider([{ type: "text", delta: "ok" }]);
    const { app } = await testApp({ providerFor: () => provider });
    const ref = (await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("photo.png", "image/png", TINY_PNG) })).json();
    expect(ref).toMatchObject({ textExtracted: false, reading: { status: "not_read", reason: "ocr_not_configured" } });
    await streamChat(app, "demo", { message: "What is in the photo?", attachmentIds: [ref.id] }, { "x-chatbot-user": "alice" });
    expect(seen[0].messages.map((m: { content: string }) => m.content).join("\n")).toContain("Attached but not readable as text: photo.png");
  });

  it("an image goes to the configured OCR service and its text is used; location is recorded", async () => {
    const { app } = await testApp({
      projects: [project({ attachments: { enabled: true, ocr: { kind: "http", url: ocrUrl, location: "local", textPath: "result.text" } } })],
    });
    const before = ocrCalls.length;
    const ref = (await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("receipt.png", "image/png", TINY_PNG) })).json();
    expect(ref).toMatchObject({ textExtracted: true, reading: { status: "read", ocr: "local" } });
    expect(ocrCalls.slice(before)).toEqual([{ type: "image/png", bytes: TINY_PNG.length }]);
    // text files never go to OCR
    await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("a.txt", "text/plain", Buffer.from("hello")) });
    expect(ocrCalls.length).toBe(before + 1);
  });

  it("knowledge from an uploaded PDF keeps page locations; only the uploader can use the attachment", async () => {
    const { app } = await testApp();
    const ref = (
      await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("catalogue.pdf", "application/pdf", makePdf([["Brightleaf catalogue"], ["Model Q-77 costs 31 fictional coins"]])) })
    ).json();
    const doc = await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: { attachmentId: ref.id }, headers: { "x-chatbot-user": "alice" } });
    expect(doc.statusCode).toBe(201);
    expect(doc.json()).toMatchObject({ title: "catalogue.pdf", visibility: "private" });
    const hits = (await app.inject({ method: "POST", url: "/v1/projects/demo/search", payload: { query: "Q-77 price coins" }, headers: { "x-chatbot-user": "alice" } })).json().results;
    expect(hits[0]).toMatchObject({ title: "catalogue.pdf", location: { page: 2 } });
    // bob cannot turn alice's upload into his document
    const bob = await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: { attachmentId: ref.id }, headers: { "x-chatbot-user": "bob" } });
    expect(bob.statusCode).toBe(404);
    // not both, and not a non-id
    expect((await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: { attachmentId: ref.id, text: "x", title: "t" }, headers: { "x-chatbot-user": "alice" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: { attachmentId: "../etc" }, headers: { "x-chatbot-user": "alice" } })).statusCode).toBe(400);
  });

  it("an unreadable attachment cannot become knowledge", async () => {
    const { app } = await testApp();
    const ref = (await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("photo.png", "image/png", TINY_PNG) })).json();
    const res = await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: { attachmentId: ref.id }, headers: { "x-chatbot-user": "alice" } });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: { code: "attachment_not_readable" } });
  });
});

// ------------------------------------------------------------------------------------------ storage round trip
const BASE_URL = process.env.TEST_DATABASE_URL;
let pgUrl: string | undefined;
const pools: pg.Pool[] = [];
beforeAll(async () => {
  if (!BASE_URL) return;
  const name = "chatbot_files_test";
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(BASE_URL);
  u.pathname = `/${name}`;
  pgUrl = u.toString();
  await migrate(pgUrl, () => {});
}, 60_000);
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});
const STORES: [string, () => Storage][] = [["memory", () => createMemoryStorage()]];
if (BASE_URL) {
  STORES.push([
    "postgres",
    () => {
      const { storage, pool } = createPostgresStorage(pgUrl!);
      pools.push(pool);
      return storage;
    },
  ]);
}

describe.each(STORES)("reading status is stored and returned with messages (%s)", (_name, make) => {
  it("a sent message lists its files with their reading; knowledge from a PDF keeps pages", async () => {
    const { app } = await testApp({ storage: make() });
    const pdf = (await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("guide.pdf", "application/pdf", makePdf([["Guide"], ["Descale monthly"]])) })).json();
    const png = (await app.inject({ method: "POST", url: "/v1/projects/demo/attachments", ...upload("photo.png", "image/png", TINY_PNG) })).json();
    const r = await streamChat(app, "demo", { message: "Read these", attachmentIds: [pdf.id, png.id] }, { "x-chatbot-user": "alice" });
    const cid = (r.events.find((e) => (e.data as { conversationId?: string })?.conversationId)?.data as { conversationId: string }).conversationId;
    const msgs = (await app.inject({ url: `/v1/projects/demo/conversations/${cid}/messages`, headers: { "x-chatbot-user": "alice" } })).json().messages;
    const sent = msgs.find((m: { role: string }) => m.role === "user");
    expect(sent.attachments).toEqual([
      expect.objectContaining({ name: "guide.pdf", textExtracted: true, reading: expect.objectContaining({ status: "read", pages: 2 }) }),
      expect.objectContaining({ name: "photo.png", textExtracted: false, reading: { status: "not_read", reason: "ocr_not_configured", format: "image" } }),
    ]);
    const doc = await app.inject({ method: "POST", url: "/v1/projects/demo/documents", payload: { attachmentId: pdf.id, title: "Kettle guide" }, headers: { "x-chatbot-user": "alice" } });
    expect(doc.statusCode).toBe(201);
    const hits = (await app.inject({ method: "POST", url: "/v1/projects/demo/search", payload: { query: "descale monthly" }, headers: { "x-chatbot-user": "alice" } })).json().results;
    expect(hits[0]).toMatchObject({ title: "Kettle guide", location: { page: 2 } });
  });
});
