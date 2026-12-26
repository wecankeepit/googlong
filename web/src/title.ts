/**
 * Which title a card shows, and whether to say where it came from.
 *
 * The published title stays the citation form and the link's hover text. What the reader sees is
 * their own language, because a row reading "Deploy Qwen3.5-4B Easy Build – Българска Федерация
 * Бадминтон" hides the part that says whose site it is behind an alphabet they may not read.
 *
 * The language NAME is resolved here rather than by the model: `Intl.DisplayNames` already knows
 * "bg" is "Bulgarian" in English and "búlgaro" in Spanish, so the parenthetical is localised for
 * free and costs no tokens.
 */
export interface TitleView {
  /** What the link should read. */
  text: string;
  /** The title as published — the anchor's `title` attribute, and the citation form. */
  original: string;
  /** "from Bulgarian", or "" when nothing was translated or the language is unknown. */
  note: string;
  /**
   * What the anchor's `title` attribute should carry, or "" for none.
   *
   * Set whenever the link no longer reads what the card would otherwise have shown — which is
   * not the same as "a translation happened". A title the model merely tidied, dropping a site
   * name a CMS appended, changes the text without translating anything, and the string it
   * replaced still has to be reachable.
   */
  hover: string;
}

/**
 * The language's name in the reader's own language, or the raw tag when it cannot be named.
 *
 * "und" is the model's "I could not tell" and never becomes a name: claiming a title came "from
 * Undetermined" is worse than saying nothing. Every call is guarded, because `Intl.DisplayNames`
 * throws on a malformed tag rather than returning undefined.
 */
export function languageName(tag: string, uiLang: string): string {
  const t = (tag ?? "").trim();
  if (!t || t.toLowerCase() === "und") return "";
  try {
    const name = new Intl.DisplayNames([uiLang || "en"], { type: "language" }).of(t);
    // `of` returns the input unchanged when it knows no name for it, which is the fallback we
    // want anyway: better a tag the reader can look up than a claim we cannot make.
    return name || t;
  } catch {
    return t;
  }
}

/** Two tags name the same language when their primary subtags match: "en" and "en-US" do. */
export function sameLanguage(a: string, b: string): boolean {
  const base = (x: string) => (x ?? "").trim().toLowerCase().split(/[-_]/)[0];
  const x = base(a);
  return x !== "" && x === base(b);
}

/**
 * What the link reads, and whether to say where it came from.
 *
 * **Whether a translation happened is a fact about the model's own two titles, not about the
 * string the card was already showing.** Those differ for reasons that have nothing to do with
 * language: for the hit that prompted this work the model read the title off the page as "Deploy
 * Qwen3.5-4B Easy Build", correctly dropping the site name a CMS had appended, while the card was
 * showing marginalia's raw "… – Българска Федерация Бадминтон". Comparing the translation against
 * what was on screen made that look like a translation and labelled an English title
 * "(from English)".
 *
 * So the text and the note are decided separately: show the better string whenever there is one,
 * but claim a translation only when the model actually made one, and never name the reader's own
 * language as a source.
 */
export function titleView(
  shown: string,
  page: { title?: string; titleLang?: string; titleTranslated?: string } | null | undefined,
  uiLang: string
): TitleView {
  const published = (page?.title ?? "").trim();
  const translated = (page?.titleTranslated ?? "").trim();
  if (!translated) return { text: shown, original: shown, note: "", hover: "" };

  const text = translated === shown.trim() ? shown : translated;
  // Hover follows the text, not the note: the replaced string must stay reachable whether it was
  // translated away or merely tidied away.
  const hover = text === shown ? "" : shown;
  const didTranslate = published !== "" && translated !== published;
  if (!didTranslate || sameLanguage(page?.titleLang ?? "", uiLang)) {
    return { text, original: shown, note: "", hover };
  }
  const name = languageName(page?.titleLang ?? "", uiLang);
  return { text, original: shown, note: name ? `from ${name}` : "", hover };
}

/**
 * How many word-like pieces a string has, by segmentation rather than by counting spaces.
 *
 * The same tool the server uses to count words, for the same reason: "does it contain a space"
 * is a fact about English typography, not about language. Chinese and Japanese titles contain
 * no spaces at all and are not thereby one word.
 */
const SEGMENTER =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

export function wordLikeCount(s: string): number {
  const t = (s ?? "").trim();
  if (!t) return 0;
  if (!SEGMENTER) return t.split(/\s+/).filter(Boolean).length;
  let n = 0;
  for (const seg of SEGMENTER.segment(t)) if (seg.isWordLike) n++;
  return n;
}

/**
 * Exa often hands back a filename or the raw URL as the title of a PDF; when it does, the card
 * prefers the title the model read off the page itself.
 *
 * This used to reject any title with no space in it, which is true of essentially every Chinese
 * and Japanese title — so those were called junk for a reason that had nothing to do with them.
 * The damage was muted, because the substituted title is usually the better one anyway, but it
 * fired for the wrong reason and did nothing at all when enrichment was off.
 */
export function isJunkTitle(title: string, url: string): boolean {
  const t = (title ?? "").trim();
  if (t === url || t.length < 4 || /\.(pdf|html?|php|aspx?)$/i.test(t)) return true;
  // One word-like piece is a filename or a bare slug; a real title has more, in any script.
  if (wordLikeCount(t) < 2) return true;
  // Mostly digits and punctuation, e.g. the PLOS filename "pone.0071004 1..10".
  const letters = (t.match(/\p{L}/gu) ?? []).length;
  return letters / t.length < 0.5;
}
