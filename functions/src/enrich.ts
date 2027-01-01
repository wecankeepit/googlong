import { HttpsError } from "firebase-functions/v2/https";
import { firestoreLengths, writeStatedLength } from "./lengths.js";
import { cleanText, countWords, db, domainOf, firstWords, resolvedUrl, sha1 } from "./common.js";
import { loadPageText, loadPageTextChecked, purgeStoredPageIf, storePage } from "./text.js";
import { wordsPerPage } from "./adapters/books.js";
import { isTranscriptText, isYouTubeHost } from "./adapters/video.js";
import { obEpisode, type ObSegment } from "./adapters/onebrowser.js";
import type { GeminiResult } from "./gemini.js";
import { geminiVia, type GeminiAccess } from "./geminiRoute.js";

const DOMAIN_TTL_MS = 180 * 24 * 60 * 60 * 1000;
/**
 * How long a page summary is served before it is bought again.
 *
 * **24 hours → 30 days, decided by the user on 2026-09-18.** The old value was never argued for and
 * was costing real money: measured that day, **4,179 of 4,312 summary documents (97%) were already
 * past it** — paid `gemini-2.5-flash-lite` artifacts, dead to the read path because of a constant
 * rather than because anything about them had changed. Widening makes essentially the whole
 * collection servable again for nothing, since every timestamped document was under 12 days old.
 *
 * **What it could save, stated as the ceiling it is.** Summary writes are at least 4,254 of 8,086
 * Gemini calls month-to-date (≥53%, ≈$1.30 of $2.47, ≈$2.50 for a full month — about 12% of the $20
 * cap). A longer window can only avoid summary calls, so it cannot save more than that; **the actual
 * saving is the re-paid fraction, which was not derivable** because both collections overwrite in
 * place and `createdAt` is the last write. The `rewrites` counter shipped on 2026-09-16 to make it a
 * measurement; the first re-pay is its first proof.
 *
 * **The trade, named rather than waved past.** A summary describes a page. Widening to 30 days means
 * a page rewritten after we summarised it is described by the old summary for up to a month, where
 * before it was a day. That is the cost, and it is accepted because pages change on the order of
 * months rather than days, and because the key includes the query — a stale summary is wrong about a
 * page, never about what was asked. 30 days also covers the repeat pattern measured at 330 of 386
 * cached searches, and lands inside the billing month.
 *
 * Documents written under the 24-hour regime become servable immediately: nothing is rewritten, the
 * same `createdAt` is simply read against a wider window. `test/enrich.test.mjs` asserts that
 * directly, because it is the whole point of the change.
 */
const SUMMARY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const DOMAIN_MODEL = "gemini-3.8-flash";
const PAGE_MODEL = "gemini-2.5-flash-lite";

/**
 * A sentinel the model is told to echo when it recognises nothing — an internal protocol, not
 * a line for the reader. It is stripped before it leaves: an English sentence shown to a German
 * reader is exactly what the language setting exists to prevent, and "no background available"
 * tells them nothing they cannot see from its absence.
 */
const UNKNOWN_DOMAIN = "Little-known domain; no reliable background available.";


/** No sentinel reaches the reader; an empty backstory simply renders no line. */
function dropSentinel(text: string): string {
  const t = text.trim();
  return SENTINELS.some((x) => t === x) ? "" : text;
}

// Resolvers, shorteners and aggregators: the hostname says nothing about who published
// the work, so these get a per-page venue sentence derived from the page text instead of
// the shared per-domain backstory.
export const RESOLVER_DOMAINS = new Set([
  "doi.org",
  "dx.doi.org",
  "t.co",
  "bit.ly",
  "tinyurl.com",
  "jstor.org",
  "semanticscholar.org",
  "researchgate.net",
  "academia.edu",
  "scholar.archive.org",
  "archive.org",
  "web.archive.org",
]);

// Page types that are complete as published: never treat a short extraction of one as a
// truncated longer work.
const SELF_CONTAINED_PAGE_TYPE =
  /listing|product|store|shop|podcast|episode|landing|home ?page|category|index|dictionary/i;


export async function domainSummary(
  domain: string,
  title: string,
  apiKey: GeminiAccess,
  lang: string
): Promise<{ text: string; cached: boolean; costDollars: number }> {
  const ref = db.collection("domains").doc(sha1(`${lang}\n${domain}`));
  const snap = await ref.get();
  if (snap.exists) {
    const d = snap.data()!;
    if (Date.now() - (d.createdAt as number) < DOMAIN_TTL_MS) {
      // Clean on read too: the 180-day cache still holds entries written before cleanText.
      return { text: cleanText(d.text as string), cached: true, costDollars: 0 };
    }
  }
  const prompt =
    `You are annotating a search results page. For the web domain "${domain}" ` +
    `(example page title: "${title}"), write one sentence of at most 30 words on its backstory ` +
    `(who runs it, when and why it started) and its role and current status on the web today. ` +
    `Rely only on what you know. If you do not recognize the domain, reply exactly (verbatim, in English): ${UNKNOWN_DOMAIN}${languageLine(lang)}`;
  const r = await geminiVia(DOMAIN_MODEL, prompt, { temperature: 0, maxOutputTokens: 120 }, apiKey);
  const text = dropSentinel(cleanText(r.text));
  await ref.set({ text, model: DOMAIN_MODEL, createdAt: Date.now() });
  return { text, cached: false, costDollars: r.costDollars };
}

// For a resolver/aggregator URL: describe the venue that actually published the work,
// read off the page itself. Not cached per domain — every doi.org link is a different journal.
async function venueSummary(domain: string, text: string, apiKey: GeminiAccess, lang: string): Promise<GeminiResult> {
  const prompt =
    `A search result points at "${domain}", which only resolves or hosts other publishers' work. ` +
    `Below are the first 300 words of the page. Identify the venue that actually published this item ` +
    `(journal, press, magazine, archive collection or site) and describe it — what it is and who runs it — ` +
    `rather than ${domain} itself. Reply with exactly one plain-text sentence of at most 30 words that ` +
    `begins with the venue's name. No labels, no markdown, no asterisks, no line breaks. ` +
    `If the page does not make the venue clear, reply exactly: ${UNKNOWN_DOMAIN}\n\nPAGE:\n${firstWords(text, 300)}`;
  const r = await geminiVia(DOMAIN_MODEL, prompt, { temperature: 0, maxOutputTokens: 120 }, apiKey);
  return { text: cleanText(r.text), costDollars: r.costDollars };
}

export interface PageSummary {
  title: string;
  pageType: string;
  /** "unknown" is a video with no transcript: we have no idea how much is really there. */
  access: "full" | "paywalled" | "limited" | "unknown";
  estimatedFullWords: number;
  /** Written from the source's snippet because the page yielded no text; the card says so. */
  fromSnippet?: boolean;
  /**
   * The title in the reader's language, and the language it was published in. The card shows
   * the translation and names the source language; `title` above stays the citation form.
   * "und" when the model could not tell, which the card treats as "do not claim a language".
   */
  titleLang?: string;
  titleTranslated?: string;
  summary: string;
}

// Bump when the page prompt changes, so stale summaries are regenerated rather than served.
export const PROMPT_VERSION = "20";

/**
 * The two title fields, read defensively. A model that skips them, or returns an empty string,
 * leaves the card exactly as it was before this existed: the published title, no parenthetical.
 */
function titleFields(parsed: Record<string, unknown>): { titleLang: string; titleTranslated: string } {
  const published = cleanText(String(parsed.title ?? ""));
  const translated = cleanText(String(parsed.titleTranslated ?? ""));
  return {
    titleLang: cleanText(String(parsed.titleLang ?? "")).slice(0, 35).toLowerCase() || "und",
    titleTranslated: (translated || published).slice(0, 200),
  };
}

/**
 * The reader's version of the title.
 *
 * `title` stays exactly as published: it is the citation form, and it is what the link's hover
 * text shows. But a SERP row reading "Deploy Qwen3.5-4B Easy Build – Българска Федерация
 * Бадминтон" tells an English reader nothing about the last three words, which are the part that
 * says whose site it is. So the same call returns the title again in the reader's language and
 * says what language it was in — no extra request, since it rides the summary it was already
 * making.
 */
export const TITLE_TRANSLATION = `- "titleLang": the BCP-47 tag of the language the title above is written in — "en", "bg", "ja". Use "und" if you genuinely cannot tell.
- "titleTranslated": that same title in the reader's language. Translate the words that are words, including a site or publisher suffix: "Българска Федерация Бадминтон" becomes "Bulgarian Badminton Federation". Leave product names, proper nouns, model names, version numbers and code exactly as they are — "Qwen3.5-4B" is never translated. A title in more than one language is translated part by part and still counts as translated. If the title is already in the reader's language, return it unchanged, character for character.`;

/**
 * What a summary may not do. This used to say "never restate the search query", and the model
 * read it as "do not name the subject": a search for a person came back as "the former
 * president", "this individual", "a particular political figure", and in the worst cases "the
 * programme discusses the query". A summary that will not say who it is about is not a summary.
 *
 * The thing actually worth banning was never the subject's name — it is padding about relevance,
 * which says nothing a reader could not infer from the result being on the page at all.
 */
export const NAMING_RULE = `Name people, works, places and terms plainly, including any that appear in the search — writing "the individual" or "the query" in place of a name makes the summary useless. What is banned is padding about relevance: "relevant to the query", "a good resource", "worth reading", "provides valuable information".`;

/**
 * The one job the page summary does: name the thing, then say what in it bears on the search.
 * Exported so a test can assert the shipped prompt still asks for it — a prompt is the whole
 * behaviour of this function, and nothing else would catch it being edited away.
 */
export const SUMMARY_INSTRUCTION = `- "summary": one or two sentences, at most 60 words. One job: say what this thing IS, then what in it bears on the search.
  * Open by naming the thing concretely — what kind of work, from which outlet or author, involving whom, dated when. Not "a podcast episode" but "a Fresh Air episode from [date] in which Terry Gross interviews [guest]". Include the outlet, the people and the date ONLY where the page shows them; never invent a name or a date, and simply omit what the page does not say.
  * Then what the full text actually says that bears on the search: specific claims, facts, names, numbers, figures. Not the topic restated. Prefer details the engine snippet would not already show — that is the whole value of having read the page.
  * ${NAMING_RULE}
  * If only a teaser is visible, say so plainly and say what the longer work appears to be.`;

/**
 * The summaries cache key. The prompt version leads it, so changing the instruction retires
 * every old summary lazily: a result regenerates the first time it is viewed, and nothing is
 * bulk-rewritten.
 */
/**
 * What a stored summary is worth, and what the re-pay counter owes this write.
 *
 * **The instrument the `summaries` measurement needed and did not have.** Both `summaries` and
 * `searches` overwrite in place with no counter, and `createdAt` is the *last* write — so nothing
 * stored could separate a first purchase from a re-purchase, and the re-pay rate was underivable.
 * The tell was an oldest document of 12 days in a 4312-document collection: a fact about rewriting
 * wearing the shape of a fact about age.
 *
 * **Only regenerate-after-stale is counted.** A first write carries no field at all, so the two
 * cases are distinguishable from the document alone without consulting `createdAt` — which is the
 * point, since `createdAt` is exactly the field that cannot answer this.
 *
 * A version bump needs no special case: `summaryKey` leads with `PROMPT_VERSION`, so a bump lands on
 * a **different key** with no prior document, which is a first write by construction. Bump rewrites
 * therefore never reach this counter. The cost is that a bump resets the count for every key, so the
 * number this gathers is re-pays *within one version era* — which is the right population for
 * judging `SUMMARY_TTL_MS`, and the wrong one for judging bumps. A bump counter would be its own
 * field.
 */
export interface PriorSummary {
  /** Servable as-is: a document exists and is inside the window. */
  fresh: boolean;
  /** A document exists and is past the window. Regenerating it is a re-pay. */
  stale: boolean;
  /** Re-pays already counted at this key. Zero when nothing is stored. */
  rewrites: number;
}

export function priorSummary(
  data: Record<string, unknown> | undefined,
  now: number,
  ttlMs: number
): PriorSummary {
  if (!data) return { fresh: false, stale: false, rewrites: 0 };
  const createdAt = typeof data.createdAt === "number" ? data.createdAt : null;
  const rewrites = typeof data.rewrites === "number" && data.rewrites > 0 ? data.rewrites : 0;
  // A document with no usable `createdAt` is not fresh and is not a counted re-pay either: it is
  // unattributable, and counting it would put the old `at`-vs-`createdAt` bug into the statistics
  // as if it were reader behaviour.
  if (createdAt === null) return { fresh: false, stale: false, rewrites };
  const fresh = now - createdAt < ttlMs;
  return { fresh, stale: !fresh, rewrites };
}

/**
 * The fields a summary write carries, with the re-pay counted when this write is one.
 *
 * Threaded from the read rather than incremented server-side, because these writes are `set()`
 * without merge: a counter the write did not carry forward would be erased by the very event it
 * exists to count.
 */
export function countingRewrite<T extends Record<string, unknown>>(
  fields: T,
  prior: PriorSummary,
  now: number
): T & { createdAt: number } {
  return {
    ...fields,
    createdAt: now,
    ...(prior.stale ? { rewrites: prior.rewrites + 1 } : {}),
  };
}

export function summaryKey(
  version: string,
  lang: string,
  kind: string,
  url: string,
  query: string
): string {
  return sha1(`${version}\n${lang}\n${kind}\n${resolvedUrl(url, "summaryKey")}\n${query}`);
}

/**
 * A podcast summary's key. Whether a transcript was in hand belongs in it: without that, a
 * summary written before the episode had one keeps being served as `access: unknown` after the
 * transcript arrives. Its own function so that the key, not the caller, carries the guard.
 */
export function podcastKey(lang: string, url: string, query: string, hasText: boolean): string {
  return sha1(
    `${PROMPT_VERSION}\n${lang}\npodcast\n${hasText ? "t" : "s"}\n${resolvedUrl(url, "podcastKey")}\n${query}`
  );
}

/**
 * Every Gemini-written line reaches the reader in the reader's own language, whatever language
 * the source is in. That is the point of a summary: it exists so the reader can decide whether
 * to open the page, and one they cannot read decides nothing.
 *
 * Titles are exempt and stay as published. A translated title is not the work's name and
 * cannot be searched for or cited.
 */
function languageLine(lang: string): string {
  const tag = (lang || "en").trim().slice(0, 35);
  return `\nWRITE EVERY VALUE YOU RETURN IN THE LANGUAGE WITH BCP-47 TAG "${tag}", whatever language the source is in. The one exception is "title", which stays in the work's own language exactly as published — "titleTranslated" is where the reader's version goes.\n`;
}

interface PageSummaryResult {
  page: PageSummary | null;
  venue: string | null; // set only for RESOLVER_DOMAINS
  cached: boolean;
  costDollars: number;
}

export async function pageSummary(
  url: string,
  query: string,
  title: string,
  geminiKey: GeminiAccess,
  exaKey: string,
  lang: string,
  /** The source's own snippet, used only when the page yields no text of its own. */
  snippet: string,
  /** Papers are papers whatever the model calls the landing page. */
  forcePageType?: string,
  /** A paper's open-access copies, read in preference to the landing page. */
  altUrls: string[] = []
): Promise<PageSummaryResult> {
  const domain = domainOf(url);
  const wantVenue = RESOLVER_DOMAINS.has(domain);
  const ref = db
    .collection("summaries")
    .doc(summaryKey(PROMPT_VERSION, lang, forcePageType ?? "", url, query));
  const snap = await ref.get();
  const prior = priorSummary(snap.data(), Date.now(), SUMMARY_TTL_MS);
  if (prior.fresh) {
    const d = snap.data()!;
    return { page: d.page as PageSummary, venue: (d.venue as string) ?? null, cached: true, costDollars: 0 };
  }
  // One load of the page text, shared by both prompts below.
  const text = await loadPageText(url, title, exaKey, altUrls);
  if (!text) {
    // No page text at all — a wall, a stub, or an empty extraction. A summary from the title
    // and the source's own snippet is thin, and says so on the card; showing the raw snippet
    // instead is worse, because it arrives in the source's language rather than the reader's.
    const fromSnippet = await snippetSummary(url, query, title, snippet, geminiKey, lang);
    if (fromSnippet.page) {
      // `createdAt`, not `at`: the read above checks `createdAt`, so the old field name meant
      // `Date.now() - undefined`, which is NaN, which is never less than the TTL. Every walled
      // or stub page re-bought its summary on every view for as long as this line existed.
      await ref
        .set(countingRewrite({ page: fromSnippet.page, venue: null }, prior, Date.now()))
        .catch(() => {});
    }
    return {
      page: fromSnippet.page,
      venue: null,
      cached: false,
      costDollars: fromSnippet.costDollars,
    };
  }
  const words = countWords(text);

  const prompt = `You annotate a search results page. The user searched for: "${query}".
Below is the text Exa extracted from ${url} (title: "${title}"). The extraction contains ${words} words.
${languageLine(lang)}
Return JSON:
- "title": the work's actual title as a human would cite it, at most 120 characters. Read it off the page; do not repeat a filename or URL.
${TITLE_TRANSLATION}
- "pageType": short label, e.g. "encyclopedia article", "magazine feature", "news article", "blog post", "academic paper abstract", "academic paper", "forum thread", "book listing", "podcast episode page".
- "access": judge only whether a LONGER version of this work exists behind the page that the extraction does not show.
  * "paywalled": a full article, paper or post demonstrably exists and the extraction is a teaser cut short by a subscription, metering or sign-in wall.
  * "limited": the longer work exists but is withheld for another reason: an abstract or landing page for a paper, a bot block, a login-required page, or an obviously truncated extraction.
  * "full": everything else, including pages that are complete exactly as published even when short. Product pages, book and shop listings, podcast and episode pages, landing pages, category and index pages, and dictionary entries are ALWAYS "full" — a short extraction of one is the whole page, not a teaser.
  A short extraction is only "paywalled" or "limited" if you can point to the longer work it is standing in for. When the evidence is ambiguous, prefer "full".
- "estimatedFullWords": when access is not "full", your best integer estimate of the complete work's word count, based on the page type and outlet. If the extraction already contains the complete work, access is full. Use 0 when access is "full". Never leave this null.
${SUMMARY_INSTRUCTION}

TEXT:
${text}`;

  const [pageRes, venueRes] = await Promise.all([
    geminiVia(
      PAGE_MODEL,
      prompt,
      {
        temperature: 0,
        maxOutputTokens: 300,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            title: { type: "STRING" },
            titleLang: { type: "STRING" },
            titleTranslated: { type: "STRING" },
            pageType: { type: "STRING" },
            access: { type: "STRING", enum: ["full", "paywalled", "limited"] },
            estimatedFullWords: { type: "INTEGER" },
            summary: { type: "STRING" },
          },
          required: ["title", "titleLang", "titleTranslated", "pageType", "access", "estimatedFullWords", "summary"],
        },
      },
      geminiKey
    ),
    wantVenue ? venueSummary(domain, text, geminiKey, lang) : Promise.resolve(null),
  ]);

  const costDollars = pageRes.costDollars + (venueRes?.costDollars ?? 0);
  const venue = wantVenue ? dropSentinel(venueRes?.text ?? "") : null;

  let page: PageSummary;
  try {
    const parsed = JSON.parse(pageRes.text) as Partial<PageSummary>;
    const pageType = forcePageType ?? String(parsed.pageType ?? "").slice(0, 60);
    // "unknown" is reserved for videos, which never come through this path.
    let access: PageSummary["access"] = (["full", "paywalled", "limited"] as const).includes(
      parsed.access as "full" | "paywalled" | "limited"
    )
      ? (parsed.access as PageSummary["access"])
      : "full";
    // Backstop for the prompt: these page types are never a teaser for something longer.
    if (SELF_CONTAINED_PAGE_TYPE.test(pageType)) access = "full";
    let estimatedFullWords = Math.max(0, Math.round(Number(parsed.estimatedFullWords) || 0));
    // An estimate at or below what we already measured is no evidence of a longer work.
    if (access !== "full" && estimatedFullWords <= words * 1.15) access = "full";
    if (access === "full") estimatedFullWords = 0;
    page = {
      title: cleanText(String(parsed.title ?? "")).slice(0, 120),
      ...titleFields(parsed),
      pageType,
      access,
      estimatedFullWords,
      summary: cleanText(String(parsed.summary ?? "")).slice(0, 600),
    };
  } catch {
    return { page: null, venue, cached: false, costDollars };
  }
  await ref.set(countingRewrite({ page, venue, url, query, model: PAGE_MODEL }, prior, Date.now()));
  return { page, venue, cached: false, costDollars };
}

/**
 * Every `kind` a summary is keyed under, **in preference order, richest first**.
 *
 * This is an order and not a set, and the name alone would not tell you. `findSummary` returns the
 * **first** hit, and one `(url, query, lang)` genuinely holds two documents when a candidate was
 * first summarised from its listing blurb and later, once a page fetch succeeded, from its full
 * text. The full one wins today because it sits earlier — which is a property of this array, not of
 * anything that would survive someone appending a kind, alphabetising it, or grouping the media
 * types together. Any of those would quietly start serving the blurb in place of the page, and
 * every test would pass because *a* summary was still found.
 *
 * **`"snippet"` must stay behind `""`, `"paper"` and `"book"`.** A test asserts it.
 */
export const SUMMARY_KINDS: readonly string[] = ["", "paper", "book", "snippet", "tv", "video"];

/** The kinds built from a page's own text, which must outrank the listing-blurb fallback. */
export const FULL_TEXT_KINDS: readonly string[] = ["", "paper", "book"];

/**
 * One result's stored summary, resolved by **document key** — the path production uses.
 *
 * The client never queries `summaries` by field; it asks for a document id built from
 * (version, language, kind, url, query). A field query is therefore a *different instrument*, and
 * it read a different answer: two writers stored a wrong `url` or none at all, so a field lookup
 * reported 880 documents as absent that were there all along and that every card had been showing.
 *
 * The rule this encodes: **measure through the same path production reads, or say that you did
 * not.** The kind is not known to the caller, so all six are tried — six cheap document gets rather
 * than one query that answers a question nobody else asks.
 */
export interface FoundSummary {
  page: PageSummary;
  /** Which `SUMMARY_KINDS` entry matched — `"snippet"` means it was written from the listing. */
  kind: string;
  /**
   * A get at a **higher-priority** kind failed, so this may be a downgrade rather than the best
   * available. "A hit means the failures did not matter" is true of an unordered lookup and false
   * of a prioritised one: if the `""` read fails and the `snippet` read succeeds, a truthy page
   * comes back and we have silently served the listing blurb in place of a full-page summary that
   * may well exist. Same downgrade the ordering test prevents at edit time, arriving at runtime.
   */
  mayBeDowngraded: boolean;
}

/**
 * Whether the summary we are serving was written from the listing rather than the page.
 *
 * **Only the kind decides this, and a failed read never does.** `mayBeDowngraded` is a fact about a
 * document we could **not** reach; the one in hand is whatever `kind` says it is. Folding the two
 * together tagged a rich, page-derived summary as a blurb whenever a higher-priority read blipped —
 * a false statement about material the model can see, which is worse than silence: it hands the
 * grader a contradiction and invites it to discount text that is perfectly good.
 *
 * The genuine downgrade is already covered, because a hit at `"snippet"` after a better read failed
 * **is** a blurb, and the label is true of it. The uncertainty belongs in the log, not on the card.
 */
export function fromListing(found: FoundSummary): boolean {
  return found.kind === "snippet";
}

export async function findSummary(
  url: string,
  query: string,
  lang: string
): Promise<FoundSummary | null> {
  // A read failure is logged distinctly rather than swallowed into the miss. Six gets each
  // returning `null` on error would make a Firestore outage read as *this candidate has no
  // summary* — the pre-pass would dutifully re-buy every one of them and the only visible symptom
  // would be a coverage number. An absent value presented as an answer is the shape this file
  // spends most of its length naming; a *lesser* value presented as the right one is the same
  // animal with an identical shape, which is why `mayBeDowngraded` exists.
  const failed: number[] = [];
  const snaps = await Promise.all(
    SUMMARY_KINDS.map((kind, i) =>
      db
        .collection("summaries")
        .doc(summaryKey(PROMPT_VERSION, lang, kind, url, query))
        .get()
        .catch((e) => {
          failed.push(i);
          console.warn(`findSummary: read failed for ${kind || "page"}`, e instanceof Error ? e.message : e);
          return null;
        })
    )
  );
  for (const [i, snap] of snaps.entries()) {
    const page = snap?.exists ? snap.data()?.page : null;
    if (!page) continue;
    const above = failed.filter((f) => f < i);
    if (above.length > 0) {
      console.warn(
        `findSummary: served "${SUMMARY_KINDS[i] || "page"}" for ${url} while ` +
          `${above.map((f) => SUMMARY_KINDS[f] || "page").join(", ")} failed to read — possible downgrade`
      );
    }
    return { page: page as PageSummary, kind: SUMMARY_KINDS[i], mayBeDowngraded: above.length > 0 };
  }
  if (failed.length > 0) {
    console.warn(`findSummary: ${failed.length}/${SUMMARY_KINDS.length} reads failed and no summary was found for ${url}`);
  }
  return null;
}

export interface EnrichResult {
  domainSummary: string | null;
  page: PageSummary | null;
  /** Videos with a transcript: its word count, which stands in for a missing duration. */
  transcriptWords?: number;
  /** The opening words, for the card's hover preview; the body comes from `pageText`. */
  transcriptPreview?: string;
  costDollars: number;
  /** Billable model calls made (0 when everything was cached). */
  calls: number;
}

/**
 * A summary written from the title and the source's snippet, for pages that yield no text.
 * Deliberately labelled on the card: thin is acceptable when it says it is thin, and it is
 * still in the reader's language, which a raw source excerpt never is.
 */
async function snippetSummary(
  url: string,
  query: string,
  title: string,
  snippet: string,
  geminiKey: GeminiAccess,
  lang: string
): Promise<{ page: PageSummary | null; costDollars: number }> {
  const s = cleanText(snippet ?? "").slice(0, 1_200);
  // Nothing to work from is nothing to write from; a summary invented out of a title alone
  // would be a guess wearing the same clothes as a read.
  if (countWords(s) < 8) return { page: null, costDollars: 0 };
  const prompt = `You annotate a search results page. The user searched for: "${query}".
The page at ${url} (title: "${title}") could not be read — it is walled, a stub, or empty. All
you have is the search engine's own snippet. Say only what the snippet supports; never guess at
what the page contains beyond it.${languageLine(lang)}
Return JSON:
- "title": the work's title as a human would cite it, at most 120 characters.
${TITLE_TRANSLATION}
- "pageType": short label if the snippet makes it clear, else "page".
- "summary": one or two sentences, at most 40 words. Same shape as a full summary but from the snippet alone: name the thing concretely first — kind of work, outlet or author, people, date, only where the snippet shows them and never invented — then whatever the snippet says that bears on the search. ${NAMING_RULE}

SNIPPET:
${s}`;
  const r = await geminiVia(
    PAGE_MODEL,
    prompt,
    {
      temperature: 0,
      maxOutputTokens: 220,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          titleLang: { type: "STRING" },
          titleTranslated: { type: "STRING" },
          pageType: { type: "STRING" },
          summary: { type: "STRING" },
        },
        required: ["title", "titleLang", "titleTranslated", "pageType", "summary"],
      },
    },
    geminiKey
  );
  if (!r.text) return { page: null, costDollars: r.costDollars };
  try {
    const parsed = JSON.parse(r.text) as Record<string, unknown>;
    const summary = cleanText(String(parsed.summary ?? "")).slice(0, 600);
    if (!summary) return { page: null, costDollars: r.costDollars };
    return {
      page: {
        title: cleanText(String(parsed.title ?? title)).slice(0, 120),
        ...titleFields(parsed),
        pageType: cleanText(String(parsed.pageType ?? "page")).slice(0, 60),
        access: "unknown",
        estimatedFullWords: 0,
        summary,
        fromSnippet: true,
      },
      costDollars: r.costDollars,
    };
  } catch {
    return { page: null, costDollars: r.costDollars };
  }
}

/**
 * A summary from the source's own snippet and nothing else.
 *
 * This exists for results that are deliberately not being fetched. Podcasts are capped per
 * search, because each one costs the mini a Tapesearch episode call with an eight-second gap;
 * past the cap nothing ran at all, so those cards printed the raw Tapesearch description in
 * full — two hundred and fifty words of sponsor reads and Patreon boilerplate, with no summary
 * above it. One flash-lite call on the description gives them a "The what:" for a fraction of a
 * cent and no mini call at all.
 *
 * Cached under its own kind marker, so a later full enrichment of the same result — when the
 * reader fetches more and it comes inside the cap — writes and reads a different key rather
 * than being shadowed by the thin one.
 */
export async function enrichFromSnippet(
  url: string,
  query: string,
  title: string,
  snippet: string,
  geminiKey: GeminiAccess,
  lang: string
): Promise<EnrichResult> {
  const ref = db.collection("summaries").doc(summaryKey(PROMPT_VERSION, lang, "snippet", url, query));
  const snap = await ref.get();
  const prior = priorSummary(snap.data(), Date.now(), SUMMARY_TTL_MS);
  if (prior.fresh) {
    const d = snap.data()!;
    return { domainSummary: null, page: d.page as PageSummary, costDollars: 0, calls: 0 };
  }
  const { page, costDollars } = await snippetSummary(url, query, title, snippet, geminiKey, lang);
  // `url` and `query` alongside the summary, like every other writer. Without them a snippet-path
  // summary exists and is invisible to any lookup that is not a reconstructed key — which is the
  // path capped podcasts take, and the path round 2's own pre-pass writes down.
  if (page) await ref.set(countingRewrite({ page, url, query, model: PAGE_MODEL }, prior, Date.now()));
  return { domainSummary: null, page, costDollars, calls: page ? 1 : 0 };
}

/** Both annotations for one result: a domain (or venue) sentence and the page summary. */
export async function enrichOne(
  url: string,
  query: string,
  title: string,
  geminiKey: GeminiAccess,
  exaKey: string
,
  lang: string
,
  snippet: string
): Promise<EnrichResult> {
  const domain = domainOf(url);
  // Resolver hosts get their backstory from the page itself (inside pageSummary, which
  // already has the text); everything else uses the shared per-domain cache.
  const isResolver = RESOLVER_DOMAINS.has(domain);
  const [dom, pg] = await Promise.allSettled([
    isResolver ? Promise.resolve(null) : domainSummary(domain, title, geminiKey, lang),
    pageSummary(url, query, title, geminiKey, exaKey, lang, snippet),
  ] as const);
  if (dom.status === "rejected") console.error("domainSummary failed", domain, dom.reason);
  if (pg.status === "rejected") console.error("pageSummary failed", url, pg.reason);

  const costDollars =
    (dom.status === "fulfilled" ? (dom.value?.costDollars ?? 0) : 0) +
    (pg.status === "fulfilled" ? pg.value.costDollars : 0);
  const calls =
    (dom.status === "fulfilled" && dom.value && !dom.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached && pg.value.venue ? 1 : 0);

  return {
    domainSummary: isResolver
      ? pg.status === "fulfilled"
        ? pg.value.venue
        : null
      : dom.status === "fulfilled"
        ? (dom.value?.text ?? null)
        : null,
    page: pg.status === "fulfilled" ? pg.value.page : null,
    costDollars,
    calls,
  };
}

// ---------- books ----------

const UNKNOWN_AUTHOR = "Little-known author; no reliable background available.";

function authorKey(name: string, lang: string): string {
  return sha1(`${lang}\n${name.toLowerCase().replace(/\s+/g, " ").trim()}`);
}

/** One sentence on the author, cached per name for as long as a domain backstory. */
async function authorSummary(
  name: string,
  title: string,
  year: string,
  apiKey: GeminiAccess,
  lang: string
): Promise<{ text: string; cached: boolean; costDollars: number }> {
  const ref = db.collection("authors").doc(authorKey(name, lang));
  const snap = await ref.get();
  if (snap.exists) {
    const d = snap.data()!;
    if (Date.now() - (d.createdAt as number) < DOMAIN_TTL_MS) {
      return { text: cleanText(d.text as string), cached: true, costDollars: 0 };
    }
  }
  const prompt =
    `For the author "${name}" (book: "${title}"${year ? `, ${year}` : ""}), write one sentence of ` +
    `at most 30 words on who they are, when and where they worked, and their standing today. ` +
    `Rely only on what you know; if unknown, reply exactly (verbatim, in English): ${UNKNOWN_AUTHOR}${languageLine(lang)}`;
  const r = await geminiVia(DOMAIN_MODEL, prompt, { temperature: 0, maxOutputTokens: 120 }, apiKey);
  const text = dropSentinel(cleanText(r.text));
  await ref.set({ text, name, model: DOMAIN_MODEL, createdAt: Date.now() });
  return { text, cached: false, costDollars: r.costDollars };
}

export interface BookMeta {
  author: string;
  /** Publication year, for the author prompt. */
  year?: string;
  publisher?: string;
  description?: string;
  viewability?: "ALL_PAGES" | "PARTIAL" | "NO_PAGES";
  pageCount?: number;
  categories?: string[];
  /** The page count looks like an abridgement; the prompt is told not to trust it. */
  pageCountSuspect?: boolean;
}

/**
 * A book summary works from the catalogue description, never from page text — Google Books
 * gives us no body to read. `access` comes from viewability, not from the model.
 */
async function bookSummary(
  url: string,
  query: string,
  title: string,
  meta: BookMeta,
  geminiKey: GeminiAccess
,
  lang: string
): Promise<PageSummaryResult> {
  const ref = db.collection("summaries").doc(summaryKey(PROMPT_VERSION, lang, "book", url, query));
  const snap = await ref.get();
  const prior = priorSummary(snap.data(), Date.now(), SUMMARY_TTL_MS);
  if (prior.fresh) {
    const d = snap.data()!;
    return { page: d.page as PageSummary, venue: null, cached: true, costDollars: 0 };
  }

  const estimate = meta.pageCount ? meta.pageCount * wordsPerPage(meta.categories) : 0;
  const access: PageSummary["access"] =
    meta.viewability === "ALL_PAGES" ? "full" : meta.viewability === "PARTIAL" ? "paywalled" : "limited";

  const prompt = `You annotate a search results page. The user searched for: "${query}".
This result is a BOOK, and what follows is its catalogue entry — publisher copy and metadata,
NOT the text of the book. Judge only from this entry.

Title: ${title}
Author: ${meta.author || "unknown"}
Publisher: ${meta.publisher ?? "unknown"}
Pages: ${meta.pageCount ?? "unknown"}${meta.pageCountSuspect ? " (this count is far short of other editions of the same work, so it may describe an abridgement rather than the whole book — do not lean on it)" : ""}

DESCRIPTION:
${(meta.description ?? "").slice(0, 4_000)}
${languageLine(lang)}
Return JSON:
- "title": the work's title as a human would cite it, at most 120 characters.
${TITLE_TRANSLATION}
- "pageType": exactly "book" or "magazine".
- "access": always reply "full"; it is overridden from the catalogue's viewability.
- "estimatedFullWords": always 0; it is computed from the page count.
- "summary": exactly two sentences, at most 50 words total, plain and concrete.
  * Sentence 1: what the book is and its specific argument, subject or scope.
  * Sentence 2: add a concrete fact — the author's angle, period covered, who it is for, or
    what it offers that a general treatment would not.
  * ${NAMING_RULE} Do not claim to have read the book.`;

  const r = await geminiVia(
    PAGE_MODEL,
    prompt,
    {
      temperature: 0,
      maxOutputTokens: 300,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          titleLang: { type: "STRING" },
          titleTranslated: { type: "STRING" },
          pageType: { type: "STRING" },
          access: { type: "STRING", enum: ["full", "paywalled", "limited"] },
          estimatedFullWords: { type: "INTEGER" },
          summary: { type: "STRING" },
        },
        required: ["title", "titleLang", "titleTranslated", "pageType", "access", "estimatedFullWords", "summary"],
      },
    },
    geminiKey
  );

  let page: PageSummary;
  try {
    const parsed = JSON.parse(r.text) as Partial<PageSummary>;
    const pageType = /magazine/i.test(String(parsed.pageType ?? "")) ? "magazine" : "book";
    page = {
      title: cleanText(String(parsed.title ?? "")).slice(0, 120) || title,
      ...titleFields(parsed),
      pageType,
      access,
      estimatedFullWords: access === "full" ? 0 : estimate,
      summary: cleanText(String(parsed.summary ?? "")).slice(0, 600),
    };
  } catch {
    return { page: null, venue: null, cached: false, costDollars: r.costDollars };
  }
  await ref.set(countingRewrite({ page, url, query, model: PAGE_MODEL }, prior, Date.now()));
  return { page, venue: null, cached: false, costDollars: r.costDollars };
}

/** Book equivalent of enrichOne: author backstory plus a catalogue-based summary. */
export async function enrichBook(
  url: string,
  query: string,
  title: string,
  meta: BookMeta,
  geminiKey: GeminiAccess
,
  lang: string
): Promise<EnrichResult> {
  const [auth, pg] = await Promise.allSettled([
    meta.author
      ? authorSummary(meta.author, title, meta.year ?? "", geminiKey, lang)
      : Promise.resolve(null),
    bookSummary(url, query, title, meta, geminiKey, lang),
  ] as const);
  if (auth.status === "rejected") console.error("authorSummary failed", meta.author, auth.reason);
  if (pg.status === "rejected") console.error("bookSummary failed", url, pg.reason);

  const costDollars =
    (auth.status === "fulfilled" ? (auth.value?.costDollars ?? 0) : 0) +
    (pg.status === "fulfilled" ? pg.value.costDollars : 0);
  const calls =
    (auth.status === "fulfilled" && auth.value && !auth.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached ? 1 : 0);

  return {
    domainSummary: auth.status === "fulfilled" ? (auth.value?.text ?? null) : null,
    page: pg.status === "fulfilled" ? pg.value.page : null,
    costDollars,
    calls,
  };
}

// ---------- video ----------

export interface VideoMeta {
  channel?: string;
  platform?: string;
  snippet?: string;
  durationSec?: number | null;
  /** Buy the transcript from Exa when we have none stored. Off means snippet-only. */
  transcripts?: boolean;
}

const UNKNOWN_CHANNEL = "little-known channel";

/** Words of transcript shown on hover. The rest is fetched only if a panel is opened. */
const TRANSCRIPT_PREVIEW_WORDS = 50;

/**
 * A broadcast is annotated from its clip snippets and nothing else: the archive plays sixty
 * seconds around each moment, so there is no transcript to buy and `access` is honestly
 * "partial". The station takes the channel's place, sharing the same cache.
 */
export async function enrichBroadcast(
  url: string,
  query: string,
  title: string,
  meta: { station?: string; snippets?: string[] },
  geminiKey: GeminiAccess
,
  lang: string
): Promise<EnrichResult> {
  const body = (meta.snippets ?? []).join(" … ").slice(0, 6_000);
  const ref = db.collection("summaries").doc(summaryKey(PROMPT_VERSION, lang, "tv", url, query));
  const snap = await ref.get();
  const prior = priorSummary(snap.data(), Date.now(), SUMMARY_TTL_MS);
  const cached = prior.fresh;

  const [chan, pg] = await Promise.allSettled([
    meta.station ? channelSummary(meta.station, title, geminiKey, lang) : Promise.resolve(null),
    cached
      ? Promise.resolve({ page: snap.data()!.page as PageSummary, cached: true, costDollars: 0 })
      : broadcastSummary(ref, url, query, title, meta.station, body, geminiKey, lang, prior),
  ] as const);

  const costDollars =
    (chan.status === "fulfilled" ? (chan.value?.costDollars ?? 0) : 0) +
    (pg.status === "fulfilled" ? pg.value.costDollars : 0);
  const calls =
    (chan.status === "fulfilled" && chan.value && !chan.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached ? 1 : 0);
  return {
    domainSummary: chan.status === "fulfilled" ? (chan.value?.text ?? null) : null,
    page: pg.status === "fulfilled" ? pg.value.page : null,
    costDollars,
    calls,
  };
}

async function broadcastSummary(
  ref: FirebaseFirestore.DocumentReference,
  url: string,
  query: string,
  title: string,
  station: string | undefined,
  body: string,
  geminiKey: GeminiAccess
,
  lang: string,
  /** Threaded from the caller's read: the write below is a `set()`, which would erase a counter
      it did not carry forward — the very event the counter exists to record. */
  prior: PriorSummary
): Promise<{ page: PageSummary | null; cached: boolean; costDollars: number }> {
  const prompt = `You annotate a search results page. The user searched for: "${query}".
This result is a TV BROADCAST${station ? ` on ${station}` : ""}, and what follows is the
closed-caption text around each moment "${query}" was said — fragments, not the whole programme.

Programme: ${title}

CLIPS:
${body}
${languageLine(lang)}
Return JSON:
- "title": the programme as a human would cite it, at most 120 characters.
${TITLE_TRANSLATION}
- "pageType": always "broadcast".
- "access": always "partial"; only these fragments are available.
- "estimatedFullWords": always 0; a broadcast's length is its runtime.
- "summary": exactly two sentences, at most 50 words total, plain and concrete.
  * Sentence 1: what was being discussed in these fragments.
  * Sentence 2: a concrete detail — who is speaking, the occasion, or what is claimed.
  * Describe the PROGRAMME, never the search that found it. Never write that a name or phrase was mentioned, said, repeated, or appears — "Donald Trump was mentioned repeatedly", "his name comes up several times", "the search term appears in the captions". How often a word was said is a fact about the search, not about the broadcast, and the reader already knows it was said or the result would not be here. Say what was actually being talked about instead.
  * ${NAMING_RULE} Say only what the fragments support.`;

  const r = await geminiVia(
    PAGE_MODEL,
    prompt,
    {
      temperature: 0,
      maxOutputTokens: 300,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          titleLang: { type: "STRING" },
          titleTranslated: { type: "STRING" },
          pageType: { type: "STRING" },
          access: { type: "STRING", enum: ["full", "paywalled", "limited"] },
          estimatedFullWords: { type: "INTEGER" },
          summary: { type: "STRING" },
        },
        required: ["title", "titleLang", "titleTranslated", "pageType", "access", "estimatedFullWords", "summary"],
      },
    },
    geminiKey
  );
  let page: PageSummary;
  try {
    const parsed = JSON.parse(r.text) as Partial<PageSummary>;
    page = {
      title: cleanText(String(parsed.title ?? "")).slice(0, 120) || title,
      ...titleFields(parsed),
      pageType: "broadcast",
      access: "paywalled",
      estimatedFullWords: 0,
      summary: cleanText(String(parsed.summary ?? "")).slice(0, 600),
    };
  } catch {
    return { page: null, cached: false, costDollars: r.costDollars };
  }
  // `url`, not `ref.id`. The id is a sha1 of the key, so storing it here wrote every broadcast
  // summary under a url that matches nothing — and a lookup by field then reported **0 of 33
  // broadcasts summarised**, which read as a missing enrichment path rather than as a wrong field.
  await ref.set(countingRewrite({ page, url, query, model: PAGE_MODEL }, prior, Date.now()));
  return { page, cached: false, costDollars: r.costDollars };
}

/** One sentence on the channel, cached per name for as long as a domain backstory. */
async function channelSummary(
  channel: string,
  title: string,
  apiKey: GeminiAccess,
  lang: string
): Promise<{ text: string; cached: boolean; costDollars: number }> {
  const ref = db.collection("channels").doc(sha1(`${lang}\n${channel.toLowerCase().replace(/\s+/g, " ").trim()}`));
  const snap = await ref.get();
  if (snap.exists) {
    const d = snap.data()!;
    if (Date.now() - (d.createdAt as number) < DOMAIN_TTL_MS) {
      return { text: cleanText(d.text as string), cached: true, costDollars: 0 };
    }
  }
  const prompt =
    `For the video channel "${channel}" (example video: "${title}"), write one sentence of at ` +
    `most 30 words on who runs it, what it covers, and its standing today. ` +
    `Rely only on what you know; if unknown, reply exactly (verbatim, in English): ${UNKNOWN_CHANNEL}${languageLine(lang)}`;
  const r = await geminiVia(DOMAIN_MODEL, prompt, { temperature: 0, maxOutputTokens: 120 }, apiKey);
  const text = cleanText(r.text) || UNKNOWN_CHANNEL;
  await ref.set({ text, channel, model: DOMAIN_MODEL, createdAt: Date.now() });
  return { text, cached: false, costDollars: r.costDollars };
}

/**
 * A video summary reads the transcript when there is one and the snippet when there is not.
 * `access` is set here, never by the model: "full" with a transcript, "unknown" without —
 * a listing snippet says nothing about how much is in an hour of video.
 */
async function videoSummary(
  url: string,
  query: string,
  title: string,
  meta: VideoMeta,
  geminiKey: GeminiAccess,
  exaKey: string
,
  lang: string
): Promise<PageSummaryResult & { transcriptWords?: number; transcriptPreview?: string }> {
  const ref = db.collection("summaries").doc(summaryKey(PROMPT_VERSION, lang, "video", url, query));
  const snap = await ref.get();
  const prior = priorSummary(snap.data(), Date.now(), SUMMARY_TTL_MS);
  if (prior.fresh) {
    const d = snap.data()!;
    {
      return {
        page: d.page as PageSummary,
        venue: null,
        cached: true,
        costDollars: 0,
        transcriptWords: (d.transcriptWords as number) ?? 0,
        transcriptPreview: (d.transcriptPreview as string) ?? undefined,
      };
    }
  }

  // Fetched only past the cache check. Doing it earlier meant a repeat search re-bought Exa
  // contents for every video whose text we refuse to store, over and over.
  const transcript = await loadTranscript(url, title, meta, exaKey);
  const words = transcript ? countWords(transcript) : 0;
  const isTranscript = transcript !== null && isTranscriptText(transcript, words, meta.durationSec, url);

  const body = isTranscript
    ? `TRANSCRIPT (${words} words, auto-captioned so punctuation and names may be wrong):\n${transcript!.slice(0, 24_000)}`
    : transcript
      ? `No transcript is available. This is the text of the video's own page — a description ` +
        `and surrounding copy, NOT what is said in the video:\n${transcript.slice(0, 4_000)}`
      : `No transcript is available. This is the listing snippet only:\n${(meta.snippet ?? "").slice(0, 600)}`;

  const prompt = `You annotate a search results page. The user searched for: "${query}".
This result is a VIDEO on ${meta.platform ?? "the web"}${meta.channel ? `, from the channel "${meta.channel}"` : ""}.

Title: ${title}

${body}
${languageLine(lang)}
Return JSON:
- "title": the video's title as a human would cite it, at most 120 characters.
${TITLE_TRANSLATION}
- "pageType": always "video".
- "access": always "full"; it is overridden from whether a transcript was available.
- "estimatedFullWords": always 0; a video's length is its runtime.
- "summary": exactly two sentences, at most 50 words total, plain and concrete.
  * Sentence 1: what the video actually covers and its specific angle.
  * Sentence 2: a concrete detail — who is speaking, what is demonstrated, the period or
    case treated, or what it offers a general treatment would not.
  * ${NAMING_RULE} ${
    isTranscript ? "" : "Say only what the given text supports; do not invent content."
  }`;

  const r = await geminiVia(
    PAGE_MODEL,
    prompt,
    {
      temperature: 0,
      maxOutputTokens: 300,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          titleLang: { type: "STRING" },
          titleTranslated: { type: "STRING" },
          pageType: { type: "STRING" },
          access: { type: "STRING", enum: ["full", "paywalled", "limited"] },
          estimatedFullWords: { type: "INTEGER" },
          summary: { type: "STRING" },
        },
        required: ["title", "titleLang", "titleTranslated", "pageType", "access", "estimatedFullWords", "summary"],
      },
    },
    geminiKey
  );

  let page: PageSummary;
  try {
    const parsed = JSON.parse(r.text) as Partial<PageSummary>;
    page = {
      title: cleanText(String(parsed.title ?? "")).slice(0, 120) || title,
      ...titleFields(parsed),
      pageType: "video",
      // "full" claims we saw the whole thing, which is only true of real captions.
      access: isTranscript ? "full" : "unknown",
      estimatedFullWords: 0,
      summary: cleanText(String(parsed.summary ?? "")).slice(0, 600),
    };
  } catch {
    return { page: null, venue: null, cached: false, costDollars: r.costDollars };
  }
  // Only a real transcript is reported: the client turns this into watch time for a video
  // whose listing carried no duration, and page text would put a 17-minute video at 3.
  const transcriptWords = isTranscript ? words : 0;
  const preview = transcriptResponse(transcript, isTranscript);
  await ref.set(
    countingRewrite(
      {
        page,
        url,
        query,
        transcriptWords,
        ...preview,
        model: PAGE_MODEL,
      },
      prior,
      Date.now()
    )
  );
  return { page, venue: null, cached: false, costDollars: r.costDollars, transcriptWords, ...preview };
}

/**
 * The captions for one video, or null. Only YouTube is ever bought from: every other host
 * tested returns its own page instead. Elsewhere we look at what is already stored purely so
 * junk left there by an earlier run can be cleared out.
 */
async function loadTranscript(
  url: string,
  title: string,
  meta: VideoMeta,
  exaKey: string
): Promise<string | null> {
  if (!meta.transcripts) return null;
  const accept = (t: string) => isTranscriptText(t, countWords(t), meta.durationSec, url);
  if (!isYouTubeHost(url)) {
    await purgeStoredPageIf(url, (t: string) => !accept(t));
    return null;
  }
  const fetched = await loadPageTextChecked(url, title, exaKey, accept).catch(() => null);
  return fetched?.accepted ? fetched.text : null;
}

/**
 * Only the opening words travel with the summary. The body is a separate `pageText` call made
 * when a panel is actually opened, so ten videos no longer put half a megabyte of transcript
 * on every search whether or not anyone reads it.
 */
function transcriptResponse(
  transcript: string | null,
  isTranscript: boolean
): { transcriptPreview?: string } {
  if (!isTranscript || !transcript) return {};
  // Segmented: a whitespace split makes a Chinese transcript one word, so the "preview"
  // became the entire transcript.
  const preview = firstWords(transcript, TRANSCRIPT_PREVIEW_WORDS);
  return preview ? { transcriptPreview: `${preview}…` } : {};
}

/** Video equivalent of enrichOne: a channel backstory plus a transcript-based summary. */
export async function enrichVideo(
  url: string,
  query: string,
  title: string,
  meta: VideoMeta,
  geminiKey: GeminiAccess,
  exaKey: string
,
  lang: string
): Promise<EnrichResult> {
  const [chan, pg] = await Promise.allSettled([
    meta.channel
      ? channelSummary(meta.channel, title, geminiKey, lang)
      : Promise.resolve(null),
    videoSummary(url, query, title, meta, geminiKey, exaKey, lang),
  ] as const);
  if (chan.status === "rejected") console.error("channelSummary failed", meta.channel, chan.reason);
  if (pg.status === "rejected") console.error("videoSummary failed", url, pg.reason);

  const costDollars =
    (chan.status === "fulfilled" ? (chan.value?.costDollars ?? 0) : 0) +
    (pg.status === "fulfilled" ? pg.value.costDollars : 0);
  const calls =
    (chan.status === "fulfilled" && chan.value && !chan.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached ? 1 : 0);

  return {
    domainSummary: chan.status === "fulfilled" ? (chan.value?.text ?? null) : null,
    page: pg.status === "fulfilled" ? pg.value.page : null,
    transcriptWords: pg.status === "fulfilled" ? pg.value.transcriptWords : undefined,
    transcriptPreview: pg.status === "fulfilled" ? pg.value.transcriptPreview : undefined,
    costDollars,
    calls,
  };
}

// ---------- papers ----------

export interface PaperMeta {
  /** Journal, conference or press. The domain-equivalent for a paper. */
  venue?: string;
  authors?: string;
  year?: number;
  /** Open-access copies, read in preference to the landing page. */
  pdfUrl?: string;
  oaUrls?: string[];
  /** OpenAlex page range, when it had one; a paper this long is not a 500-word abstract. */
  pages?: number;
}

/**
 * One sentence on the venue that published a paper, cached per venue name. A journal is what
 * a reader is placing when they glance at a result — "journals.uchicago.edu" tells them far
 * less than "Critical Inquiry" does — so for papers this replaces the domain backstory.
 */
async function venueBackstory(
  venue: string,
  title: string,
  apiKey: GeminiAccess,
  lang: string
): Promise<{ text: string; cached: boolean; costDollars: number }> {
  const ref = db.collection("venues").doc(sha1(`${lang}\n${venue.toLowerCase().replace(/\s+/g, " ").trim()}`));
  const snap = await ref.get();
  if (snap.exists) {
    const d = snap.data()!;
    if (Date.now() - (d.createdAt as number) < DOMAIN_TTL_MS) {
      return { text: cleanText(d.text as string), cached: true, costDollars: 0 };
    }
  }
  const prompt =
    `For the scholarly venue "${venue}" (example paper: "${title}"), write one sentence of at ` +
    `most 30 words on what it publishes, who runs it, and its standing in its field. ` +
    `Rely only on what you know; if unknown, reply exactly (verbatim, in English): ${UNKNOWN_DOMAIN}${languageLine(lang)}`;
  const r = await geminiVia(DOMAIN_MODEL, prompt, { temperature: 0, maxOutputTokens: 120 }, apiKey);
  const text = dropSentinel(cleanText(r.text));
  await ref.set({ text, venue, model: DOMAIN_MODEL, createdAt: Date.now() });
  return { text, cached: false, costDollars: r.costDollars };
}

/**
 * Paper equivalent of enrichOne. The page summary runs unchanged — the abstract-only landing
 * page is the common case here, and its `estimatedFullWords` is what puts a paywalled paper on
 * the slider at its real length. Only the backstory differs: the venue, when Scholar named one.
 */
/** Scholar's own PDF first, then OpenAlex's copies. */
function paperTargets(meta: PaperMeta): string[] {
  return [meta.pdfUrl, ...(meta.oaUrls ?? [])].filter((u): u is string => !!u);
}

/**
 * Journal articles are not 500 words. When nothing measured and OpenAlex had no page range,
 * the model's guess off an abstract runs far too low — HAL's book chapter came back as "est
 * 500w" — so a floor applies, except to forms that genuinely are short.
 */
const PAPER_ESTIMATE_FLOOR = 2_000;
const PAPER_ESTIMATE_DEFAULT = 4_000;
/**
 * Deliberately narrow phrases, not bare words. A first attempt matched "abstract" and "note",
 * which appear in almost every paper summary ever written — including "This page is an abstract
 * for a book chapter…", the very case the floor exists to correct — so the floor never fired.
 */
const SHORT_FORM_TYPE =
  /letter to the editor|book review|editorial|erratum|corrigendum|research note|short communication|conference abstract/i;

export async function enrichPaper(
  url: string,
  query: string,
  title: string,
  meta: PaperMeta,
  geminiKey: GeminiAccess,
  exaKey: string
,
  lang: string
,
  snippet: string
): Promise<EnrichResult> {
  const domain = domainOf(url);
  const isResolver = RESOLVER_DOMAINS.has(domain);
  const [back, pg] = await Promise.allSettled([
    meta.venue
      ? venueBackstory(meta.venue, title, geminiKey, lang)
      : isResolver
        ? Promise.resolve(null)
        : domainSummary(domain, title, geminiKey, lang),
    pageSummary(url, query, title, geminiKey, exaKey, lang, snippet, "paper", paperTargets(meta)),
  ] as const);
  if (back.status === "rejected") console.error("venueBackstory failed", meta.venue, back.reason);
  if (pg.status === "rejected") console.error("pageSummary failed", url, pg.reason);

  const costDollars =
    (back.status === "fulfilled" ? (back.value?.costDollars ?? 0) : 0) +
    (pg.status === "fulfilled" ? pg.value.costDollars : 0);
  const calls =
    (back.status === "fulfilled" && back.value && !back.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached && pg.value.venue ? 1 : 0);

  // With no venue on a resolver host, the sentence the page summary read off the page is the
  // only description of the publisher we have.
  const backstory =
    back.status === "fulfilled" && back.value
      ? back.value.text
      : pg.status === "fulfilled"
        ? pg.value.venue
        : null;

  let page = pg.status === "fulfilled" ? pg.value.page : null;
  // OpenAlex's page range is better evidence than any guess, so the floor only applies without
  // one, and never to a short form.
  if (
    page &&
    !meta.pages &&
    page.access !== "full" &&
    page.estimatedFullWords > 0 &&
    page.estimatedFullWords < PAPER_ESTIMATE_FLOOR &&
    !SHORT_FORM_TYPE.test(`${page.pageType} ${page.summary}`)
  ) {
    page = { ...page, estimatedFullWords: PAPER_ESTIMATE_DEFAULT };
  }

  return { domainSummary: backstory, page, costDollars, calls };
}

// ---------- podcasts ----------

export interface PodcastMeta {
  show?: string;
  /** The passage Tapesearch matched, offered as the panel's first jump link. */
  matchTimestampSec?: number | null;
}

export interface PodcastResult extends EnrichResult {
  durationSec?: number | null;
  segments?: ObSegment[] | null;
  segmentsOmitted?: boolean;
  audioUrl?: string | null;
}

const UNKNOWN_SHOW = "little-known show";

/**
 * Declared after the last of them, and read only at call time, so ordering is not a problem.
 * These are an internal protocol with the model — "reply exactly this if you know nothing" —
 * and none of them is a sentence worth showing a reader in any language.
 */
const SENTINELS = [UNKNOWN_DOMAIN, UNKNOWN_AUTHOR, UNKNOWN_CHANNEL, UNKNOWN_SHOW];
/** Segments are the panel's timings; more than this would dwarf the response. */
const MAX_SEGMENTS = 1_500;

/** One sentence on the show, cached per name for as long as a domain or channel backstory. */
async function showBackstory(
  show: string,
  title: string,
  apiKey: GeminiAccess,
  lang: string
): Promise<{ text: string; cached: boolean; costDollars: number }> {
  const ref = db.collection("shows").doc(sha1(`${lang}\n${show.toLowerCase().replace(/\s+/g, " ").trim()}`));
  const snap = await ref.get();
  if (snap.exists) {
    const d = snap.data()!;
    if (Date.now() - (d.createdAt as number) < DOMAIN_TTL_MS) {
      return { text: cleanText(d.text as string), cached: true, costDollars: 0 };
    }
  }
  const prompt =
    `For the podcast "${show}" (example episode: "${title}"), write one sentence of at most 30 ` +
    `words on who makes it, what it covers, and its standing today. ` +
    `Rely only on what you know; if unknown, reply exactly (verbatim, in English): ${UNKNOWN_SHOW}${languageLine(lang)}`;
  const r = await geminiVia(DOMAIN_MODEL, prompt, { temperature: 0, maxOutputTokens: 120 }, apiKey);
  const text = cleanText(r.text) || UNKNOWN_SHOW;
  await ref.set({ text, show, model: DOMAIN_MODEL, createdAt: Date.now() });
  return { text, cached: false, costDollars: r.costDollars };
}

/**
 * A podcast is enriched from its episode, which is a second call to the mini and the only way
 * to learn its duration — §4.4's search results carry `durationSec: null`. The episode is
 * fetched here rather than at search time so a result nobody looks at costs nothing, and the
 * client paces these one at a time against the mini's 8 s gap.
 *
 * §4.5's distinction is load-bearing: `transcript: null` means the page has none, which is
 * `access: unknown` and a summary from the search snippet; a transcript with `segments: null`
 * is a full transcript whose panel falls back to proportional jump links.
 */
export async function enrichPodcast(
  url: string,
  query: string,
  title: string,
  meta: PodcastMeta,
  geminiKey: GeminiAccess
,
  lang: string
): Promise<PodcastResult> {
  let episode = null;
  try {
    episode = (await obEpisode(url)).episode;
  } catch (e) {
    console.warn("tapesearch episode failed", url, e instanceof Error ? e.message : e);
  }

  const transcript = episode?.transcript ?? null;
  const text = transcript?.text?.trim() || null;
  const words = transcript?.wordCount ?? (text ? countWords(text) : 0);
  const durationSec = episode?.durationSec ?? null;
  const show = episode?.show || meta.show;
  // A duration the mini states goes to `lengths/` (tier "stated", source Tapesearch), so a later
  // search has it free — before any Apple call — and a later trial has truth for podcasts, which
  // had none (PLAN, "Every hit gets a length"). Keyed by the show the hit carried (`meta.show`),
  // which is what the page sends `estimateLength`; the mini's own spelling only when it carried none.
  const keyShow = meta.show || show;
  if (durationSec && durationSec > 0 && keyShow) {
    await writeStatedLength({ kind: "podcast", title, show: keyShow, url }, durationSec / 60, { name: "Tapesearch", url }, { store: firestoreLengths, now: Date.now }).catch((e) =>
      console.warn("stated length write failed", url, e instanceof Error ? e.message : e)
    );
  }

  // The transcript lives in pages/ like any other text, so the card's panel reads it through
  // the same `pageText` callable a video's does, and a second look costs nothing.
  if (text) {
    await storePage(url, title, text, "onebrowser").catch((e) =>
      console.warn("storePage podcast failed", url, e instanceof Error ? e.message : e)
    );
  }

  const [back, pg] = await Promise.allSettled([
    show ? showBackstory(show, title, geminiKey, lang) : Promise.resolve(null),
    podcastSummary(url, query, title, show, text, words, durationSec, geminiKey, lang),
  ] as const);
  if (back.status === "rejected") console.error("showBackstory failed", show, back.reason);
  if (pg.status === "rejected") console.error("podcastSummary failed", url, pg.reason);

  const costDollars =
    (back.status === "fulfilled" ? (back.value?.costDollars ?? 0) : 0) +
    (pg.status === "fulfilled" ? pg.value.costDollars : 0);
  const calls =
    (back.status === "fulfilled" && back.value && !back.value.cached ? 1 : 0) +
    (pg.status === "fulfilled" && !pg.value.cached ? 1 : 0);

  const segments = transcript?.segments ?? null;
  return {
    domainSummary: back.status === "fulfilled" ? (back.value?.text ?? null) : null,
    page: pg.status === "fulfilled" ? pg.value.page : null,
    transcriptWords: text ? words : 0,
    transcriptPreview: pg.status === "fulfilled" ? pg.value.transcriptPreview : undefined,
    durationSec,
    segments: segments ? segments.slice(0, MAX_SEGMENTS) : null,
    segmentsOmitted: transcript?.segmentsOmitted === true || (segments?.length ?? 0) > MAX_SEGMENTS,
    audioUrl: episode?.audioUrl ?? null,
    costDollars,
    calls,
  };
}

async function podcastSummary(
  url: string,
  query: string,
  title: string,
  show: string | undefined,
  text: string | null,
  words: number,
  durationSec: number | null,
  geminiKey: GeminiAccess
,
  lang: string
): Promise<PageSummaryResult & { transcriptPreview?: string }> {
  const ref = db.collection("summaries").doc(podcastKey(lang, url, query, !!text));
  const snap = await ref.get();
  const prior = priorSummary(snap.data(), Date.now(), SUMMARY_TTL_MS);
  if (prior.fresh) {
    const d = snap.data()!;
    {
      return {
        page: d.page as PageSummary,
        venue: null,
        cached: true,
        costDollars: 0,
        transcriptPreview: (d.transcriptPreview as string) ?? undefined,
      };
    }
  }

  const body = text
    ? `TRANSCRIPT (${words} words, machine-made so punctuation and names may be wrong):\n${text.slice(0, 24_000)}`
    : `No transcript is available for this episode. This is the search snippet only:\n${title}`;
  const minutes = durationSec ? Math.round(durationSec / 60) : null;

  const prompt = `You annotate a search results page. The user searched for: "${query}".
This result is a PODCAST EPISODE${show ? ` of "${show}"` : ""}${minutes ? `, ${minutes} minutes long` : ""}.

Title: ${title}

${body}
${languageLine(lang)}
Return JSON:
- "title": the episode's title as a human would cite it, at most 120 characters.
${TITLE_TRANSLATION}
- "pageType": always "podcast".
- "access": always "full"; it is overridden from whether a transcript was available.
- "estimatedFullWords": always 0; an episode's length is its runtime.
- "summary": exactly two sentences, at most 50 words total, plain and concrete.
  * Sentence 1: what the episode actually covers and its specific angle.
  * Sentence 2: a concrete detail — who is speaking, the case or period treated, or what it
    offers a general treatment would not.
  * ${NAMING_RULE} ${
    text ? "" : "Say only what the title supports; do not invent content."
  }`;

  const r = await geminiVia(
    PAGE_MODEL,
    prompt,
    {
      temperature: 0,
      maxOutputTokens: 300,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          titleLang: { type: "STRING" },
          titleTranslated: { type: "STRING" },
          pageType: { type: "STRING" },
          access: { type: "STRING", enum: ["full", "paywalled", "limited"] },
          estimatedFullWords: { type: "INTEGER" },
          summary: { type: "STRING" },
        },
        required: ["title", "titleLang", "titleTranslated", "pageType", "access", "estimatedFullWords", "summary"],
      },
    },
    geminiKey
  );

  let page: PageSummary;
  try {
    const parsed = JSON.parse(r.text) as Partial<PageSummary>;
    page = {
      title: cleanText(String(parsed.title ?? "")).slice(0, 120) || title,
      ...titleFields(parsed),
      pageType: "podcast",
      // §4.5: no transcript at all is a different fact from an empty one.
      access: text ? "full" : "unknown",
      estimatedFullWords: 0,
      summary: cleanText(String(parsed.summary ?? "")).slice(0, 600),
    };
  } catch {
    return { page: null, venue: null, cached: false, costDollars: r.costDollars };
  }
  const preview = text
    ? { transcriptPreview: `${firstWords(text, 50)}…` }
    : {};
  await ref.set(countingRewrite({ page, url, query, ...preview, model: PAGE_MODEL }, prior, Date.now()));
  return { page, venue: null, cached: false, costDollars: r.costDollars, ...preview };
}
