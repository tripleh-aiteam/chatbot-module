/**
 * Citation markers in an answer, checked against the sources that were actually given to the model (2.5).
 *
 * Markers are "[n]" or lists such as "[1, 2]" / "[1][3]". A Markdown link "[text](url)" is not a marker. A number
 * without a matching source is UNKNOWN: the model invented it, or it refers to a source that was withheld. Clients show
 * unknown markers as unverified and never link them. The check is a pure function of the text and the citation list,
 * so stored, exported and restored answers are checked the same way.
 */
export interface CitationCheck {
  /** Source numbers the answer refers to and that exist, in first-use order. */
  cited: number[];
  /** Numbers the answer refers to that match no source. */
  unknown: number[];
  /** Sources given to the model that the answer never refers to. */
  unused: number[];
}

const MARKER = /(?<![\p{L}\p{N}_])\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/gu;

/** Code is not prose: "[0]" in a code block or inline code is an index, not a citation. */
function withoutCode(text: string): string {
  return text.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, "$1").replace(/`[^`\n]*`/g, "");
}

export function citationMarkers(text: string): number[] {
  const out: number[] = [];
  for (const m of withoutCode(text).matchAll(MARKER)) {
    for (const n of m[1].split(",")) {
      const v = Number(n.trim());
      if (v > 0 && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

export function checkCitations(text: string, citations: { index: number }[] | undefined): CitationCheck {
  const known = new Set((citations ?? []).map((c) => c.index));
  const markers = citationMarkers(text);
  return {
    cited: markers.filter((n) => known.has(n)),
    unknown: markers.filter((n) => !known.has(n)),
    unused: [...known].filter((n) => !markers.includes(n)).sort((a, b) => a - b),
  };
}
