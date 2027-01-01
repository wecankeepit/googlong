/**
 * What round 1 hands to round 2.
 *
 * **The input size is the invariant, not the grade boundary.** That is the user's decision and it
 * is the answer to what the four-arm experiment found: the top grade group moves by up to half
 * between two arbitrary poolings, so a design whose first move is "take the top group" rests on a
 * set that is not stable. A fixed count of twenty does not care where the A/B line falls.
 *
 * The rule, from the user: *"sending top 20 from round1 to round2 (where selection of the subset
 * from the lowest group that spans the 20 is according to length, longest first) probably makes
 * more sense than always choosing 1 or always choosing 2."*
 */
import { gradeEntries, type GradeEntriesOpts, type Grade, type Verdict } from "./grade.js";
import type { GeminiAccess } from "./geminiRoute.js";

/**
 * Forty.
 *
 * The user named twenty — *"probably makes more sense"*, provisional by their own phrasing — and
 * the measurement says forty serves the property they were reaching for. The threshold churn exists
 * only because the cap is **smaller than the top group**, which runs 37–49 on the searches measured:
 * at twenty the selection is *less* stable than the group it comes from (J 0.600 and 0.290 against
 * the group's 0.814 and 0.508), because membership and position-relative-to-the-cut both have to
 * hold still. At forty the cap barely binds and selection stability returns to 0.739 and 0.481 —
 * the threshold variance almost entirely gone.
 *
 * **The expected trade did not appear.** Both of us assumed a wider pool would flatten the judgment.
 * Forty discriminates *more* on one search (42% in the top group against 55%) and *less* on another
 * (60% against 30%): the query-to-query variance swamps the cap. *Narrow the pool to sharpen the
 * judgment* is true of round 1 versus round 2 and **not** true within round 2's own sizing.
 *
 * Cost is not a consideration — roughly $0.0009 against twenty's $0.00046.
 */
export const ROUND2_SIZE = 40;

/** Best first. Ungraded is not a grade and never reaches round 2. */
const GRADE_ORDER: Grade[] = ["A", "B", "C", "D", "F"];

export interface Round2Item {
  url: string;
  grade: Grade;
  /**
   * Consumption minutes — the app's one axis, so the tie breaks on what everything else sorts by.
   *
   * **`null` means unknown, and is not the same as zero.** 42.5% of candidates are `needsText` and
   * measured in the browser, through sources that fail routinely, so a length that never arrived is
   * a real and recurring state. Calling it zero would assert the item is the shortest thing in the
   * pool — the assumption most likely to be wrong in the direction that matters, since the rule
   * exists to give the longest items the finer judgment.
   */
  minutes: number | null;
}

/**
 * How the boundary group is cut: longest first.
 *
 * **Isolated deliberately.** Selecting longest-first biases round 2's input toward long items, and
 * the chunking rule downstream wants each page to maximise time *spread* — so on a search where the
 * boundary group supplies most of the twenty, page 1 may have no genuinely short option, because
 * the short ones never entered round 2. The user's rule is coherent as it stands: the longest items
 * are where a reader's time is most at risk, so they earn the finer judgment. This is one function
 * with the length rule inside it so that swapping in a spread-maximising selector later is a change
 * of one argument rather than surgery.
 */
export function longestFirst<T extends Round2Item>(group: T[], take: number): T[] {
  // Unknown lengths sort last, and that is a decision rather than arithmetic. We cannot claim an
  // unmeasured item is long; admitting it ahead of a known-long one would displace a candidate we
  // know deserves the slot. So it goes last — but as `null`, visibly, so the next person changing
  // this is choosing rather than inheriting a zero that looked like a measurement.
  const rank = (m: number | null) => (m === null ? -1 : m);
  return [...group]
    .sort((a, b) => rank(b.minutes) - rank(a.minutes) || a.url.localeCompare(b.url))
    .slice(0, take);
}

/**
 * The twenty (or fewer) that round 2 judges.
 *
 * Whole grade groups from the top down while they fit; the group that would overshoot supplies the
 * remainder through `pick`. Length breaks the tie **only at that boundary**, which is legitimate
 * because within a grade group judgment is deliberately silent — so length is the app's own axis
 * doing the work rather than an arbitrary cut.
 */
export function selectForRound2<T extends Round2Item>(
  items: T[],
  size: number = ROUND2_SIZE,
  pick: (group: T[], take: number) => T[] = longestFirst
): T[] {
  const out: T[] = [];
  for (const g of GRADE_ORDER) {
    const group = items.filter((i) => i.grade === g);
    if (group.length === 0) continue;
    const room = size - out.length;
    if (room <= 0) break;
    // A whole group that fits keeps its own order; only the overshooting group is cut, and only
    // there does length decide anything.
    out.push(...(group.length <= room ? group : pick(group, room)));
  }
  return out;
}

/** Everything the card shows, which is exactly what round 2 reads. */
export interface Round2Card {
  url: string;
  title: string;
  kind?: string | null;
  /** show, channel or platform — whichever the card puts under the title. */
  who?: string | null;
  minutes: number;
  /** The generated "what" text. `null` when none has been generated **for this result yet**. */
  what: string | null;
  /**
   * The `what` was written from the **listing blurb** rather than the page — either because that is
   * all we had, or because the read of a better one failed. Labelled for the same reason an absent
   * summary is: it reads thinner for reasons about our fetching, not about the result.
   */
  whatFromListing?: boolean;
  /** Fallback text when there is no summary: the engine's own blurb. */
  snippet?: string | null;
}

/**
 * Said when a candidate has no generated summary.
 *
 * **A systematic penalty on whatever we happened to enrich least.** Round 2's whole premise is
 * comparability within a narrow pool, and a candidate arriving as a bare engine snippet beside
 * nineteen full summaries looks thinner — *because we have not done the work for it yet*, not
 * because it is worse. A grader comparing them cannot tell those apart.
 *
 * Measured over every graded search in the cache: **42 of 240 selected candidates, 17.5%, and 12 of
 * 13 searches carry at least one** — up to six of twenty. Not a rounding error.
 *
 * **It is a property of the kind, not of the rank.** broadcast is 100% thin, podcast 68% against an
 * explicit per-search cap, paper 44%, page 16%, book and video ~0%. Within the two large comparable
 * kinds the rank gap is +7 and −9 — no effect.
 *
 * The remedy is the one `looksLikeWall` already uses: do not hide the thinness, **label** it, so the
 * model judges what is there without reading brevity as a verdict.
 *
 * **And the note gets more load-bearing after the pre-pass, not less.** Filling in `page` and
 * `paper` does not remove the unevenness; it concentrates it, so what remains is a clean split
 * along kind rather than noise spread through every kind. Hence the wording: this kind is not
 * summarised because of how we fetch it, not because there was nothing to say.
 */
export const NO_SUMMARY_NOTE =
  "NOTE: this kind of result is not summarised, as a matter of how we fetch it rather than because " +
  "there was nothing to say about it. Only the search engine's own blurb appears below. It is " +
  "shorter than the others for that reason. Judge it on what is here and do not let its brevity " +
  "count against it.";

/**
 * The kinds a pre-pass may summarise: the ones whose enrichment is a **plain model call**.
 *
 * Not podcast, and the exclusion is the point. A podcast summary needs a Tapesearch episode call
 * through onebrowser — an 8-second gap, refused outright rather than queued when the next slot is
 * further off — which is the exact limit `PODCAST_PER_SEARCH = 5` exists to respect. Paying it
 * inside round 2 would spend the scarcest resource we have on results a deliberate cap excluded.
 *
 * Not broadcast either, for a different reason: **0 of 33 broadcasts in the whole cache have a
 * stored summary**, which is a live defect in the `tv` enrichment path on every broadcast card the
 * user has ever seen. Fixing it inside a round-2 pre-pass would hide it.
 */
export const PREPASS_KINDS: readonly (string | null | undefined)[] = ["page", "paper", null, undefined, ""];

/** Whether this candidate is one the pre-pass may fill in. */
export function prepassable(c: { kind?: string | null; what: string | null }): boolean {
  return !c.what && PREPASS_KINDS.includes(c.kind ?? null);
}

/**
 * Said when the `what` came from the listing blurb rather than the page.
 *
 * The absent case has `NO_SUMMARY_NOTE`; this is the **shallow** case, which had no equivalent. A
 * description written from a listing reads thinner and less substantive than one written from the
 * page text, for reasons about how we fetched it — the same bias the other note neutralises, one
 * step less obvious because a summary *is* present.
 *
 * It also covers a **downgrade**: if the read of a full-text summary failed while the listing one
 * succeeded, we are serving the lesser of two and cannot say otherwise without saying so.
 */
export const LISTING_NOTE =
  "NOTE: this description was written from the search listing rather than from the page itself, so " +
  "it is thinner than the others for reasons about how we fetched it. Judge the result, not the " +
  "depth of this description.";

export function round2Body(c: Round2Card): string {
  const head = [c.kind || "page", c.who || null, c.minutes > 0 ? `${c.minutes} min` : "length unknown"]
    .filter(Boolean)
    .join(" · ");
  const what = c.what
    ? `${c.whatFromListing ? `${LISTING_NOTE}\n` : ""}WHAT: ${c.what}`
    : `${NO_SUMMARY_NOTE}\nWHAT: ${c.snippet || "(the engine returned no blurb either)"}`;
  return `[${head}] ${c.title || "(untitled)"}\n${c.url}\n${what}`;
}

/**
 * The second round's instruction.
 *
 * **The same rubric, deliberately.** The user's point, and it is the whole mechanism: grading is
 * comparative-in-context by construction, so a narrower pool forces finer judgment through the
 * logic of recursion alone. A "stricter" round-2 rubric would be solving a problem the recursion
 * already solves, and would make the second grade incommensurable with the first.
 */
export function round2Prompt(query: string, lang: string, cards: Round2Card[]): string {
  return (
    `${round2Instruction(query, lang, cards)}\n\n` +
    cards.map((c, i) => `# ${round2Id(i)}\n${round2Body(c)}`).join("\n\n")
  );
}

/** Everything before the candidates: the same rubric, a narrower field, and the thin-entry count. */
export function round2Instruction(query: string, lang: string, cards: Round2Card[]): string {
  const thin = cards.filter((c) => !c.what).length;
  return (
    `You are grading search results a second time, against a narrower field.\n\n` +
    `The reader searched for: ${query}\n\n` +
    `Every candidate below already earned a top grade against the whole result set. They are the ` +
    `finalists. Grade them A to F **against each other only** — a grade that was right against ` +
    `hundreds of results is not automatically right against these twenty.\n\n` +
    (thin > 0
      ? `${thin} of these ${cards.length} have no generated summary yet and are marked as such. ` +
        `Their entries are shorter for that reason alone.\n\n`
      : "") +
    `Write each "why" in ${lang}, one sentence, saying what this one offers that its rivals here ` +
    `do not.\n\n` +
    // **The same reply schema round 1 asks for, exactly.** `readVerdicts` reads `candidate_id` and
    // `rationale`, and `salvage` matches a `C`-prefixed id — so a round-2 prompt that asked for
    // `id` and `why` would have parsed to **zero verdicts on every call**, retried, produced zero
    // again, and left every candidate ungraded with nothing reporting it. Sharing the caller does
    // not share the contract; the reply shape is the contract.
    `Return {"verdicts":[{"candidate_id":"C001","grade":"A","rationale":"…"}]} with one entry per ` +
    `candidate, and write the rationale before the grade.`
  );
}


/**
 * The second round's verdicts.
 *
 * **Round 1's own pack-call-retry, not a second copy of it.** Forty is exactly the size
 * `MAX_PER_BINDER` calls *"already at the edge of what comes back complete"*, and a measurement
 * harness that wrote its own parser lost 8 of 20 candidates silently and produced a median over
 * holes. A truncated verdict list here means results disappear from page 1's ordering with nothing
 * reporting it, so the salvage, the id check and the single retry are shared rather than reimplemented.
 */
/** The label the shared parser and its salvage both expect: `C` and three digits. */
export function round2Id(index: number): string {
  return `C${String(index + 1).padStart(3, "0")}`;
}

export async function gradeRound2(
  query: string,
  lang: string,
  cards: Round2Card[],
  apiKey: GeminiAccess
): Promise<{ verdicts: Map<string, Verdict>; cost: number; calls: number }> {
  const byId = new Map<string, string>();
  const entries = cards.map((c, i) => {
    const id = round2Id(i);
    byId.set(id, c.url);
    return { id, url: c.url, body: round2Body(c) };
  });
  const run = await gradeEntries(entries, byId, query, lang, apiKey, (q, l, _ids, binder) =>
    round2Instruction(q, l, cards) + "\n\n" + binder
  );
  return { verdicts: run.verdicts, cost: run.cost, calls: run.calls };
}

/**
 * Round 2 over bodies the caller has already written — for noragsearch, where a corpus document has
 * no "what" summary and the body is its own opening text (noragsearch.ts says why).
 *
 * Everything else is `gradeRound2`'s: the same instruction, the same ids, the same shared
 * pack-call-retry. The instruction is handed cards whose `what` is present, because every body here
 * is the document's own text: none of them is thin, so the thin-entry note would be false.
 */
export async function gradeRound2Bodies(
  query: string,
  lang: string,
  items: { key: string; body: string }[],
  apiKey: GeminiAccess,
  opts: GradeEntriesOpts = {}
): Promise<{ verdicts: Map<string, Verdict>; cost: number; calls: number; tokensIn: number; tokensOut: number }> {
  const byId = new Map<string, string>();
  const entries = items.map((it, i) => {
    const id = round2Id(i);
    byId.set(id, it.key);
    return { id, url: it.key, body: it.body };
  });
  const asCards: Round2Card[] = items.map((it) => ({ url: it.key, title: "", minutes: 0, what: it.body }));
  const run = await gradeEntries(
    entries,
    byId,
    query,
    lang,
    apiKey,
    (q, l, _ids, binder) => round2Instruction(q, l, asCards) + "\n\n" + binder,
    opts
  );
  return { verdicts: run.verdicts, cost: run.cost, calls: run.calls, tokensIn: run.tokensIn, tokensOut: run.tokensOut };
}
