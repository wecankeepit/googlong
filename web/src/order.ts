/**
 * How a graded SERP is ordered.
 *
 * This lives apart from the component for one reason: it is the only part of grading that can
 * be wrong without anything failing. A grader that returns nonsense is visible on the page; a
 * comparator with two clauses the wrong way round produces a list that merely feels off, and
 * "feels off" is not something anyone reports. So it is a pure function over a tuple, and it
 * has a fixture.
 */
import type { SearchResultItem, Verdict } from "./types";

/**
 * Lower is better. The table lives here rather than beside the types because it is not a
 * description of a grade, it is the ordering itself — and it is imported by a test that runs
 * outside the bundler, where a value import would have to resolve on disk.
 */
export const GRADE_RANK: Record<string, number> = { A: 1, B: 2, C: 3, D: 4, F: 5 };
/** Ungraded sorts below F: not knowing is not the same as knowing it is bad. */
export const UNGRADED_RANK = 99;


/** Ascending, best first: the majority grade, then the gauge. Ungraded sorts below F on both. */
export function coupletKey(a: string | undefined, b: string | undefined): [number, number] {
  const ranks = [a, b]
    .filter((g): g is string => !!g && g in GRADE_RANK)
    .map((g) => GRADE_RANK[g])
    .sort((x, y) => x - y);
  // One judge is a legal input — a hit the second round graded and the first did not, or the
  // reverse. Its own grade is both the majority grade and the gauge, which is what a unanimous
  // pair would give, and is the only reading that does not invent a second opinion.
  if (ranks.length === 0) return [UNGRADED_RANK, UNGRADED_RANK];
  if (ranks.length === 1) return [ranks[0], ranks[0]];
  return [ranks[1], ranks[0]];
}

/**
 * The couplet as a label: better grade first, `A/C`, and one letter when the judges agree.
 *
 * Presentation and tests only — **the ordering is `coupletKey`**, and this reads in the opposite
 * direction from it on purpose, because `A/C` is how a person writes a split verdict. Nothing may
 * sort by this string.
 */
export function coupletOf(a: string | undefined, b: string | undefined): string {
  const pair = [a, b].filter((g): g is string => !!g && g in GRADE_RANK);
  if (pair.length === 0) return "";
  if (pair.length === 1 || pair[0] === pair[1]) return pair[0];
  return pair.sort((x, y) => GRADE_RANK[x] - GRADE_RANK[y]).join("/");
}

/** A result with the numbers the list already computed for it. */
export interface Row {
  r: SearchResultItem;
  /** Reading, watching or listening minutes. */
  m: number;
  /** Words, which order pages inside one minute bucket. */
  w: number;
  /** Arrival position in the merged list — the last stable tiebreak. */
  rank: number;
}

/**
 * Ascending, best first:
 *
 *   1. **tier** — judged twice, judged once, not judged. A hit outside the pool sorts after every
 *      member of it, an A after an F/F, which is the user's rule and not an accident: the pool is
 *      the forty the second round was bought for, and being in it is itself the first judgement.
 *      The tier is also what lets the two clauses below mean one thing for a hit two judges saw
 *      and another for a hit one judge saw, without either ever being compared to the other.
 *   2. **the majority grade** — the worse of the two, per `coupletKey`.
 *   3. **the gauge** — the better of the two, which separates couplets sharing a majority grade.
 *   4. books that are not the named work, once some book is — secondary literature about a
 *      book is not the book.
 *   5. minutes, longest first. Inside one couplet this is the app's own axis: of two things worth
 *      the same, the longer one is the one you came here to find.
 *   6. words, longest first, which separates pages that round to the same minute.
 *   7. the engines' fused rank, then arrival order, so the sort is total and stable.
 *
 * **This key decides which page a hit lands on, not where it sits on that page.** `pagesFor`
 * chunks this order into tens and then re-sorts each page by length; see `serp.ts`.
 */
export function gradedKey(
  row: Row,
  grades: Record<string, Verdict>,
  namedBookPresent: boolean,
  /**
   * The second round's verdicts, empty until the round returns and empty for ever under any order
   * but `graded`. Membership is what defines the top tier — a hit here was in the pool — so an
   * empty map is not a neutral input: it puts every graded hit in tier 1 and orders by the round-1
   * letter, which is exactly the interim the reader sees while the round is in flight.
   */
  round2: Record<string, Verdict> = {}
): [number, number, number, number, number, number, number, number] {
  const g1 = grades[row.r.url]?.grade;
  const g2 = round2[row.r.url]?.grade;
  const tier = g2 ? 0 : g1 ? 1 : 2;
  // One expression for all three tiers: a hit only round 1 saw has its letter as both the majority
  // grade and the gauge, which is what `coupletKey` returns for a single judge. The tier above
  // already keeps the tiers apart, so this needs no branch of its own.
  const [majority, gauge] = coupletKey(g1, g2);
  const fused = typeof row.r.relevanceRank === "number" ? row.r.relevanceRank : Number.MAX_SAFE_INTEGER;
  return [
    tier,
    majority,
    gauge,
    namedBookPresent && row.r.kind === "book" && !row.r.workMatch ? 1 : 0,
    -row.m,
    -row.w,
    fused,
    row.rank,
  ];
}

export function compareGraded(
  a: Row,
  b: Row,
  grades: Record<string, Verdict>,
  namedBookPresent: boolean,
  round2: Record<string, Verdict> = {}
): number {
  const ka = gradedKey(a, grades, namedBookPresent, round2);
  const kb = gradedKey(b, grades, namedBookPresent, round2);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
  return 0;
}

/**
 * The grade spread as one line: "A 10 · B 8 · C 5 · D 14 · F 24".
 *
 * Shared by the footer and the print header so the two cannot disagree. The letters are listed
 * in grade order — the same order `GRADE_RANK` sorts by — with the dash for ungraded last, and
 * empty buckets are left out rather than printed as zeroes.
 */
export function gradeSpread(distribution: Record<string, number>): string {
  return ["A", "B", "C", "D", "F", "-"]
    .filter((g) => (distribution[g] ?? 0) > 0)
    .map((g) => `${g} ${distribution[g]}`)
    .join(" · ");
}
