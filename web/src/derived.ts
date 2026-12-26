import type { DeriveResponse } from "./types";

/**
 * When a search runs the derivation instead of the words that were typed.
 *
 * The case this exists for: 36 words of natural language went to eleven keyword engines, ten
 * returned nothing, and an index-shaped form of the same question had existed for three seconds by
 * the time the empty results came back. The derivation was already being computed — it was simply
 * never sent anywhere.
 */

/**
 * Inputs long enough to be worth deriving before searching.
 *
 * **A spending threshold, not a quality boundary, and not fitted to a curve** — there is no curve
 * to fit. Measured 2026-09-13 over 373 cached searches, the non-zero-source rate holds up to nine
 * terms (7–9: n=11, 88%, marginalia 100%) and past nine there are **two searches in the entire
 * cache**, one of them the case that prompted this. So the honest statement is *"longer than
 * anything we have seen work"*, with the n stated, rather than *"where results collapse"*.
 *
 * The trade it encodes is the one the user is paying: roughly three seconds on an input that
 * currently returns nothing is worth it; three seconds on a terse query that already works is not.
 * Terse input is therefore untouched — no call, no latency, no change.
 *
 * **Deliberately not `MAX_DERIVED_TERMS`.** That is a generous untuned backstop, and coupling a
 * behaviour to it would make it load-bearing — which is exactly the emergent-constant failure the
 * backstop was written loose to avoid.
 *
 * Revisit when the feature has produced its own data: every derived search records what each engine
 * was asked and what it returned, so the band this guesses at becomes measurable.
 */
export const DERIVE_MIN_TERMS = 10;

/** Quoted phrases count once, as they do against an index. Mirrors the server's `queryUnits`. */
export function inputUnits(input: string): number {
  const s = (input ?? "").trim();
  if (!s) return 0;
  let units = 0;
  const rest = s.replace(/"[^"]*"/g, () => {
    units++;
    return " ";
  });
  return units + rest.split(/\s+/).filter(Boolean).length;
}

export function shouldDeriveFor(input: string): boolean {
  return inputUnits(input) >= DERIVE_MIN_TERMS;
}

/**
 * The query a derivation says to run, or null to search the words as typed.
 *
 * **`queries[1]`, not `proposed[0]`.** They are usually the same string, and when they differ it is
 * because `siblingOf` rejected the proposal or `inheritOperators` changed it — so `queries[1]` is
 * the form that passed our own guard and carries the input's operators. Running `proposed[0]`
 * directly would search something the code declined to bless, and would drop a `-term` or a
 * `site:` the searcher wrote.
 *
 * `queries[0]` is always the input itself, which is the structural guarantee A10 makes; a
 * derivation that produced nothing usable has length 1 and this returns null.
 */
export function derivedQueryFrom(d: DeriveResponse | null): string | null {
  const q = d?.queries?.[1]?.trim();
  if (!q) return null;
  return q === d?.input?.trim() ? null : q;
}
