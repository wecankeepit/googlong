// The graded sort key.
//
// A comparator cannot fail loudly: get two clauses the wrong way round and the page still
// renders, still shows every result, and is simply in the wrong order — which nobody reports
// because nobody knows what the right order was. So the ordering is asserted directly, one
// clause at a time, with every other clause held equal.
import { strict as assert } from "node:assert";
import { compareGraded, coupletKey, coupletOf, gradedKey } from "../src/order.ts";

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

/** A row as the list builds it: the result, its minutes, its words, its arrival position. */
const row = (url, over = {}) => ({
  r: { url, title: url, kind: "page", ...over.r },
  m: over.m ?? 10,
  w: over.w ?? 1000,
  rank: over.rank ?? 0,
});

const sorted = (rows, grades, named = false) =>
  [...rows].sort((a, b) => compareGraded(a, b, grades, named)).map((x) => x.r.url);

t("grade decides first, whatever the length", () => {
  // The point of the whole feature: a two-minute A outranks an hour-long F.
  const rows = [row("f", { m: 60 }), row("a", { m: 2 })];
  const grades = { f: { grade: "F", why: "" }, a: { grade: "A", why: "" } };
  assert.deepEqual(sorted(rows, grades), ["a", "f"]);
});

t("within one grade the longest wins", () => {
  // Inside a grade the app's own axis takes over again.
  const rows = [row("short", { m: 3 }), row("long", { m: 40 }), row("mid", { m: 12 })];
  const g = { grade: "B", why: "" };
  const grades = { short: g, long: g, mid: g };
  assert.deepEqual(sorted(rows, grades), ["long", "mid", "short"]);
});

t("ungraded sorts below F, not among the Fs", () => {
  // Not knowing is not the same as knowing it is bad. An ungraded hour-long page must not
  // outrank a graded F, and must not be silently treated as one either.
  const rows = [row("none", { m: 90 }), row("f", { m: 1 })];
  assert.deepEqual(sorted(rows, { f: { grade: "F", why: "" } }), ["f", "none"]);
});

t("no grades at all leaves the list in length order", () => {
  // The grader failing costs the ordering, not the page: everything ties on grade and the
  // length clauses decide, which is exactly the old default.
  const rows = [row("a", { m: 5 }), row("b", { m: 50 }), row("c", { m: 20 })];
  assert.deepEqual(sorted(rows, {}), ["b", "c", "a"]);
});

t("books that are not the named work sink, but only within their grade", () => {
  // The book tier is below the grade on purpose: an A-graded book about the work still beats
  // a D-graded copy of the work itself, because the reader asked a question, not for a shelf.
  const rows = [
    row("about", { r: { kind: "book", workMatch: false }, m: 300 }),
    row("work", { r: { kind: "book", workMatch: true }, m: 300 }),
    row("page", { m: 5 }),
  ];
  const g = { grade: "B", why: "" };
  assert.deepEqual(sorted(rows, { about: g, work: g, page: g }, true), ["work", "page", "about"]);
  // "only within their grade" — the half the three rows above cannot show, because they share one.
  // Without this the name promised a rule the body never exercised: an A-graded book *about* the
  // work must still beat a D-graded copy OF it, because the reader asked a question, not for a
  // shelf. Added 2026-09-13 by the test-name sweep; it passed on the first run, so the name was
  // right and the coverage was short.
  assert.deepEqual(
    sorted(
      [row("about", { r: { kind: "book", workMatch: false }, m: 300 }),
       row("work", { r: { kind: "book", workMatch: true }, m: 300 })],
      { about: { grade: "A", why: "" }, work: { grade: "D", why: "" } },
      true
    ),
    ["about", "work"],
    "the book tier must not climb over a grade"
  );
});

t("the book tier does nothing until some book IS the named work", () => {
  const rows = [row("about", { r: { kind: "book", workMatch: false }, m: 300 }), row("page", { m: 5 })];
  const g = { grade: "B", why: "" };
  assert.deepEqual(sorted(rows, { about: g, page: g }, false), ["about", "page"]);
});

t("words separate pages that round to the same minute", () => {
  const rows = [row("thin", { m: 7, w: 1400 }), row("thick", { m: 7, w: 1699 })];
  const g = { grade: "C", why: "" };
  assert.deepEqual(sorted(rows, { thin: g, thick: g }), ["thick", "thin"]);
});

t("the engines' fused rank breaks a total tie, and arrival order breaks that", () => {
  const rows = [
    row("late", { r: { relevanceRank: 9 }, rank: 1 }),
    row("early", { r: { relevanceRank: 2 }, rank: 5 }),
    row("unfused", { rank: 0 }),
  ];
  const g = { grade: "C", why: "" };
  // A result no engine fused has no fused rank; it goes last rather than first.
  assert.deepEqual(sorted(rows, { late: g, early: g, unfused: g }), ["early", "late", "unfused"]);
  // "and arrival order breaks that" — untested until 2026-09-13, because the two fused rows above
  // carry DIFFERENT fused ranks, so that clause decides and arrival order never gets a turn. The
  // tie has to be built deliberately.
  assert.deepEqual(
    sorted(
      [row("second", { r: { relevanceRank: 4 }, rank: 7 }), row("first", { r: { relevanceRank: 4 }, rank: 2 })],
      { second: g, first: g }
    ),
    ["first", "second"],
    "equal fused rank leaves arrival order as the only thing left to decide"
  );
});

t("the key is the documented tuple, in the documented direction", () => {
  // Minutes and words are negated so that longer sorts first under an ascending comparator;
  // a sign flip here is the exact bug this fixture exists to catch.
  const r = row("u", { r: { relevanceRank: 3 }, m: 12, w: 900, rank: 4 });
  const g = { u: { grade: "B", why: "" } };
  // Tier 1: round 1 graded it, round 2 never saw it. Its own letter is both majority and gauge.
  assert.deepEqual(gradedKey(r, g, false), [1, 2, 2, 0, -12, -900, 3, 4]);
  // Tier 0: both rounds. B and C give majority C (3) and gauge B (2) — the worse grade leads.
  assert.deepEqual(gradedKey(r, g, false, { u: { grade: "C", why: "" } }), [0, 3, 2, 0, -12, -900, 3, 4]);
});

t("sorting is stable and total: equal rows keep their arrival order", () => {
  const rows = [row("a", { rank: 0 }), row("b", { rank: 1 }), row("c", { rank: 2 })];
  const g = { grade: "D", why: "" };
  assert.deepEqual(sorted(rows, { a: g, b: g, c: g }), ["a", "b", "c"]);
  assert.equal(compareGraded(rows[0], rows[0], {}, false), 0);
});

// ---- the couplet: two judges, one ordinal ----

t("the key is the majority grade then the gauge, and monotone in the majority grade first", () => {
  // Balinski and Laraki: with two judges the majority grade is the LOWER middlemost, because half
  // a jury is not a majority. Asserted as monotonicity rather than as a fifteen-row table — a
  // table would be a second place for the rule to live, and the two would drift.
  const worse = (c) => c[0];
  for (const [a, b] of [["A", "A"], ["A", "B"], ["A", "C"], ["A", "D"], ["A", "F"]]) {
    // The best possible partner never improves on the worse grade: every A/x sits in x's band.
    assert.equal(worse(coupletKey(a, b)), coupletKey(b, b)[0], `A/${b} must share ${b}'s majority grade`);
  }
  // And inside one majority grade the gauge orders, best partner first.
  assert.deepEqual(
    [["A", "D"], ["B", "D"], ["C", "D"], ["D", "D"]].map(([x, y]) => coupletKey(x, y)),
    [[4, 1], [4, 2], [4, 3], [4, 4]]
  );
});

t("the fifteen couplets come out in the documented order", () => {
  // Derived from the key, so this pins the ORDER the rule produces without restating the rule.
  const letters = ["A", "B", "C", "D", "F"];
  const all = [];
  for (let i = 0; i < letters.length; i++) {
    for (let j = i; j < letters.length; j++) all.push([letters[i], letters[j]]);
  }
  const order = all
    .sort((p, q) => coupletKey(...p)[0] - coupletKey(...q)[0] || coupletKey(...p)[1] - coupletKey(...q)[1])
    .map(([a, b]) => coupletOf(a, b));
  assert.deepEqual(order, [
    "A", "A/B", "B", "A/C", "B/C", "C", "A/D", "B/D", "C/D", "D", "A/F", "B/F", "C/F", "D/F", "F",
  ]);
});

t("the pair is unordered, and two identical grades collapse to the single letter", () => {
  assert.equal(coupletOf("A", "A"), "A", "one letter when the judges agree");
  assert.equal(coupletOf("C", "A"), "A/C", "which round gave which letter does not matter");
  assert.deepEqual(coupletKey("C", "A"), coupletKey("A", "C"));
  assert.deepEqual(coupletKey("A", "A"), [1, 1]);
  assert.deepEqual(coupletKey("F", "F"), [5, 5]);
});

t("one judge is ranked by the letter it has, and no judge sorts last", () => {
  assert.deepEqual(coupletKey("B", undefined), [2, 2], "its own grade is both majority and gauge");
  assert.deepEqual(coupletKey(undefined, "B"), [2, 2]);
  assert.deepEqual(coupletKey(undefined, undefined), [99, 99], "below F rather than ahead of A");
  assert.deepEqual(coupletKey("Z", undefined), [99, 99], "and so is a letter the scale does not carry");
});

t("a consensus B outranks a split A/C: half a jury is not a majority", () => {
  const bb = coupletKey("B", "B");
  const ac = coupletKey("A", "C");
  assert.ok(bb[0] < ac[0] || (bb[0] === ac[0] && bb[1] < ac[1]), `B/B ${bb} must beat A/C ${ac}`);
  assert.ok(coupletKey("A", "F")[0] > coupletKey("B", "C")[0], "and an A/F is worse than a B/C");
});

// Named for the rationale so that anyone who thinks this ordering is harsh can find the reason.
t("a lone round-1 A against a round-2 C sits below a consensus B, because grading is composition-unstable", () => {
  // The grader's top group moves 19-49% between shuffles of the SAME pool, so one judge's A is
  // weak evidence on its own. Two judges arriving at B independently is the strongest signal this
  // pipeline produces, and the key has to say so.
  const rows = [row("split", { m: 500 }), row("consensus", { m: 5 })];
  const g1 = { split: { grade: "A", why: "" }, consensus: { grade: "B", why: "" } };
  const g2 = { split: { grade: "C", why: "" }, consensus: { grade: "B", why: "" } };
  assert.deepEqual(
    [...rows].sort((a, b) => compareGraded(a, b, g1, false, g2)).map((x) => x.r.url),
    ["consensus", "split"],
    "and length does not rescue the split verdict"
  );
});

// ---- a hit of unknown length (no separate group since 2026-11-25) ----
// The unmeasured group is gone: every hit is on the one list, and a hit with no length and no
// estimate carries m = -1 (`UNKNOWN_MINUTES`, lengthEstimate.ts). The grade still decides first;
// inside a couplet it sinks below every hit with a length.

t("unknown length: the grade still decides, so an unknown A is above a measured B", () => {
  const rows = [row("b-long", { m: 300 }), row("a-unknown", { m: -1, w: 0 })];
  const g = { "b-long": { grade: "B" }, "a-unknown": { grade: "A" } };
  assert.deepEqual(sorted(rows, g), ["a-unknown", "b-long"]);
});

t("unknown length: last inside its couplet, below the shortest measured hit", () => {
  const rows = [row("unknown", { m: -1, w: 0 }), row("short", { m: 1, w: 50 }), row("zero", { m: 0, w: 10 })];
  const g = { unknown: { grade: "C" }, short: { grade: "C" }, zero: { grade: "C" } };
  assert.deepEqual(sorted(rows, g), ["short", "zero", "unknown"]);
});

t("unknown length: two of them in one couplet keep the engines' order", () => {
  const rows = [row("late", { m: -1, w: 0, r: { relevanceRank: 40 } }), row("early", { m: -1, w: 0, r: { relevanceRank: 3 } })];
  const g = { late: { grade: "C" }, early: { grade: "C" } };
  assert.deepEqual(sorted(rows, g), ["early", "late"]);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
