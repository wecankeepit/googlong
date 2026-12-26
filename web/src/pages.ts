/**
 * Chunking a sorted list into pages of ten.
 *
 * **A page is neither a grade tier nor a spread of lengths.** It is the next ten of one sorted
 * list, and the list's order is `gradedKey`'s: couplet rank first, length only inside a couplet.
 * `serp.ts` re-sorts each page by length after the chunking, which is what lets the longest of a
 * page lead it without letting length decide which page anything is on.
 *
 * **This file used to hold a second pagination rule and that rule was a live bug.** `paginate`
 * picked each page by maximin *dispersion* over minutes — the widest spread of consumption times —
 * on the reasoning that the members of one grade tier are an equivalence class among which no
 * distinction is judgment-based. The reasoning was sound and its precondition quietly stopped
 * holding: when tier tabs became page numbers, the caller began handing it every graded hit at
 * once, so dispersion became the whole ordering and an 18-hour F led page 1 while an A sat on
 * page 3. It is gone rather than repaired because the user's rule now orders the list end to end,
 * and a second way to paginate lying next to the first is how the next caller picks the wrong one.
 * Git remembers it: see `disperse`/`paginate` before 2026-09-14.
 */

/** Always ten, unless the whole list is shorter than that. */
export const PAGE_SIZE = 10;

/**
 * Plain chunks of ten, in the order given.
 *
 * Every order uses this now. Position on the page means fused rank under `relevance`, a monotonic
 * list under `longest`, and under `graded` it means the couplet order the grader produced — none
 * of which survives a page being *selected* rather than taken in sequence.
 */
export function chunk<T>(items: T[], size = PAGE_SIZE): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += size) pages.push(items.slice(i, i + size));
  return pages;
}
