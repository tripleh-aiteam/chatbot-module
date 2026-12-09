/**
 * Text from Office Open XML files (DOCX, XLSX, PPTX), written for retrieval, not for layout.
 *
 * XML is read with narrow patterns, never with a parser that expands entities or follows DTDs: only the five
 * predefined entities and numeric character references are decoded. Nothing in the file is executed.
 *
 * - DOCX: paragraphs; Heading 1–6 and Title styles become Markdown headings (so passages know their section);
 *   tables become Markdown table rows. Headers, footers, comments and footnotes are not read.
 * - XLSX: one "# Sheet: <name>" section per sheet, rows as Markdown table rows. Shared and inline strings, numbers,
 *   booleans and cached formula results are read; date-formatted numbers become YYYY-MM-DD. Formulas are not evaluated.
 * - PPTX: one page per slide (form feed between slides), so citations can name the slide as the page.
 */
import type { Zip } from "./zip.js";

export class OfficeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfficeError";
  }
}

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === "amp") return "&";
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    const code = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

// ------------------------------------------------------------------------------------------------------------- DOCX

export function docxText(zip: Zip): string {
  const xml = zip.text("word/document.xml");
  if (xml === undefined) throw new OfficeError("word/document.xml is missing");
  const out: string[] = [];
  let para = "";
  let style = "";
  let tableDepth = 0;
  let cellParts: string[] = [];
  let row: string[] = [];
  let rowsInTable = 0;
  const TOKEN = /<w:tbl>|<\/w:tbl>|<w:p[\s>]|<\/w:p>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br(?:\s[^>]*)?\/>|<w:pStyle w:val="([^"]+)"\/>|<\/w:tc>|<\/w:tr>/g;
  for (const m of xml.matchAll(TOKEN)) {
    const t = m[0];
    if (t === "<w:tbl>") {
      tableDepth++;
      rowsInTable = 0;
    } else if (t === "</w:tbl>") {
      tableDepth = Math.max(0, tableDepth - 1);
      out.push("");
    } else if (t.startsWith("<w:p")) {
      if (t.startsWith("<w:pStyle")) style = m[2] ?? "";
      else {
        para = "";
        style = "";
      }
    } else if (t === "</w:p>") {
      const text = para.replace(/[ \t]+/g, " ").trim();
      if (tableDepth > 0) {
        if (text) cellParts.push(text);
      } else if (text) {
        const h = /^Heading([1-6])$/i.exec(style) ?? (/^Title$/i.test(style) ? [, "1"] : null);
        out.push(h ? `${"#".repeat(Number(h[1]))} ${text}` : text);
      }
      para = "";
    } else if (t === "</w:tc>") {
      row.push(cell(cellParts.join(" ")));
      cellParts = [];
    } else if (t === "</w:tr>") {
      out.push(`| ${row.join(" | ")} |`);
      if (rowsInTable === 0) out.push(`|${row.map(() => " --- |").join("")}`);
      rowsInTable++;
      row = [];
    } else if (t === "<w:tab/>") {
      para += "\t";
    } else if (t.startsWith("<w:br")) {
      para += "\n";
    } else if (m[1] !== undefined) {
      para += decodeXml(m[1]);
    }
  }
  return tidy(out.join("\n"));
}

// ------------------------------------------------------------------------------------------------------------- XLSX

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

function dateStyles(zip: Zip): Set<number> {
  const xml = zip.text("xl/styles.xml");
  const dates = new Set<number>();
  if (!xml) return dates;
  const custom = new Map<number, string>();
  for (const m of xml.matchAll(/<numFmt\s[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)) custom.set(Number(m[1]), decodeXml(m[2]));
  const xfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? "";
  let i = 0;
  for (const m of xfs.matchAll(/<xf\s[^>]*?numFmtId="(\d+)"[^>]*?\/?>/g)) {
    const id = Number(m[1]);
    const code = custom.get(id);
    // a custom format is a date when it has d or y outside quoted text and brackets (for example "yyyy-mm-dd")
    if (BUILTIN_DATE_FORMATS.has(id) || (code !== undefined && /[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]/g, "")))) dates.add(i);
    i++;
  }
  return dates;
}

function excelDate(serial: number): string | undefined {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2_958_465) return undefined;
  const days = serial > 60 ? serial - 1 : serial; // Excel's 1900 leap-year bug
  const ms = Date.UTC(1899, 11, 31) + Math.floor(days) * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function xlsxText(zip: Zip, maxChars = Infinity): string {
  const workbook = zip.text("xl/workbook.xml");
  if (workbook === undefined) throw new OfficeError("xl/workbook.xml is missing");
  const rels = zip.text("xl/_rels/workbook.xml.rels") ?? "";
  const targets = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\s[^>]*>/g)) {
    const id = /\sId="([^"]+)"/.exec(m[0])?.[1];
    const target = /\sTarget="([^"]+)"/.exec(m[0])?.[1];
    if (id && target) targets.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  const shared: string[] = [];
  const sst = zip.text("xl/sharedStrings.xml");
  if (sst) {
    for (const si of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push([...si[1].matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => decodeXml(t[1])).join(""));
    }
  }
  const dates = dateStyles(zip);
  const parts: string[] = [];
  let length = 0;
  for (const s of workbook.matchAll(/<sheet\s[^>]*\/?>/g)) {
    const name = decodeXml(/\sname="([^"]*)"/.exec(s[0])?.[1] ?? "Sheet");
    const rid = /\sr:id="([^"]+)"/.exec(s[0])?.[1];
    const path = rid ? targets.get(rid) : undefined;
    const xml = path ? zip.text(path) : undefined;
    if (!xml) continue;
    const lines: string[] = [`# Sheet: ${name}`, ""];
    let width = 0;
    let first = true;
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const values: string[] = [];
      let next = 0;
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const body = c[2] ?? "";
        const ref = /\sr="([A-Z]+\d+)"/.exec(attrs)?.[1];
        const col = ref ? columnIndex(ref) : next;
        next = col + 1;
        const type = /\st="([^"]+)"/.exec(attrs)?.[1];
        const styleIdx = Number(/\ss="(\d+)"/.exec(attrs)?.[1] ?? -1);
        const v = /<v>([^<]*)<\/v>/.exec(body)?.[1];
        let value = "";
        if (type === "s") value = shared[Number(v)] ?? "";
        else if (type === "inlineStr") value = [...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => decodeXml(t[1])).join("");
        else if (type === "b") value = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
        else if (type === "str" || type === "e") value = decodeXml(v ?? "");
        else if (v !== undefined) value = dates.has(styleIdx) ? (excelDate(Number(v)) ?? v) : v;
        if (col > 16_383) continue;
        while (values.length < col) values.push("");
        values[col] = cell(value);
      }
      while (values.length && !values[values.length - 1]) values.pop();
      if (!values.length) continue;
      width = Math.max(width, values.length);
      lines.push(`| ${values.join(" | ")} |`);
      if (first) {
        lines.push(`|${values.map(() => " --- |").join("")}`);
        first = false;
      }
      length += lines[lines.length - 1].length;
      if (length > maxChars) break;
    }
    if (width > 0) parts.push(lines.join("\n"));
    if (length > maxChars) break;
  }
  return tidy(parts.join("\n\n"));
}

// ------------------------------------------------------------------------------------------------------------- PPTX

export function pptxText(zip: Zip): string {
  const slides = zip
    .names()
    .map((n) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(n))
    .filter((m): m is RegExpExecArray => !!m)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  if (!slides.length && !zip.has("ppt/presentation.xml")) throw new OfficeError("ppt/presentation.xml is missing");
  const pages = slides.map((m) => {
    const xml = zip.text(m[0]) ?? "";
    const paras: string[] = [];
    for (const p of xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)) {
      const text = [...p[1].matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((t) => decodeXml(t[1])).join("").trim();
      if (text) paras.push(text);
    }
    return paras.join("\n");
  });
  return pages.map((p) => tidy(p)).join("\f");
}

function tidy(s: string): string {
  return s
    .replace(/\u0000/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
