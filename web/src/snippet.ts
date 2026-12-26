/**
 * The most of a source's own snippet a card will print.
 *
 * Tapesearch hands back the whole episode description — a couple of hundred words of sponsor
 * reads, Patreon tiers and social links — and a card that prints it in full buries every result
 * under it. This is a display cap, not a summary: it exists for the cases where no summary was
 * written, and it says so with an ellipsis.
 *
 * Capped by characters as well as by words, because a whitespace split counts a Chinese
 * paragraph as one word and would cap nothing at all.
 */
const SNIPPET_WORDS = 50;
const SNIPPET_CHARS = 400;
export function clampSnippet(text: string): string {
  const t = (text ?? "").trim();
  const words = t.split(/\s+/);
  const byWord = words.length > SNIPPET_WORDS ? words.slice(0, SNIPPET_WORDS).join(" ") : t;
  const clamped = byWord.length > SNIPPET_CHARS ? byWord.slice(0, SNIPPET_CHARS).trimEnd() : byWord;
  return clamped === t ? t : `${clamped}…`;
}

