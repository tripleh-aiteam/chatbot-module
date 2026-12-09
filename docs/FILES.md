# Reading files (2.6)

How the reference server turns uploaded files into text for the model and for knowledge. Covers what is read, what is
refused, the limits and the OCR hook.

## 1. What is read

| Type | Content type | How | Locations |
|---|---|---|---|
| Text, Markdown, CSV, JSON | `text/plain`, `text/markdown`, `text/csv`, `application/json` | UTF-8 | — |
| HTML | `text/html` | Scripts and styles dropped, tags removed, entities decoded | — |
| PDF | `application/pdf` | [unpdf](https://github.com/unjs/unpdf) (PDF.js) in a worker thread | page |
| Word | `…wordprocessingml.document` (DOCX) | Paragraphs; Heading 1–6 and Title become Markdown headings; tables become rows | section (heading) |
| Excel | `…spreadsheetml.sheet` (XLSX) | One `# Sheet: <name>` per sheet; rows as Markdown table rows | section (sheet) |
| PowerPoint | `…presentationml.presentation` (PPTX) | One page per slide | page (= slide) |
| Images | `image/png`, `image/jpeg`, `image/webp` | Only through a configured OCR service (§5) | — |

Not read:
- Legacy `.doc`, `.xls` and `.ppt`.
- Headers, footers, comments and footnotes of Word files.
- Scanned PDFs: this module does not OCR PDF pages.

Excel details:
- Formulas are not calculated. A formula's last saved result is read; a formula with no saved result (for example a
  file written by a script that never opened in Excel) reads as empty.
- Numbers in date formats become `YYYY-MM-DD`. Other number formats (currency, percent) show the raw number.

## 2. What every upload reports

Each `AttachmentRef` now carries `reading`:

```jsonc
{ "status": "read" | "not_read" | "failed",
  "reason": "no_text" | "ocr_not_configured" | "unsupported_type" | "unsupported_format"
          | "encrypted" | "corrupt" | "too_large" | "timeout" | "ocr_failed",
  "format": "pdf", "pages": 12, "pagesRead": 12, "chars": 18450, "truncated": false, "ocr": "local" }
```

- `read`: text is available. `truncated: true` means only the first part is used (character or page limit).
- `not_read`: there was nothing to read, or no reader. Examples: a scanned PDF (`no_text`) or an image without OCR
  (`ocr_not_configured`).
- `failed`: the file could not be read, for example because it is password-protected or damaged.

How each side uses it:
- **The chat panel** shows the status on each attachment chip, in English or Korean.
- **The model** sees the file's name with its page count and whether only part was read. Page breaks appear as
  `[page n]` lines.
- **Files the model could not read** are named to the model as attached but not readable.
- **Files uploaded before 2.6** have no `reading` field.

## 3. What is refused (415 `type_mismatch`)

The first bytes must match the type the browser claimed:

| Claimed | Must start like |
|---|---|
| PDF | `%PDF-` within the first 1 KiB |
| DOCX, XLSX, PPTX | a ZIP file |
| PNG, JPEG, WebP, GIF | its image signature |
| text types | no NUL byte in the first 8 KiB; not a ZIP or PDF |

A refused file is not stored. The declared-type allowlist (`attachments.allowedTypes`) and the size limit
(`CHATBOT_MAX_ATTACHMENT_MB`, default 10) still apply first.

## 4. Limits and safety

| Limit | Default | Setting |
|---|---|---|
| Characters of one attachment given to the model | 20,000 | `attachments.maxChars` (1,000–200,000) |
| Characters of a document made from a file | 200,000 | fixed (same as text documents) |
| PDF pages read | 300 | `attachments.pdf.maxPages` (1–2,000) |
| PDF reading time | 20 s | `attachments.pdf.timeoutMs` (1–120 s) |
| PDF worker heap | 256 MiB | fixed |
| PDFs parsed at once (per process) | 2 | fixed; others wait |
| ZIP entries | 5,000 | fixed |
| One ZIP entry, inflated | 32 MiB | fixed |
| All ZIP entries read, inflated | 96 MiB | fixed |

Safety measures:
- **PDF:**
  - PDF.js runs in a worker thread with `isEvalSupported: false`, so it never compiles code from a file.
  - Past the deadline or the heap limit, the worker is terminated and the upload reports `timeout` or `too_large`.
  - The chat server's own thread is never blocked by a PDF.
  - Messages PDF.js prints are dropped, because they could contain file text.
- **ZIP (Office files):**
  - Read by a small built-in reader.
  - Inflating stops at the limits above, which defeats ZIP bombs.
  - Encrypted entries and ZIP64 are refused.
- **XML:**
  - Read with narrow patterns. DTDs and entity declarations are ignored, never expanded.
  - Only the five predefined entities and numeric character references are decoded.
- **Logging:** the server logs the outcome of a read (format, status, reason) but never file text.

## 5. OCR hook (off by default)

The module ships no OCR engine and sends no image anywhere unless the project config says so:

```jsonc
"attachments": {
  "enabled": true,
  "ocr": {
    "kind": "http",
    "url": "http://127.0.0.1:8085/ocr",      // or "env:NAME"
    "location": "local",                     // REQUIRED: "local" or "remote"
    "textPath": "text",                      // where the text is in the JSON answer (default "text")
    "timeoutMs": 30000,
    "types": ["image/png", "image/jpeg", "image/webp"],
    "headers": { "authorization": "env:OCR_TOKEN" }
  }
}
```

- **Request:** `POST <url>`. The body is the image bytes and `content-type` is the image type.
- **Response:** JSON, with the text at `textPath`.
- **`location`** must say whether images stay on this machine or network (`local`) or leave it (`remote`). The module
  cannot verify where a URL really goes, so the setting is the operator's statement. It is recorded on each reading
  (`reading.ocr`) and logged.
- **Before choosing `remote`,** check that the project's data policy allows images to leave.
- **Testing:** the test suite uses a fake local OCR server. The local review page uses the FAKE upstream's `/ocr`,
  which answers every image with the same fictional text. No real OCR engine has been tested with this module.

## 6. Knowledge from a file

`POST /v1/projects/:id/documents` accepts `attachmentId` instead of `text`. The server:
- checks that the caller uploaded that attachment in this project (otherwise `404 attachment_not_found`);
- reads the stored bytes again with the document limit (200,000 characters, all PDF pages up to the page limit);
- refuses an unreadable file (`422 attachment_not_readable`) or a file over the limit (`413 document_too_large`);
- ingests it like text, with the usual permissions (private unless shared), so PDF pages, Word headings and sheet names
  become passage locations. The title defaults to the file name.

Client: `addDocument({ attachmentId, title? })`.

## 7. Checked so far

| Check | Kind |
|---|---|
| `files.test.ts`: ZIP limits, Office readers, PDF pages, encrypted, damaged and timeout, truncation, mismatches, OCR through a fake local HTTP service, API upload → model prompt, knowledge from PDF with page locations, permissions | [mock/adapter] |
| Review `#files` and e2e "files UI" in Chrome: chips show status; mismatch refused; FAKE OCR | [mock/adapter] |
| Files made by real tools (9 Dec 2026): a 2-page PDF printed by Chrome (English and Korean text), a DOCX from python-docx (headings, table, Korean) and an XLSX from openpyxl (dates, booleans, Korean, a formula without a saved result). Everything was read, with the right page or section; the formula cell read as empty, as described in §1. The files are not kept in the repository. | [real-world file check] |

Not checked: large real PDFs (hundreds of pages), PDFs with unusual fonts or CJK text without Unicode mappings, Office
files from other suites (LibreOffice, Google Docs exports), and any real OCR engine.
