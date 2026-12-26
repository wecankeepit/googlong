/**
 * How a domain search's rows are ordered — the app's own two-letter rule, not a second one.
 *
 * A domain search grades twice like a graded SERP: round 1 against the whole corpus, round 2 the
 * top forty against each other (functions/src/noragsearch.ts). The pair is read exactly as
 * `order.ts` reads it — tier, then the worse of the two letters, then the better — through
 * `coupletKey` itself, so the rule lives in one place.
 *
 * That matters most when the whole field is weak. Round 2 grades the finalists *against each
 * other*, so an F among Fs can come back A; the worse-letter-first key keeps it at F, because one
 * judge's A is not a majority. The fixture measures this with a query the corpus holds nothing for
 * (PLAN.md, "noragsearch").
 *
 * The decision reader (functions/src/noragDecide.ts) has no finalists: its second letter is a second
 * opinion on a page the first model was unsure of. There the first key, "judged twice before judged
 * once", would put the doubtful pages on top of the certain ones, so it is left out (`finalists`).
 */
import { coupletKey, coupletOf } from "./order.ts";

export interface DomainRowLike {
  id: string;
  grade: string;
  grade2?: string;
  words: number;
}

/** Ascending, best first: finalists before the rest, majority grade, gauge, longest, id. */
export function domainKey(r: DomainRowLike, finalists = true): [number, number, number, number] {
  const tier = finalists && !r.grade2 ? 1 : 0;
  const [majority, gauge] = coupletKey(r.grade, r.grade2);
  return [tier, majority, gauge, -r.words];
}

export function orderDomainRows<T extends DomainRowLike>(rows: T[], finalists = true): T[] {
  return [...rows].sort((a, b) => {
    const ka = domainKey(a, finalists);
    const kb = domainKey(b, finalists);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
    return a.id.localeCompare(b.id);
  });
}

const LETTERS = ["", "A", "B", "C", "D", "F"];

/** The majority grade as a letter: the worse of the two, or the one grade a single judge gave. */
export function majorityOf(r: DomainRowLike): string {
  return LETTERS[coupletKey(r.grade, r.grade2)[0]] ?? "-";
}

/** `A`, `A/C` and so on, for the chip: better first, as a person writes a split verdict. */
export function coupletLabel(r: DomainRowLike): string {
  return coupletOf(r.grade, r.grade2);
}

/** The top group: majority grade A, in order. */
export function topGroup<T extends DomainRowLike>(rows: T[]): T[] {
  return orderDomainRows(rows).filter((r) => majorityOf(r) === "A");
}

/** What the page shows: majority A, then majority B, in the order above. */
export function shownRows<T extends DomainRowLike>(rows: T[], finalists = true): T[] {
  return orderDomainRows(rows, finalists).filter((r) => {
    const m = majorityOf(r);
    return m === "A" || m === "B";
  });
}
