/**
 * Safe Markdown for chat answers.
 *
 * - Parsed into a small tree and rendered with React elements only: no innerHTML, so generated HTML or script is shown
 *   as text and never runs.
 * - Links: only http(s) and mailto open (new tab, noopener, noreferrer). Other schemes (javascript:, data:, file:,
 *   relative paths) are shown as plain text.
 * - External images are BLOCKED by default: a labelled placeholder shows the alt text and the address. A host can allow
 *   specific images with `allowImage`.
 * - Streaming-friendly: an unclosed code fence is shown as a code block while the answer is still being written.
 *
 * Supported: paragraphs (single line breaks kept), headings, emphasis, strong, strikethrough, inline code, fenced code
 * blocks with a language label, block quotes, ordered/unordered (nested) lists, task boxes as text, GitHub tables
 * with alignment, horizontal rules, links, autolinks and backslash escapes.
 */
import { Fragment, type ReactNode } from "react";

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "em" | "strong" | "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] }
  | { t: "image"; src: string; alt: string }
  /** Citation marker "[1]" or "[1, 2]" (2.5). */
  | { t: "cite"; n: number[] }
  | { t: "br" };

export type Align = "left" | "center" | "right" | null;

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  | { t: "code"; lang: string; v: string; open: boolean }
  | { t: "quote"; c: Block[] }
  | { t: "list"; ordered: boolean; start: number; items: Block[][] }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "hr" };

const MAX_DEPTH = 8;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}((?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const TABLE_SEP = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/;

/** Parse Markdown text into blocks. Never throws; unknown syntax stays text. */
export function parseMarkdown(text: string, depth = 0): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  const isBlank = (l: string) => /^\s*$/.test(l);
  const startsBlock = (l: string, next?: string) =>
    FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || LIST.test(l) || (l.includes("|") && next !== undefined && TABLE_SEP.test(next) && next.includes("-"));

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    // fenced code
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      let open = true;
      while (i < lines.length) {
        if (new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(lines[i])) {
          open = false;
          i++;
          break;
        }
        body.push(lines[i]);
        i++;
      }
      out.push({ t: "code", lang: fence[2].slice(0, 30), v: body.join("\n"), open });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: "h", level: h[1].length, c: parseInline(h[2] ?? "") });
      i++;
      continue;
    }
    if (HR.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !isBlank(lines[i]) && (QUOTE.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) {
        const q = QUOTE.exec(lines[i]);
        body.push(q ? q[1] : lines[i]);
        i++;
      }
      out.push(depth >= MAX_DEPTH ? { t: "p", c: parseInline(body.join("\n")) } : { t: "quote", c: parseMarkdown(body.join("\n"), depth + 1) });
      continue;
    }
    // table: a header row followed by a separator row
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c): Align => {
        const s = c.trim();
        return s.startsWith(":") && s.endsWith(":") ? "center" : s.endsWith(":") ? "right" : s.startsWith(":") ? "left" : null;
      });
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
        const cells = splitRow(lines[i]);
        rows.push(head.map((_, k) => parseInline(cells[k] ?? "")));
        i++;
      }
      out.push({ t: "table", align: head.map((_, k) => align[k] ?? null), head: head.map((c) => parseInline(c)), rows });
      continue;
    }
    const li = LIST.exec(line);
    if (li) {
      const baseIndent = li[1].length;
      const ordered = /\d/.test(li[2]);
      const start = ordered ? parseInt(li[2], 10) : 1;
      const items: string[][] = [];
      while (i < lines.length) {
        const l = lines[i];
        const m = LIST.exec(l);
        if (m && m[1].length <= baseIndent + 1 && /\d/.test(m[2]) === ordered) {
          items.push([m[3]]);
          i++;
          continue;
        }
        if (isBlank(l)) {
          // a blank line ends the list unless the next line continues it (indented or another item)
          const next = lines[i + 1];
          if (next !== undefined && (/^ {2,}\S/.test(next) || (LIST.exec(next)?.[1].length ?? 99) <= baseIndent + 1)) {
            items[items.length - 1].push("");
            i++;
            continue;
          }
          break;
        }
        if (/^\s+\S/.test(l) || !startsBlock(l, lines[i + 1])) {
          // continuation (indented: nested content; otherwise a lazy paragraph line)
          items[items.length - 1].push(l.replace(new RegExp(`^ {0,${baseIndent + (ordered ? 4 : 2)}}`), ""));
          i++;
          continue;
        }
        break;
      }
      out.push({
        t: "list",
        ordered,
        start,
        items: items.map((it) => (depth >= MAX_DEPTH ? [{ t: "p", c: parseInline(it.join("\n")) } as Block] : parseMarkdown(it.join("\n"), depth + 1))),
      });
      continue;
    }
    // paragraph
    const body: string[] = [];
    while (i < lines.length && !isBlank(lines[i]) && (body.length === 0 || !startsBlock(lines[i], lines[i + 1]))) {
      body.push(lines[i]);
      i++;
    }
    out.push({ t: "p", c: parseInline(body.join("\n")) });
  }
  return out;
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === "\\" && s[k + 1] === "|") {
      cur += "|";
      k++;
    } else if (ch === "`") {
      inCode = !inCode;
      cur += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells.slice(0, 30);
}

const ESCAPABLE = "\\`*_{}[]()#+-.!|~<>";

/** Inline syntax. Anything not recognized stays literal text. */
export function parseInline(text: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ t: "text", v: buf });
    buf = "";
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const rest = text.slice(i);
    if (ch === "\\" && i + 1 < text.length && ESCAPABLE.includes(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "\n") {
      flush();
      out.push({ t: "br" });
      i++;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(rest)![0];
      const end = text.indexOf(run, i + run.length);
      if (end > 0) {
        flush();
        let code = text.slice(i + run.length, end).replace(/\n/g, " ");
        if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
        out.push({ t: "code", v: code });
        i = end + run.length;
        continue;
      }
      buf += run;
      i += run.length;
      continue;
    }
    if (depth < MAX_DEPTH) {
      // image ![alt](url) and link [text](url "title")
      const img = ch === "!" && text[i + 1] === "[" ? bracket(text, i + 1) : null;
      if (img) {
        flush();
        out.push({ t: "image", src: img.url, alt: img.label });
        i = img.end;
        continue;
      }
      const cite = ch === "[" && !/[\p{L}\p{N}_]$/u.test(buf) ? /^\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/.exec(rest) : null;
      if (cite) {
        flush();
        out.push({ t: "cite", n: cite[1].split(",").map((x) => Number(x.trim())) });
        i += cite[0].length;
        continue;
      }
      const link = ch === "[" ? bracket(text, i) : null;
      if (link) {
        flush();
        const children = parseInline(link.label, depth + 1);
        if (safeHref(link.url)) out.push({ t: "link", href: link.url, c: children });
        else out.push(...children, { t: "text", v: ` (${link.url})` });
        i = link.end;
        continue;
      }
      const auto = ch === "<" ? /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest) : null;
      if (auto) {
        flush();
        out.push({ t: "link", href: auto[1], c: [{ t: "text", v: auto[1] }] });
        i += auto[0].length;
        continue;
      }
      const bare = (ch === "h" || ch === "H") && /[\s(]$|^$/.test(text.slice(Math.max(0, i - 1), i)) ? /^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/i.exec(rest) : null;
      if (bare) {
        flush();
        out.push({ t: "link", href: bare[0], c: [{ t: "text", v: bare[0] }] });
        i += bare[0].length;
        continue;
      }
      const emph = delimited(text, i, depth);
      if (emph) {
        flush();
        out.push(emph.node);
        i = emph.end;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/** [label](url "title") starting at `at` (the "["). */
function bracket(text: string, at: number): { label: string; url: string; end: number } | null {
  let level = 0;
  let k = at;
  for (; k < text.length; k++) {
    if (text[k] === "\\") {
      k++;
      continue;
    }
    if (text[k] === "[") level++;
    else if (text[k] === "]" && --level === 0) break;
  }
  if (k >= text.length || text[k + 1] !== "(") return null;
  const m = /^\(\s*<?([^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"]*")?\s*\)/.exec(text.slice(k + 1));
  if (!m) return null;
  return { label: text.slice(at + 1, k), url: m[1], end: k + 1 + m[0].length };
}

function delimited(text: string, i: number, depth: number): { node: Inline; end: number } | null {
  for (const [mark, t] of [
    ["**", "strong"],
    ["__", "strong"],
    ["~~", "del"],
    ["*", "em"],
    ["_", "em"],
  ] as const) {
    if (!text.startsWith(mark, i)) continue;
    const after = text[i + mark.length];
    if (after === undefined || /\s/.test(after)) continue;
    // underscores inside words (snake_case) are not emphasis
    if (mark[0] === "_" && i > 0 && /[\p{L}\p{N}]/u.test(text[i - 1])) continue;
    let k = i + mark.length;
    while ((k = text.indexOf(mark, k)) > 0) {
      const before = text[k - 1];
      const next = text[k + mark.length];
      const closes = !/\s/.test(before) && !(mark[0] === "_" && next !== undefined && /[\p{L}\p{N}]/u.test(next)) && !(mark.length === 1 && next === mark);
      if (closes && k > i + mark.length) {
        return { node: { t, c: parseInline(text.slice(i + mark.length, k), depth + 1) }, end: k + mark.length };
      }
      k += mark.length;
    }
  }
  return null;
}

/** Only these open as links. Everything else is shown as text. */
export function safeHref(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:";
  } catch {
    return false;
  }
}

/** Plain text of a block list (for copy-as-text and accessible labels). */
export function plainText(blocks: Block[]): string {
  const inl = (c: Inline[]): string => c.map((n) => (n.t === "text" || n.t === "code" ? n.v : n.t === "br" ? "\n" : n.t === "image" ? n.alt : n.t === "cite" ? `[${n.n.join(", ")}]` : inl(n.c))).join("");
  return blocks
    .map((b) => {
      switch (b.t) {
        case "p":
        case "h":
          return inl(b.c);
        case "code":
          return b.v;
        case "quote":
          return plainText(b.c);
        case "list":
          return b.items.map((it, k) => `${b.ordered ? `${b.start + k}.` : "-"} ${plainText(it)}`).join("\n");
        case "table":
          return [b.head, ...b.rows].map((r) => r.map(inl).join("\t")).join("\n");
        case "hr":
          return "---";
      }
    })
    .join("\n\n");
}

export interface MarkdownProps {
  text: string;
  /** Return true to show an image from this address. Default: never (external images stay blocked). */
  allowImage?: (src: string) => boolean;
  /** Replace how code blocks look (the copy button is part of the default). */
  renderCode?: (block: { lang: string; code: string; open: boolean }) => ReactNode;
  /**
   * Sources given with this answer (2.5): "[n]" markers become citation marks. A number with no matching source is
   * shown as unverified. Without this prop, markers stay plain text.
   */
  citations?: { index: number; title: string }[];
  /** Text for the default code block and blocked images. */
  labels?: { imageBlocked: string; code: string; unknownSource?: string };
}

/** Render Markdown safely (see the file comment). */
export function Markdown({ text, allowImage, renderCode, citations, labels = { imageBlocked: "External image not loaded", code: "code", unknownSource: "No source with this number was given" } }: MarkdownProps) {
  const blocks = parseMarkdown(text);
  return <div className="thcb-md">{blocks.map((b, k) => renderBlock(b, k, { allowImage, renderCode, labels, citations }))}</div>;
}

type Ctx = Required<Pick<MarkdownProps, "labels">> & Pick<MarkdownProps, "allowImage" | "renderCode" | "citations">;

function renderBlock(b: Block, key: number, ctx: Ctx): ReactNode {
  switch (b.t) {
    case "p":
      return <p key={key}>{renderInline(b.c, ctx)}</p>;
    case "h": {
      // headings inside an answer are shown at a modest size and are not page landmarks
      const Tag = (["h3", "h4", "h5", "h6", "h6", "h6"] as const)[b.level - 1];
      return (
        <Tag key={key} className={`thcb-h thcb-h${b.level}`}>
          {renderInline(b.c, ctx)}
        </Tag>
      );
    }
    case "code":
      return <Fragment key={key}>{ctx.renderCode ? ctx.renderCode({ lang: b.lang, code: b.v, open: b.open }) : <pre className="thcb-pre"><code>{b.v}</code></pre>}</Fragment>;
    case "quote":
      return <blockquote key={key}>{b.c.map((c, k) => renderBlock(c, k, ctx))}</blockquote>;
    case "list": {
      const items = b.items.map((it, k) => <li key={k}>{it.map((c, j) => (c.t === "p" && j === 0 ? <Fragment key={j}>{renderInline(c.c, ctx)}</Fragment> : renderBlock(c, j, ctx)))}</li>);
      return b.ordered ? (
        <ol key={key} start={b.start === 1 ? undefined : b.start}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case "table":
      return (
        <div key={key} className="thcb-table-wrap" tabIndex={0} role="region" aria-label="table">
          <table className="thcb-table">
            <thead>
              <tr>
                {b.head.map((c, k) => (
                  <th key={k} scope="col" style={b.align[k] ? { textAlign: b.align[k]! } : undefined}>
                    {renderInline(c, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, j) => (
                <tr key={j}>
                  {r.map((c, k) => (
                    <td key={k} style={b.align[k] ? { textAlign: b.align[k]! } : undefined}>
                      {renderInline(c, ctx)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "hr":
      return <hr key={key} />;
  }
}

function renderInline(nodes: Inline[], ctx: Ctx): ReactNode[] {
  return nodes.map((n, k) => {
    switch (n.t) {
      case "text":
        return <Fragment key={k}>{n.v}</Fragment>;
      case "br":
        return <br key={k} />;
      case "cite": {
        if (!ctx.citations) return <Fragment key={k}>[{n.n.join(", ")}]</Fragment>;
        return (
          <Fragment key={k}>
            {n.n.map((num, j) => {
              const source = ctx.citations!.find((c) => c.index === num);
              return (
                <sup
                  key={j}
                  className={source ? "thcb-cite" : "thcb-cite thcb-cite-unknown"}
                  data-testid="chatbot-cite"
                  data-index={num}
                  data-known={source ? "true" : "false"}
                  title={source ? source.title : ctx.labels.unknownSource ?? "No source with this number was given"}
                >
                  [{num}
                  {source ? "" : "?"}]
                </sup>
              );
            })}
          </Fragment>
        );
      }
      case "code":
        return (
          <code key={k} className="thcb-code">
            {n.v}
          </code>
        );
      case "em":
        return <em key={k}>{renderInline(n.c, ctx)}</em>;
      case "strong":
        return <strong key={k}>{renderInline(n.c, ctx)}</strong>;
      case "del":
        return <del key={k}>{renderInline(n.c, ctx)}</del>;
      case "link":
        return (
          <a key={k} href={n.href} target="_blank" rel="noopener noreferrer nofollow">
            {renderInline(n.c, ctx)}
          </a>
        );
      case "image":
        return safeHref(n.src) && !n.src.startsWith("mailto:") && ctx.allowImage?.(n.src) === true ? (
          <img key={k} src={n.src} alt={n.alt} loading="lazy" referrerPolicy="no-referrer" style={{ maxWidth: "100%" }} />
        ) : (
          <span key={k} className="thcb-img-blocked" data-testid="chatbot-image-blocked" title={n.src}>
            🖼 {n.alt || ctx.labels.imageBlocked} <small>({ctx.labels.imageBlocked}: {n.src})</small>
          </span>
        );
    }
  });
}
