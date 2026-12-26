/**
 * One page per grade, the way a search engine pages ten blue links — except a page here is a
 * grade rather than a fixed count. The user: *"split up the A B C D F results into separate
 * pages along lines similar to how google separates pages of 10 blue links into 1 2 3 4 5"*.
 *
 * A tab is a tier, so the sizes are uneven on purpose: a search with ten A results and
 * twenty-four F results has a short first page and a long last one. That is the information —
 * the shape of the tabs is the shape of the answer.
 */
import type { SearchResultItem, Verdict } from "./types";

/** Grade order, with ungraded last. Ungraded is not an F; it is a hit nothing judged. */
export const TIER_ORDER = ["A", "B", "C", "D", "F", "-"] as const;
export type Tier = (typeof TIER_ORDER)[number];

const GRADED: ReadonlySet<string> = new Set(["A", "B", "C", "D", "F"]);

export const UNGRADED_TIER: Tier = "-";

/** The tab a result belongs on. Exactly one, always. */
export function tierOf(r: SearchResultItem, grades: Record<string, Verdict>): Tier {
  const g = grades[r.url]?.grade;
  return g && GRADED.has(g) ? (g as Tier) : UNGRADED_TIER;
}

export interface TierTab {
  tier: Tier;
  label: string;
  count: number;
}

/**
 * The tabs to show, in grade order, empty tiers omitted.
 *
 * **No tabs at all until something is graded.** While the search is streaming there are no
 * grades, and a single "ungraded" tab over the whole list would be a page break that divides
 * nothing — worse, it would appear and then move under the reader as verdicts land. So an
 * ungraded-only list returns no tabs and renders as one page.
 */
export function tierTabs(
  results: SearchResultItem[],
  grades: Record<string, Verdict>
): TierTab[] {
  const counts = new Map<Tier, number>();
  for (const r of results) {
    const t = tierOf(r, grades);
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const graded = TIER_ORDER.filter((t) => t !== UNGRADED_TIER && (counts.get(t) ?? 0) > 0);
  if (graded.length === 0) return [];
  const tabs: TierTab[] = graded.map((t) => ({ tier: t, label: t, count: counts.get(t) ?? 0 }));
  const ungraded = counts.get(UNGRADED_TIER) ?? 0;
  if (ungraded > 0) tabs.push({ tier: UNGRADED_TIER, label: "ungraded", count: ungraded });
  return tabs;
}

/**
 * Which tab to open on: the best non-empty one. The reader came for an answer, so the page
 * starts where the answers are, not on an empty A.
 */
export function defaultTier(tabs: TierTab[]): Tier | null {
  return tabs.length > 0 ? tabs[0].tier : null;
}

/**
 * The tab to show, given what the reader last chose. Their choice is kept while it still names
 * a non-empty tab — "fetch 10 more" must not move them off the page they are reading — and
 * otherwise falls back to the default.
 */
export function resolveTier(tabs: TierTab[], chosen: Tier | null): Tier | null {
  if (chosen !== null && tabs.some((t) => t.tier === chosen)) return chosen;
  return defaultTier(tabs);
}

/** A tier name from a URL, or null when it names nothing. */
export function parseTier(raw: string | null): Tier | null {
  const t = (raw ?? "").trim().toUpperCase();
  if (t === "UNGRADED" || t === "-") return UNGRADED_TIER;
  return (TIER_ORDER as readonly string[]).includes(t) ? (t as Tier) : null;
}
