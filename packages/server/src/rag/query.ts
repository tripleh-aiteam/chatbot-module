/**
 * The text used to SEARCH the knowledge base for a turn (2.5). The model still answers the user's own message; only
 * retrieval sees the expanded query.
 *
 * A follow-up such as "How much does it cost?" or "얼마나 걸려요?" says nothing about its subject, so searching with it
 * alone finds unrelated passages. When the new message is short or refers back ("it", "that", "그거", "그럼"), the
 * previous user message is put in front of it. The rule is deliberately simple and deterministic; its effect is
 * measured by the follow-up questions of the evaluation set (eval/rag).
 */
const REFERS_BACK = /\b(it|its|that|this|those|these|they|them|there|then|same|one|ones|and|also|what about|how about)\b|그거|그것|이거|이것|저거|거기|그럼|그러면|그건|이건|그때|그리고|는요|은요/iu;
const SHORT_WORDS = 5;

export function retrievalQuery(message: string, previousUserMessage?: string): string {
  const text = message.trim();
  if (!previousUserMessage?.trim()) return text;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words <= SHORT_WORDS || REFERS_BACK.test(text)) return `${previousUserMessage.trim()}\n${text}`;
  return text;
}

/**
 * Words that say nothing about the subject. Keyword search ignores them, so "How long is the warranty on a kettle?"
 * is matched on "long", "warranty" and "kettle" rather than on "is", "the" and "on". (Korean particles are attached to
 * their word and need no list.) When a query has nothing else, all its words are kept.
 */
const STOPWORDS = new Set(
  (
    "a an the and or but if then than so of in on at to for from by with about as into over under is are was were be been being am do does did " +
    "have has had can could should would will shall may might must i me my we our you your he she it its they them their this that these those " +
    "what which who whom whose when where why how there here not no yes please tell show give let get any some all each"
  ).split(" "),
);

/** Lower-cased words of a query for keyword search, without stop words (at most 12, unique). */
export function keywordTerms(query: string): string[] {
  const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1))];
  const content = words.filter((w) => !STOPWORDS.has(w));
  return (content.length ? content : words).slice(0, 12);
}
