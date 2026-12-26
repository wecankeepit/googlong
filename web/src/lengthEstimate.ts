/**
 * Every hit gets a length (PLAN, "Every hit gets a length", 2026-11-25): the reader's side of the
 * estimates. A hit with no length of its own — nothing measured, nothing stated — takes, in order of
 * trust:
 *
 *   1. **stated** — a duration the source itself gave, kept in `lengths/` (the mini's Tapesearch
 *      episode route); shown without "≈", since it is the source's own figure;
 *   2. **catalogue** — the `estimateLength` callable's answer from Apple Podcasts, Open Library,
 *      OpenAlex, Crossref or Wikidata, with its evidence;
 *   3. **class** — the median of the hits of the same kind in this result set that have a length,
 *      when there are at least five, with the 10th and 90th percentiles as its range;
 *   4. **unknown** — "length unknown": shown in the main list, last by length, never hidden by the
 *      slider.
 *
 * The model's estimate from the listing (`estimatedFullWords` for a walled page) and OpenAlex's page
 * count for a paper are not here: `effectiveMinutes` already takes them and the card already marks
 * them. Nothing here ever replaces a measurement or a stated duration; it applies only where there is
 * no length at all.
 *
 * Pure and import-free (types only), so `test/lengthEstimate.test.mjs` runs it under Node directly.
 */
import type { SearchResultItem } from "./types";

/** What the `estimateLength` callable answers (functions/src/lengths.ts `LengthAnswer`). */
export interface LengthAnswer {
  unit: "minutes" | "words" | "pages";
  value: number;
  low: number;
  high: number;
  evidence: { source: string; what: string; url: string };
  matchedTitle: string;
  tier: "stated" | "catalogue";
}

export type EstimateState = { status: "pending" } | { status: "done"; answer: LengthAnswer | null } | { status: "error" };

export type EstimateTier = "stated" | "catalogue" | "class";

/** A length on the minutes axis that was not measured: a point to sort and notch by, and a range. */
export interface MinutesEstimate {
  tier: EstimateTier;
  /** Whole minutes: the notch and the sort key. */
  m: number;
  low: number;
  high: number;
  /** What the card names: "Apple Podcasts", "Open Library", "typical podcast". */
  label: string;
  /** The evidence, when there is a page to show it. */
  url: string | null;
  /** What the evidence says, for the card's hover: "number_of_pages_median 400". */
  what: string;
  /** The catalogue's own figure, for the card: "400 pages". Null when it was minutes. */
  pages: number | null;
}

/**
 * Words on a printed page. The book figure mirrors `WORDS_PER_PAGE` in functions/src/adapters/books.ts
 * (the one the server's book lengths use); the paper figure is the one `effectiveWords` already uses
 * for OpenAlex page ranges (20 pages × 450 = 9,000 against 8,717 measured).
 */
export const BOOK_WORDS_PER_PAGE = 300;
export const PAPER_WORDS_PER_PAGE = 450;

/** "Apple Podcasts search" → "Apple Podcasts": the card names the catalogue, not its endpoint. */
export function catalogueLabel(source: string): string {
  return source.replace(/\s+search$/i, "");
}

/**
 * A catalogue or stated answer on the minutes axis. Minutes as given; pages through the book or
 * paper constant, then words through the reader's wpm.
 */
export function answerMinutes(a: LengthAnswer, kind: SearchResultItem["kind"], wpm: number): MinutesEstimate {
  const perPage = kind === "book" ? BOOK_WORDS_PER_PAGE : PAPER_WORDS_PER_PAGE;
  const toMin = (v: number) => (a.unit === "minutes" ? v : a.unit === "pages" ? (v * perPage) / wpm : v / wpm);
  return {
    tier: a.tier,
    m: Math.max(0, Math.round(toMin(a.value))),
    low: Math.max(0, Math.floor(toMin(a.low))),
    high: Math.max(0, Math.ceil(toMin(a.high))),
    label: a.tier === "stated" ? a.evidence.source : catalogueLabel(a.evidence.source),
    url: /^https?:\/\//.test(a.evidence.url) ? a.evidence.url : null,
    what: a.evidence.what,
    pages: a.unit === "pages" ? Math.round(a.value) : null,
  };
}

/**
 * The fields `estimateLength` reads (functions/src/lengthLookup.ts `HitFields`), from a hit. The
 * server identifies the hit from these alone, so the page and the server agree on what it is.
 */
export function hitFields(r: SearchResultItem) {
  return {
    kind: r.kind ?? null,
    source: r.source,
    title: r.title,
    url: r.url,
    show: r.show ?? null,
    author: r.author,
    venue: r.venue ?? null,
    year: r.year ?? null,
    publishedDate: r.publishedDate,
    doi: r.doi ?? null,
    film: r.film
      ? { title: r.film.title, year: r.film.year, season: r.film.season ?? null, episode: r.film.episode ?? null, wikidata: r.film.wikidata ?? null }
      : null,
  };
}

/** The fewest hits with a length that a class figure is drawn from. */
export const CLASS_MIN = 5;

/** The value at quantile `q` of an ascending list, linearly between neighbours. */
function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * The class figure: the median of the minutes given, with the 10th and 90th percentiles as its range;
 * null under `CLASS_MIN`. Whole minutes, the range rounded outwards.
 */
export function classFigure(minutes: number[]): { m: number; low: number; high: number } | null {
  if (minutes.length < CLASS_MIN) return null;
  const s = [...minutes].sort((a, b) => a - b);
  return { m: Math.round(quantile(s, 0.5)), low: Math.floor(quantile(s, 0.1)), high: Math.ceil(quantile(s, 0.9)) };
}

/** "typical podcast": what a class figure is called on a card. */
export function classLabel(kind: SearchResultItem["kind"]): string {
  const noun: Record<string, string> = { podcast: "podcast", video: "video", paper: "paper", book: "book", film: "film", broadcast: "broadcast", audio: "recording" };
  return `typical ${noun[kind ?? ""] ?? "page"}`;
}

/** The class a hit's figure is drawn from: its kind, or a page. */
export const classOf = (r: Pick<SearchResultItem, "kind">): string => r.kind ?? "page";

/**
 * **The range rule** (the manager's design of 2026-11-25, not yet ruled on by the user): an estimate
 * is hidden by the length filter only when its whole [low, high] lies outside the window. One that
 * straddles an edge stays, because it may be inside.
 */
export function outsideWindow(low: number, high: number, floor: number | null, ceiling: number | null): boolean {
  return (floor !== null && high < floor) || (ceiling !== null && low > ceiling);
}

/** A measured hit, as today: outside when its minutes are. */
export function measuredOutside(m: number, floor: number | null, ceiling: number | null): boolean {
  return m < (floor ?? -Infinity) || m > (ceiling ?? Infinity);
}

/** Minutes for a hit whose length is not known at all: sorts last by length, is not a notch. */
export const UNKNOWN_MINUTES = -1;

/** A hit's place on the length axis: a measurement, an estimate, or unknown. */
export interface LengthRow {
  r: SearchResultItem;
  m: number;
  w: number;
  rank: number;
  /** Null for a measurement and for unknown. */
  est: MinutesEstimate | null;
}

/**
 * Whether the length filter hides a row: a measurement by its minutes, an estimate by its range,
 * unknown never.
 */
export function lengthOutside(row: Pick<LengthRow, "m" | "est">, floor: number | null, ceiling: number | null): boolean {
  if (row.est) return outsideWindow(row.est.low, row.est.high, floor, ceiling);
  if (row.m < 0) return false;
  return measuredOutside(row.m, floor, ceiling);
}

/**
 * The rows of one result set: each hit with its length if it has one (`minutesOf`), else its stated
 * or catalogue answer, else its class figure once nothing is pending for it, else unknown. The class
 * figures are drawn from the hits that have a length of their own, never from estimates.
 */
export function lengthRows(
  results: SearchResultItem[],
  d: {
    minutesOf: (r: SearchResultItem) => number | null;
    wordsOf: (r: SearchResultItem) => number | null;
    estimates: Record<string, EstimateState | undefined>;
    /** Still measuring, annotating or asking a catalogue: no class figure yet. */
    pending: (r: SearchResultItem) => boolean;
    wpm: number;
  }
): LengthRow[] {
  const own = results.map((r) => d.minutesOf(r));
  const byClass = new Map<string, number[]>();
  results.forEach((r, i) => {
    const m = own[i];
    if (m === null) return;
    const k = classOf(r);
    byClass.set(k, [...(byClass.get(k) ?? []), m]);
  });
  const figures = new Map<string, ReturnType<typeof classFigure>>();
  for (const [k, ms] of byClass) figures.set(k, classFigure(ms));
  return results.map((r, rank) => {
    const m = own[rank];
    if (m !== null) return { r, m, w: d.wordsOf(r) ?? 0, rank, est: null };
    const st = d.estimates[r.url];
    if (st?.status === "done" && st.answer && st.answer.value > 0) {
      const est = answerMinutes(st.answer, r.kind, d.wpm);
      return { r, m: est.m, w: 0, rank, est };
    }
    const fig = d.pending(r) ? null : figures.get(classOf(r));
    if (fig) {
      const est: MinutesEstimate = {
        tier: "class",
        m: fig.m,
        low: fig.low,
        high: fig.high,
        label: classLabel(r.kind),
        url: null,
        what: `median of the ${classOf(r)} hits here with a length; 10th–90th percentile ${fig.low}–${fig.high} min`,
        pages: null,
      };
      return { r, m: fig.m, w: 0, rank, est };
    }
    return { r, m: UNKNOWN_MINUTES, w: 0, rank, est: null };
  });
}
