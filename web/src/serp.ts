/**
 * What the reader sees, and what it costs to get there.
 *
 * Two questions live here: whether a second round of grading may be bought, and how the ordered
 * list is cut into pages. They are next to each other because both are about the round-2 pool and
 * neither is about a single hit's verdict, which is `order.ts`.
 */
import { chunk } from "./pages.ts";
import type { Settings } from "./types";

/**
 * How many graded results make a second round worth paying for. Equal to `PAGE_SIZE` today —
 * a reader who cannot see the whole list on one page is the case refinement helps — but it is a
 * spending decision and lives here rather than being borrowed from pagination.
 */
export const ROUND2_MIN_GRADED = 10;

/**
 * **Whether round 2 may run at all.**
 *
 * Four conditions, and each rules out a way of paying for nothing:
 *
 * - `order === "graded"` — round 2 produces a couplet `relevance` and `longest` never look at.
 *   Their comparators carry no grade term, so a verdict bought under them is bought for a sort that
 *   will not consult it. This is the **negative path**: they must not reach the call, not reach it
 *   and discard.
 * - `complete` — a pool chosen from a partial result list is a different pool.
 * - `measured` — **nothing still in flight, not everything succeeded.** The selection orders the
 *   boundary group by length and lengths arrive from the browser's measurement pass, so selecting
 *   while they land yields a different forty a moment later, which hashes differently: one search
 *   buys two rounds and shows whichever raced. But a *failed* measurement is settled, not pending,
 *   and requiring success would let one permanently failing source block round 2 for ever on that
 *   search, silently, with the reader seeing round-1 order and no sign anything was withheld. A
 *   length that never arrived travels as `null` and sorts as unknown, not as zero minutes.
 * - more results than a page — with a fixed forty the old "top group exceeds one page" trigger no
 *   longer refers to anything, but a result set that fits on one page has no ordering to refine.
 */
export function shouldRunRound2(opts: {
  order: Settings["order"];
  complete: boolean;
  measured: boolean;
  /**
   * **The whole graded set, never the slider's current view.**
   *
   * If this were the filtered count, narrowing the time slider below a page would suppress round 2
   * and widening it again would **buy a round mid-session** — spend triggered by dragging a control,
   * which is the shape users are right to be alarmed by. And the pool would shift with every drag,
   * so `poolHash` would churn and the cache would never hit. The slider is a view over results, not
   * a redefinition of what was searched, for the same reason `relevance` ranks over everything
   * rather than over a window.
   */
  gradedCount: number;
  /**
   * **A spend gate, not a layout one.** This was `pageSize`, which meant a paid model call was
   * triggered by a pagination constant: raising the page to 20 would have silently stopped round 2
   * for every search with 11-20 graded results, and the change would have looked like a layout
   * tweak. It equals `PAGE_SIZE` today because "more than a page" is a good reason to refine, but
   * the two are separate decisions and one of them costs money.
   */
  minGraded: number;
}): boolean {
  if (opts.order !== "graded") return false;
  if (!opts.complete) return false;
  if (!opts.measured) return false;
  return opts.gradedCount > opts.minGraded;
}

/**
 * The pages: ten at a time, then each page re-sorted by length.
 *
 * **Both halves are the user's instruction and the order of the two is the whole of it.** The list
 * arrives sorted by `gradedKey` — couplet rank first — and chunking it decides *which* ten a hit
 * shares a page with: "this sorting determines which 10 go on page 1 through page 4". Re-sorting
 * each page by minutes then decides where it sits *on* that page, so the longest of the ten leads
 * even when its couplet is the worst of the ten. Sorting before the chunk instead would let length
 * choose the page, which is precisely the bug this replaces.
 *
 * The re-sort is stable, so two hits of equal length keep their couplet order — the only place the
 * grade still shows through inside a page.
 *
 * `relevance` and `longest` are chunked and left alone: position must mean fused rank, or a
 * monotonic list, and a per-page re-sort by length is a no-op for one and a lie for the other.
 *
 * Nothing can be dropped here. The old grouped version filtered by a group key and appended
 * whatever it failed to place, because a filter is a thing rows fall out of; a chunk is not, so
 * count in equals count out by construction rather than by a rescue clause.
 */
export function pagesFor<T>(
  items: T[],
  opts: {
    order: Settings["order"];
    minutesOf: (t: T) => number;
    pageSize: number;
  }
): T[][] {
  const pages = chunk(items, opts.pageSize);
  if (opts.order !== "graded") return pages;
  return pages.map((page) => [...page].sort((a, b) => opts.minutesOf(b) - opts.minutesOf(a)));
}

/**
 * Whether the page says the order was refined.
 *
 * A passive notice, added when round 2 stopped being offered and started applying itself: the old
 * line was both an offer and a notice, and removing it removed both, so a reader mid-page saw the
 * order change with nothing saying why.
 *
 * **`pageCount > 1` is a correctness condition, not a layout one**, though it happens to serve
 * both. It reads as "only render in the row that already exists, so nothing below it moves" — true,
 * and the reason it is safe to say that is that **a single page has no reorder to announce.** With
 * one page `pagesFor` sorts it by length regardless of couplet, so applying round 2 moves nothing
 * except the order of hits that tie on minutes. The notice is absent exactly where the thing it
 * would report did not visibly happen.
 *
 * If the page ever stops re-sorting by length, that reasoning dies and this becomes a notice that
 * hides a real reorder. The condition would then need to be reserved height instead.
 */
export function showsRefinedNotice(opts: {
  order: Settings["order"];
  /** Verdicts in hand. Zero while the round is in flight, and for ever when the gate said no. */
  round2Count: number;
  pageCount: number;
}): boolean {
  return opts.order === "graded" && opts.round2Count > 0 && opts.pageCount > 1;
}
