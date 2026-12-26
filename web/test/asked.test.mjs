// What each source was actually asked.
//
// The panel makes a visible claim above the results, and a visible claim invites trust — so the
// ways it can be wrong are worse than it not existing. Two in particular:
//
//   1. Showing ONE query above a SERP built from several different strings. `video` sends three:
//      youtube gets OR translated to `|`, vimeo gets the first branch alone, Google gets it raw.
//   2. Reading an absent record as "we asked nothing", when the entry simply predates the field.
//      That is this week's mistake rendered in the product instead of in a log.
import { strict as assert } from "node:assert";
import { askedRows, askedSummary, hasAsked, isPassthrough } from "../src/asked.ts";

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

const base = {
  sources: ["google", "video", "tv"],
  askedAs: {},
  sourceStatus: { google: "ok", video: "ok", tv: "ok" },
  counts: { google: 5, video: 0, tv: 0 },
};
const row = (rows, s) => rows.find((r) => r.source === s);

// ---------- the three states stay three ----------

t("asked and got nothing is not the same row as never asked", () => {
  const rows = askedRows({
    ...base,
    askedAs: { google: [{ engine: "serper", q: "a" }], video: [{ engine: "serper", q: "a" }] },
    counts: { google: 5, video: 0, tv: 0 },
  });
  assert.equal(row(rows, "video").state, "asked", "asked, answered with nothing");
  assert.equal(row(rows, "video").count, 0);
  assert.equal(row(rows, "tv").state, "not-asked", "no record and no results: never asked");
});

t("a source that returned results with no record says so rather than guessing", () => {
  const rows = askedRows({ ...base, askedAs: {}, counts: { google: 5, video: 0, tv: 0 } });
  assert.equal(row(rows, "google").state, "unrecorded");
  assert.equal(row(rows, "video").state, "not-asked");
});

t("an entry with no askedAs at all is unrecorded everywhere, never 'not asked'", () => {
  // The cached-entry case. A search from before the field shipped has no record for any source,
  // and rendering eleven "not asked" rows would be a confident false statement about a real SERP.
  const rows = askedRows({ ...base, askedAs: undefined });
  for (const r of rows) assert.equal(r.state, "unrecorded", r.source);
});

t("unavailable is a reason, and it is not a failure", () => {
  const rows = askedRows({
    ...base,
    sourceStatus: { google: "ok", video: "ok", tv: "unavailable" },
    counts: { google: 1, video: 0, tv: 0 },
    askedAs: { google: [{ engine: "serper", q: "a" }] },
  });
  assert.equal(row(rows, "tv").state, "not-asked");
  assert.match(row(rows, "tv").reason, /unavailable/);
  assert.equal(row(rows, "tv").failed, false, "unavailable must not read as an error");
});

t("a failure is carried alongside the question, not instead of it", () => {
  const rows = askedRows({
    ...base,
    sourceStatus: { google: "ok", video: "ok", tv: "error: parse_failed" },
    askedAs: { tv: [{ engine: "gdelt", q: "trimmed to five" }] },
    counts: { google: 0, video: 0, tv: 0 },
  });
  assert.equal(row(rows, "tv").state, "asked", "it was asked; it then failed");
  assert.equal(row(rows, "tv").failed, true);
});

t("a stated skip reason beats the inferred one", () => {
  const rows = askedRows({
    ...base,
    askedAs: {},
    counts: { google: 0, video: 0, tv: 0 },
    onebrowserSkipped: { google: "cse" },
  });
  assert.equal(row(rows, "google").reason, "cse");
});

// ---------- one line must not stand for several strings ----------

t("engines that agree collapse to the one string", () => {
  assert.equal(
    askedSummary([
      { engine: "serper", q: "what is RAG" },
      { engine: "onebrowser", q: "what is RAG" },
    ]),
    "“what is RAG”"
  );
});

t("engines that differ are named, every one of them", () => {
  // The OR case, which is the whole reason this function is not `engines[0].q`.
  const out = askedSummary([
    { engine: "youtube", q: "a | b" },
    { engine: "vimeo", q: "a" },
    { engine: "serper", q: "a OR b" },
  ]);
  for (const piece of ["youtube", "vimeo", "serper", "a | b", "a OR b"]) {
    assert.ok(out.includes(piece), `summary dropped ${piece}: ${out}`);
  }
});

t("no engines is an empty summary, not a pair of empty quotes", () => {
  assert.equal(askedSummary([]), "");
});

// ---------- the panel's own visibility ----------

t("a panel with nothing recorded still has something to say", () => {
  const rows = askedRows({ ...base, askedAs: undefined });
  assert.equal(hasAsked(rows), true, "an unrecorded search must not render as an absent panel");
});

t("a search that asked nothing at all has nothing to say", () => {
  const rows = askedRows({ ...base, askedAs: {}, counts: { google: 0, video: 0, tv: 0 } });
  assert.equal(hasAsked(rows), false);
});

t("passthrough is every engine getting exactly what was typed", () => {
  const typed = "what is RAG";
  const rows = askedRows({
    ...base,
    askedAs: { google: [{ engine: "serper", q: typed }], video: [{ engine: "serper", q: typed }] },
  });
  assert.equal(isPassthrough(rows, typed), true);
});

t("one engine differing is not a passthrough", () => {
  const typed = "a OR b";
  const rows = askedRows({
    ...base,
    askedAs: { google: [{ engine: "serper", q: typed }], video: [{ engine: "vimeo", q: "a" }] },
  });
  assert.equal(isPassthrough(rows, typed), false, "the one rewritten engine is the whole point");
});

t("an unrecorded search is not a passthrough", () => {
  // Otherwise the quietest possible rendering — "searched as typed" — would be shown for a search
  // whose questions we do not have.
  const rows = askedRows({ ...base, askedAs: undefined });
  assert.equal(isPassthrough(rows, "anything"), false);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall asked tests passed");
