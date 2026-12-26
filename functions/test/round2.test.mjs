// What round 1 hands to round 2.
//
// The input size is the invariant, not the grade boundary — which is the answer to what the
// four-arm experiment found: the top grade group moves by up to half between two arbitrary
// poolings, so "take the top group" rests on a set that is not stable. Twenty does not care where
// the A/B line falls.
//
// Every worked case below is one the specification stated, so a reading of the rule that differs
// from the one agreed fails here rather than in the product.
import { strict as assert } from "node:assert";
import { packBinders } from "../lib/grade.js";
import {
  NO_SUMMARY_NOTE,
  LISTING_NOTE,
  ROUND2_SIZE,
  longestFirst,
  round2Body,
  round2Prompt,
  round2Instruction,
  round2Id,
  prepassable,
  PREPASS_KINDS,
  selectForRound2,
} from "../lib/round2.js";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

/** `n` items of one grade, with descending minutes so the longest is predictable. */
const group = (grade, n, from = 1000) =>
  Array.from({ length: n }, (_, i) => ({ url: `${grade}${i}`, grade, minutes: from - i }));

const urls = (xs) => xs.map((x) => x.url);

// Forty, not the twenty the user provisionally named: at twenty the selection is LESS stable than
// the group it is drawn from, because the cap is smaller than the group and membership plus
// position-relative-to-the-cut both have to hold still.
t("the cap is forty", () => {
  assert.equal(ROUND2_SIZE, 40);
});

// The user's own worked case, and the one with teeth: two A's do not reach round 2 at all.
t("A=22 sends the 20 longest A's, and two A's do not go", () => {
  const out = selectForRound2(group("A", 22), 20);
  assert.equal(out.length, 20);
  assert.ok(out.every((x) => x.grade === "A"));
  assert.ok(!urls(out).includes("A20") && !urls(out).includes("A21"), "the two shortest are dropped");
});

t("A=8, B=15 sends all of A and the 12 longest B", () => {
  const out = selectForRound2([...group("A", 8), ...group("B", 15)], 20);
  assert.equal(out.length, 20);
  assert.equal(out.filter((x) => x.grade === "A").length, 8);
  assert.equal(out.filter((x) => x.grade === "B").length, 12);
  assert.ok(!urls(out).includes("B12"), "the three shortest B are cut");
});

t("A=8, B=5, C=30 sends all of A and B and the 7 longest C", () => {
  const out = selectForRound2([...group("A", 8), ...group("B", 5), ...group("C", 30)], 20);
  assert.deepEqual(
    [8, 5, 7],
    ["A", "B", "C"].map((g) => out.filter((x) => x.grade === g).length)
  );
  assert.equal(out.length, 20);
});

t("fewer than twenty in total sends them all", () => {
  const all = [...group("A", 3), ...group("B", 4), ...group("F", 2)];
  assert.equal(selectForRound2(all, 20).length, 9);
});

t("exactly twenty sends exactly twenty, with no boundary cut", () => {
  const out = selectForRound2([...group("A", 12), ...group("B", 8)], 20);
  assert.equal(out.length, 20);
  assert.equal(out.filter((x) => x.grade === "B").length, 8);
});

// Length decides only at the boundary. A whole group that fits keeps its own order, because
// within a grade group judgment is deliberately silent and we are not inventing a ranking there.
t("a whole group that fits is not reordered by length", () => {
  const a = [
    { url: "a", grade: "A", minutes: 1 },
    { url: "b", grade: "A", minutes: 500 },
    { url: "c", grade: "A", minutes: 50 },
  ];
  assert.deepEqual(urls(selectForRound2(a, 20)), ["a", "b", "c"]);
});

t("groups are walked best-first, whatever order they arrive in", () => {
  const mixed = [...group("F", 5), ...group("A", 5), ...group("C", 5), ...group("B", 5)];
  assert.deepEqual(
    urls(selectForRound2(mixed, 10)).map((u) => u[0]),
    ["A", "A", "A", "A", "A", "B", "B", "B", "B", "B"]
  );
});

t("an empty input sends nothing", () => {
  assert.deepEqual(selectForRound2([], 20), []);
});

t("a grade with no members is skipped rather than counted", () => {
  const out = selectForRound2([...group("A", 5), ...group("D", 30)], 10);
  assert.equal(out.filter((x) => x.grade === "A").length, 5);
  assert.equal(out.filter((x) => x.grade === "D").length, 5);
});

// The boundary selector is a seam on purpose: the length rule biases round 2's input toward long
// items, and the chunking downstream wants spread. Swapping it must be one argument.
t("the boundary selector can be replaced without touching the walk", () => {
  const shortestFirst = (g, take) => [...g].sort((a, b) => a.minutes - b.minutes).slice(0, take);
  const out = selectForRound2([...group("A", 5), ...group("B", 30)], 10, shortestFirst);
  const bs = out.filter((x) => x.grade === "B");
  assert.equal(bs.length, 5);
  assert.equal(Math.max(...bs.map((x) => x.minutes)), 1000 - 25, "the shortest B were taken instead");
});

t("longestFirst is stable on equal lengths", () => {
  const tied = [
    { url: "z", grade: "A", minutes: 5 },
    { url: "a", grade: "A", minutes: 5 },
  ];
  assert.deepEqual(urls(longestFirst(tied, 2)), ["a", "z"], "url breaks a length tie, so it is not arbitrary");
});

t("the input array is not mutated", () => {
  const g = group("A", 5, 10);
  const before = urls(g);
  selectForRound2(g, 3);
  assert.deepEqual(urls(g), before);
});

const card = (over = {}) => ({
  url: "https://example.com/a", title: "A Title", kind: "article", who: null,
  minutes: 12, what: "What this is about.", ...over,
});

// The premise of the round is comparability within a narrow pool. A candidate arriving as a bare
// snippet beside nineteen full summaries looks thinner BECAUSE WE HAVE NOT DONE THE WORK FOR IT,
// and a grader cannot tell that apart from it being worse. Measured across every graded search in
// the cache: 42 of 240, 17.5%, and 12 of 13 searches carry at least one.
t("a candidate with no summary is labelled, not quietly left thin", () => {
  const body = round2Body(card({ what: null, snippet: "A short engine blurb." }));
  assert.ok(body.includes(NO_SUMMARY_NOTE), body);
  assert.match(body, /how we fetch it/);
  assert.match(body, /A short engine blurb\./);
});

t("a candidate with a summary carries no note at all", () => {
  const body = round2Body(card());
  assert.ok(!body.includes("NOTE:"), body);
  assert.match(body, /WHAT: What this is about\./);
});

t("a candidate with neither summary nor blurb still says which it is missing", () => {
  const body = round2Body(card({ what: null, snippet: "" }));
  assert.ok(body.includes(NO_SUMMARY_NOTE));
  assert.match(body, /returned no blurb either/);
});

// The bug this replaces would have made round 2 silently inert: `readVerdicts` reads `candidate_id`
// and `rationale`, and `salvage` matches a C-prefixed id — so a prompt asking for `id`/`why` with
// R-prefixed labels parses to ZERO verdicts on every call, retries, gets zero again, and leaves
// every candidate ungraded with nothing reporting it. Sharing the caller does not share the
// contract; the reply shape is the contract.
t("round 2 asks for exactly the reply shape the shared parser reads", () => {
  const p = round2Prompt("q", "en", [card()]);
  assert.match(p, /"candidate_id"/);
  assert.match(p, /"rationale"/);
});

t("labels are C-prefixed and three digits, which is what salvage matches", () => {
  assert.equal(round2Id(0), "C001");
  assert.equal(round2Id(39), "C040");
  assert.match(round2Prompt("q", "en", [card(), card()]), /# C001\n[\s\S]*# C002\n/);
});

t("the header says what the thing is and how long it takes", () => {
  const body = round2Body(card({ kind: "video", who: "Nebula", minutes: 47 }));
  assert.match(body, /\[video · Nebula · 47 min\]/);
  assert.match(round2Body(card({ minutes: 0 })), /length unknown/);
});

// The round-1 rationale is on the card, so round 2 reads it. Withholding it would make round 2
// judge less than the reader sees, which is the one thing the user specified about the payload.
// The round-1 rationale used to travel here, and it made round 2 ratify rather than re-judge:
// tau-b against round 1's ordering went 0.53 → 0.83 and 0.42 → 0.78 on the pools with something to
// ratify. It was the answer to a different question — a verdict formed against a mixed shard, where
// round 2 asks how an item stands among peers that all cleared a bar.
t("no prior verdict reaches the second round, in any form", () => {
  const body = round2Body(card());
  for (const leak of ["WHY", "rationale", "grade", "rank", "tier", "round 1", "previously"]) {
    assert.ok(!new RegExp(leak, "i").test(body), `"${leak}" appears in the payload: ${body}`);
  }
});

// The `what` stays. It is query-conditioned and so not neutral — but it is generated once per
// (query, url) and cached, so it has never seen the pool and cannot carry a comparative judgment.
t("the oriented description stays, because it never saw the pool", () => {
  assert.match(round2Body(card()), /WHAT: What this is about\./);
});

t("the prompt tells the model how many entries are thin and why", () => {
  const p = round2Prompt("q", "en", [card(), card({ what: null }), card({ what: null })]);
  assert.match(p, /2 of these 3 have no generated summary/);
});

t("the prompt says nothing about thinness when nothing is thin", () => {
  assert.ok(!round2Prompt("q", "en", [card(), card()]).includes("no generated summary"));
});

// Same rubric, deliberately: a narrower pool forces finer judgment through recursion alone, and a
// stricter round-2 rubric would solve a problem the recursion already solves.
t("the instruction narrows the field rather than raising the bar", () => {
  const p = round2Prompt("canal locks", "en", [card()]);
  assert.match(p, /against each other only/i);
  assert.match(p, /not automatically right against these/i);
  assert.ok(!/stricter|harsher|tougher/i.test(p), "no stricter rubric");
});

t("the reader's language reaches the rationale instruction", () => {
  assert.match(round2Prompt("q", "de-DE", [card()]), /Write each "why" in de-DE/);
});

// Forty is exactly the size round 1 calls "already at the edge of what comes back complete", and
// at twenty 1 call in 18 needed the retry. A truncated verdict list means results disappear from
// page 1's ordering with nothing reporting it, so the shared path is a requirement, not a tidiness.
// Renamed 2026-09-13: this asserted `length === 40` while its NAME claimed "and forty fits one
// binder", which it never checked. A test name is a claim like any other, and this one would have
// stopped anyone grepping for binder coverage. The binder property is asserted for real further
// down, against `packBinders` itself.
t("the default cap sends forty", () => {
  const out = selectForRound2(group("A", 60));
  assert.equal(out.length, 40);
});

t("the instruction and the candidates are separable, so the shared caller can supply the bodies", () => {
  const cards = [card(), card({ what: null })];
  const whole = round2Prompt("q", "en", cards);
  const head = round2Instruction("q", "en", cards);
  assert.ok(whole.startsWith(head), "the prompt is the instruction followed by the candidates");
  assert.ok(!head.includes("# R01"), "the instruction alone carries no candidate bodies");
  assert.ok(head.includes("1 of these 2"), "but it still counts the thin ones");
});

// The pre-pass fills in only the kinds whose enrichment is a plain model call. Excluding podcast
// is not an omission: a podcast summary needs a Tapesearch episode call through onebrowser at an
// 8-second gap, refused rather than queued, which is the exact limit PODCAST_PER_SEARCH respects.
t("the pre-pass covers pages and papers and nothing else", () => {
  assert.equal(prepassable({ kind: "page", what: null }), true);
  assert.equal(prepassable({ kind: "paper", what: null }), true);
  assert.equal(prepassable({ kind: undefined, what: null }), true, "an untyped result is a page");
  assert.equal(prepassable({ kind: "podcast", what: null }), false);
  assert.equal(prepassable({ kind: "broadcast", what: null }), false);
  assert.equal(prepassable({ kind: "video", what: null }), false);
  assert.equal(prepassable({ kind: "book", what: null }), false);
});

t("a candidate that already has a summary is never re-enriched", () => {
  assert.equal(prepassable({ kind: "page", what: "already here" }), false);
});

t("podcast and broadcast are excluded by name, so adding a kind cannot sweep them in", () => {
  assert.ok(!PREPASS_KINDS.includes("podcast"));
  assert.ok(!PREPASS_KINDS.includes("broadcast"));
});

// The note gets MORE load-bearing after the pre-pass, not less: filling in two kinds concentrates
// the unevenness into a clean split along kind rather than removing it.
t("the note blames how we fetch the kind, not the result", () => {
  assert.match(NO_SUMMARY_NOTE, /not summarised, as a matter of how we fetch it/);
  assert.match(NO_SUMMARY_NOTE, /rather than because there was nothing to say/);
  assert.match(NO_SUMMARY_NOTE, /do not let its brevity count against it/);
});

// 42.5% of candidates are needsText, measured in the browser through sources that fail routinely,
// so a length that never arrived is a recurring state rather than a corner. Calling it zero would
// assert the item is the shortest thing in the pool — the assumption most likely to be wrong in the
// direction that matters, since the rule exists to give the LONGEST items the finer judgment.
t("an unknown length is not zero minutes", () => {
  const g = [
    { url: "known-short", grade: "A", minutes: 1 },
    { url: "unknown", grade: "A", minutes: null },
    { url: "known-long", grade: "A", minutes: 90 },
  ];
  assert.deepEqual(longestFirst(g, 3).map((x) => x.url), ["known-long", "known-short", "unknown"]);
});

t("an unknown length is dropped before a known short one, deliberately", () => {
  const g = [
    { url: "a", grade: "A", minutes: 2 },
    { url: "b", grade: "A", minutes: null },
  ];
  assert.deepEqual(longestFirst(g, 1).map((x) => x.url), ["a"],
    "we cannot claim an unmeasured item is long, and it must not displace one we know is");
});

t("unknown lengths are ordered among themselves deterministically", () => {
  const g = [
    { url: "z", grade: "A", minutes: null },
    { url: "a", grade: "A", minutes: null },
  ];
  assert.deepEqual(longestFirst(g, 2).map((x) => x.url), ["a", "z"]);
});

// The shallow case, which had no label. A description written from a listing reads thinner than
// one written from the page, for reasons about our fetching — the same bias NO_SUMMARY_NOTE
// neutralises, one step less obvious because a summary IS present.
t("a listing-derived description is labelled as one", () => {
  const body = round2Body(card({ whatFromListing: true }));
  assert.ok(body.includes(LISTING_NOTE), body);
  assert.match(body, /WHAT: What this is about\./, "and the description is still shown");
});

t("a page-derived description carries no note", () => {
  const body = round2Body(card());
  assert.ok(!body.includes("NOTE:"), body);
});

// Absent and shallow are different states and must not collapse into one label.
t("the absent case and the shallow case are different notes", () => {
  assert.notEqual(NO_SUMMARY_NOTE, LISTING_NOTE);
  const absent = round2Body(card({ what: null, snippet: "blurb" }));
  assert.ok(absent.includes(NO_SUMMARY_NOTE) && !absent.includes(LISTING_NOTE), absent);
});

// ---------- round 2 is one binder, and that is the design ----------
//
// Round 2 exists to force finer discrimination on a narrow pool, and grading is
// **comparative-in-context**: a candidate is judged against the others in its binder. One binder
// means every round-2 candidate is weighed against every other, which is the whole point — two
// binders would reintroduce the composition instability round 2 was built to escape (the top
// group moves 19-49% between arbitrary poolings).
//
// **Nothing states that one binder is intended.** It falls out of `ROUND2_SIZE = 40` (round2.ts,
// a product decision from the user) meeting `MAX_PER_BINDER = 40` (grade.ts, a transport fact
// about what comes back complete). Two files, two unrelated reasons, and the equality is
// load-bearing. Coupling the constants would be the same disease with the arrow reversed — a
// change to what the model can return would silently change how many candidates get re-graded —
// so the invariant is asserted instead, against the real `packBinders` with the real constants.
// The arithmetic is the thing that might be wrong, so the arithmetic is not restated here.

/** A body at the largest size we actually produce. Measured 2026-09-13 over 400 cached pages with
 *  the 1,200-word cap applied: p50 6,513 chars, p90 8,045, p99 9,096, max 11,422. */
const MAX_REAL_BODY = 11_422;
const entriesOf = (n, chars) =>
  Array.from({ length: n }, (_, i) => ({ id: `C${i}`, url: `https://e/${i}`, body: "x".repeat(chars) }));

t("a full round-2 pool grades as one binder, so every candidate is compared with every other", () => {
  const binders = packBinders(entriesOf(ROUND2_SIZE, MAX_REAL_BODY));
  assert.equal(
    binders.length,
    1,
    "round 2 split across binders: candidates are then graded against different pools, which is " +
      "the composition instability round 2 exists to escape — not a capacity problem"
  );
  assert.equal(binders[0].length, ROUND2_SIZE, "every candidate must be in the one binder");
});

t("one binder survives the largest bodies we actually produce", () => {
  // The 5% margin, made executable. The char budget cannot bite at today's body sizes — but it is
  // 12,000 per entry against a measured maximum of 11,422, so this is the assertion that fails if
  // BODY_WORDS rises or a language with longer words arrives.
  assert.equal(packBinders(entriesOf(ROUND2_SIZE, MAX_REAL_BODY)).length, 1);
});

t("a pool one larger than round 2 does split, so the assertion above is not vacuous", () => {
  // Without this, a `packBinders` that returned one binder for everything would pass the test
  // that matters while proving nothing.
  assert.ok(
    packBinders(entriesOf(ROUND2_SIZE + 1, MAX_REAL_BODY)).length > 1,
    "if 41 entries still pack into one binder, the one-binder assertion is measuring nothing"
  );
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
