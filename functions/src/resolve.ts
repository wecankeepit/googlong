import { isProvisionalUrl, normalizeUrl, PROVISIONAL_SCHEME } from "./common.js";
import type { SourceResult } from "./adapters/types.js";

/**
 * Turning a row we can reach into a row we can place.
 *
 * Google resolves its destinations server-side now, so a results page carries titles, snippets and
 * **no links**. With `accept_unlinked` those rows arrive with a `resolveToken` instead, and this
 * module decides which tokens are worth spending a request on and what happens to the rows whose
 * tokens we never spend.
 *
 * **Why resolution happens before the merge, not after it.** The obvious design is to resolve only
 * the rows that survive dedupe — but dedupe is keyed on the URL, and the URL is what resolution
 * produces. A provisional key cannot collide with the same page found by another engine, so every
 * token row would dedupe as unique and RRF would count one document as two, losing the agreement
 * bonus for exactly the rows that needed it. `displayedUrl` cannot stand in: in the mirrored
 * example it reads `90+ comments · 8 months ago` for a row that resolves to reddit.com.
 *
 * **And why grading is downstream of both.** Grading is comparative-in-context — a candidate is
 * judged against the others in its binder — so a row resolved late and graded in a small batch is
 * not on the same scale as the rest.
 */

/** The token inside a provisional address, or null if this is a real URL. */
export function tokenOf(url: string): string | null {
  return isProvisionalUrl(url) ? url.trim().slice(PROVISIONAL_SCHEME.length) : null;
}

/**
 * Tokens worth spending a request on, in the engine's own rank order and capped at `batch`.
 *
 * Rank order rather than any judgment of our own: the row Google put first is the one most likely
 * to be worth an address, and we have nothing else to go on — a token carries no title-independent
 * signal, and the snippet is already in hand for every row whether or not we resolve it.
 */
export function pendingTokens(rows: SourceResult[], batch: number): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (out.length >= batch) break;
    const t = tokenOf(r.url);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * How many of these addresses were not in `landed`.
 *
 * The rule is **resolve-until-K-new-among-what-has-landed**, and every word of that is load-bearing.
 * Not "until K resolved" — resolving three rows every other engine already returned spends three
 * requests against a shared 60-an-hour lever and adds nothing to the page. And not "until K new"
 * either, which reads as a guarantee: `landed` is whatever has finished when this is called, so a
 * row counted new here may be one another source was about to supply.
 *
 * That is a deliberate trade, not an oversight. It **never over-spends** — the batch is the cap
 * either way — and its whole cost is an occasional wasted lookup. The strong form would need every
 * source to have returned first, which costs the guarantee that a source appears the moment its
 * own branch ends.
 */
export function countNew(byToken: Map<string, string>, landed: Set<string>): number {
  let n = 0;
  for (const url of byToken.values()) if (!landed.has(normalizeUrl(url))) n++;
  return n;
}

/**
 * Replace provisional addresses with the real ones, and say which rows are still without.
 *
 * **A row we could not resolve is dropped, not kept with its token.** It cannot be deduped against
 * anything, measured for reading time, graded, cached or opened — the address is the row's whole
 * identity downstream. Keeping it would put a card on the page whose link goes nowhere, which is
 * worse than the row not being there. The count is returned so the drop is reportable rather than
 * silent: this is the same rule as `relaxedDropped` and the unlinked counter, and for the same
 * reason — a silent drop is one nobody can check.
 */
export function applyResolved(
  rows: SourceResult[],
  byToken: Map<string, string>
): { rows: SourceResult[]; resolved: number; unresolved: number } {
  const out: SourceResult[] = [];
  let resolved = 0;
  let unresolved = 0;
  for (const r of rows) {
    const t = tokenOf(r.url);
    if (!t) {
      out.push(r);
      continue;
    }
    const url = byToken.get(t);
    if (!url) {
      unresolved++;
      continue;
    }
    resolved++;
    // The title falls back to the url when a row had none; a provisional address must not survive
    // into it, so it is rebuilt here rather than left pointing at `goto:…`.
    out.push({ ...r, url, title: r.title && !isProvisionalUrl(r.title) ? r.title : url });
  }
  return { rows: out, resolved, unresolved };
}

/**
 * The addresses **that have landed so far**, normalised, from the sources that came back linked.
 *
 * The name carries the partiality on purpose. The eleven sources run concurrently and this is read
 * inside one branch, so it is whatever has finished — not the search's full address set. Calling it
 * `knownUrls` invited the reading that it was everything we know, which is the shape of defect this
 * repo spent a night on: a true statement whose scope is the unchecked part. Authored knowingly is
 * still authored.
 */
export function landedUrls(bySource: Record<string, SourceResult[]>): Set<string> {
  const out = new Set<string>();
  for (const rows of Object.values(bySource)) {
    for (const r of rows) if (!isProvisionalUrl(r.url)) out.add(normalizeUrl(r.url));
  }
  return out;
}
