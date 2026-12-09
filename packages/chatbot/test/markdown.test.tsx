import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown, parseInline, parseMarkdown, plainText, safeHref } from "../src/react/markdown.js";

const html = (text: string, allowImage?: (s: string) => boolean) => renderToStaticMarkup(<Markdown text={text} allowImage={allowImage} />);

describe("safe Markdown", () => {
  it("renders the common chat formatting", () => {
    const out = html("# Title\n\nSome **bold**, *italic*, ~~gone~~ and `code`.\nNext line.\n\n- one\n- two\n  - nested\n\n3. c\n4. d\n\n> quoted\n\n---");
    expect(out).toContain("<h3 class=\"thcb-h thcb-h1\">Title</h3>");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<em>italic</em>");
    expect(out).toContain("<del>gone</del>");
    expect(out).toContain('<code class="thcb-code">code</code>');
    expect(out).toContain("<br/>Next line.");
    expect(out).toMatch(/<ul><li>one<\/li><li>two<ul><li>nested<\/li><\/ul><\/li><\/ul>/);
    expect(out).toContain('<ol start="3"><li>c</li><li>d</li></ol>');
    expect(out).toContain("<blockquote><p>quoted</p></blockquote>");
    expect(out).toContain("<hr/>");
  });

  it("renders fenced code blocks, also while the fence is still open (streaming)", () => {
    const closed = parseMarkdown("```ts\nconst a = 1 < 2;\n```\nafter");
    expect(closed[0]).toEqual({ t: "code", lang: "ts", v: "const a = 1 < 2;", open: false });
    expect(closed[1]).toMatchObject({ t: "p" });
    const open = parseMarkdown("text\n\n```py\nprint('x')");
    expect(open[1]).toEqual({ t: "code", lang: "py", v: "print('x')", open: true });
    expect(html("```\n<script>alert(1)</script>\n```")).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("renders tables with alignment, escaped pipes and code in cells", () => {
    const blocks = parseMarkdown("| Name | Qty | Note |\n|:---|---:|:-:|\n| a \\| b | 2 | `x|y` |\n| c | 3 |");
    expect(blocks).toHaveLength(1);
    const t = blocks[0] as Extract<(typeof blocks)[0], { t: "table" }>;
    expect(t.align).toEqual(["left", "right", "center"]);
    expect(t.rows).toHaveLength(2);
    expect(plainText(blocks)).toBe("Name\tQty\tNote\na | b\t2\tx|y\nc\t3\t");
    const out = html("| A | B |\n|---|---|\n| 1 | 2 |");
    expect(out).toContain('<th scope="col">A</th>');
    expect(out).toContain("<td>2</td>");
    expect(out).toContain('class="thcb-table-wrap"');
  });

  it("never produces HTML, scripts or event handlers from the text", () => {
    const attacks = [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      '<a href="javascript:alert(1)">x</a>',
      "[click](javascript:alert(1))",
      "[click](JaVaScRiPt:alert(1))",
      "[data](data:text/html;base64,PHNjcmlwdD4=)",
      "[file](file:///etc/passwd)",
      "<iframe src=https://evil.example></iframe>",
      "**<svg onload=alert(1)>**",
      "| <b onmouseover=x> |\n|---|\n| y |",
    ];
    for (const a of attacks) {
      const out = html(a);
      expect(out, a).not.toMatch(/<(script|img|iframe|svg|b )/i);
      expect(out, a).not.toMatch(/href="(javascript|data|file):/i);
      expect(out, a).not.toMatch(/<[^>]* on\w+=/i); // inside a tag; as escaped text it is harmless
    }
    // unsafe link targets are shown as text next to the label
    expect(html("[click](javascript:alert(1))")).toContain("click (javascript:alert(1))");
  });

  it("opens only http(s) and mailto links, in a new tab without referrer", () => {
    expect(safeHref("https://example.com/a")).toBe(true);
    expect(safeHref("mailto:team@example.com")).toBe(true);
    expect(safeHref("/relative")).toBe(false);
    expect(safeHref("javascript:alert(1)")).toBe(false);
    const out = html("See [docs](https://example.com/docs) or https://example.com/x. Or <https://example.com/y>.");
    expect(out).toContain('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer nofollow">docs</a>');
    expect(out).toContain('<a href="https://example.com/x" target="_blank" rel="noopener noreferrer nofollow">https://example.com/x</a>.');
    expect(out).toContain('href="https://example.com/y"');
  });

  it("blocks external images by default; a host can allow specific ones", () => {
    const md = "![chart](https://cdn.example.com/c.png)";
    const blocked = html(md);
    expect(blocked).not.toContain("<img");
    expect(blocked).toContain('data-testid="chatbot-image-blocked"');
    expect(blocked).toContain("https://cdn.example.com/c.png");
    const allowed = html(md, (src) => src.startsWith("https://cdn.example.com/"));
    expect(allowed).toContain('<img src="https://cdn.example.com/c.png" alt="chart" loading="lazy" referrerPolicy="no-referrer"');
    expect(html("![x](javascript:alert(1))", () => true)).not.toContain("<img");
  });

  it("keeps snake_case, escapes, Korean text and citation markers as written", () => {
    expect(plainText(parseMarkdown("use my_var_name and \\*literal\\* [1][2]"))).toBe("use my_var_name and *literal* [1][2]");
    expect(html("한국어 **굵게** 그리고 _기울임_")).toContain("한국어 <strong>굵게</strong> 그리고 <em>기울임</em>");
    expect(parseInline("2 * 3 * 4")).toEqual([{ t: "text", v: "2 * 3 * 4" }]);
  });

  it("survives deeply nested and very long input without throwing", () => {
    const deep = ">".repeat(200) + " x";
    expect(() => html(deep)).not.toThrow();
    const nested = Array.from({ length: 40 }, (_, k) => `${"  ".repeat(k)}- item ${k}`).join("\n");
    expect(() => html(nested)).not.toThrow();
    const long = "word ".repeat(40_000);
    const t0 = Date.now();
    html(long);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(() => html("[".repeat(5_000) + "](x)")).not.toThrow();
  });
});

describe("citation markers (2.5)", () => {
  it("parses [n] and [n, m] as citations, but not links, word-attached brackets or code", () => {
    expect(parseInline("See [1] and [2, 3].")).toEqual([
      { t: "text", v: "See " },
      { t: "cite", n: [1] },
      { t: "text", v: " and " },
      { t: "cite", n: [2, 3] },
      { t: "text", v: "." },
    ]);
    expect(parseInline("arr[1] and `x[2]` and [3](https://example.com)").some((n) => n.t === "cite")).toBe(false);
  });

  it("renders known and unknown numbers differently, and plain text without a source list", () => {
    const out = renderToStaticMarkup(<Markdown text="Fact [1], guess [2]." citations={[{ index: 1, title: "Guide" }]} />);
    expect(out).toContain('<sup class="thcb-cite" data-testid="chatbot-cite" data-index="1" data-known="true" title="Guide">[1]</sup>');
    expect(out).toContain('data-index="2" data-known="false" title="No source with this number was given">[2?]</sup>');
    const plain = html("Fact [1].");
    expect(plain).not.toContain("<sup");
    expect(plain).toContain("Fact [1].");
  });
});
