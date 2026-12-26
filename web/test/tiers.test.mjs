// One page per grade tier.
//
// The partition has to be total and disjoint — every hit on exactly one tab, none lost — and
// the tabs must not appear mid-stream and shuffle under the reader. Both are invisible failures
// on a page that still renders, so they are asserted rather than eyeballed.
import { strict as assert } from "node:assert";
import { defaultTier, parseTier, resolveTier, tierOf, tierTabs } from "../src/tiers.ts";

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

const hit = (url) => ({ url, title: url });
const graded = (spec) =>
  Object.fromEntries(Object.entries(spec).map(([url, grade]) => [url, { grade, why: "" }]));

// The live SERP this was built against: A 10 · B 8 · C 5 · D 14 · F 24.
const RAG = (() => {
  const results = [];
  const grades = {};
  const spread = { A: 10, B: 8, C: 5, D: 14, F: 24 };
  for (const [g, n] of Object.entries(spread)) {
    for (let i = 0; i < n; i++) {
      const url = `${g}${i}`;
      results.push(hit(url));
      grades[url] = { grade: g, why: "" };
    }
  }
  return { results, grades };
})();

t("tabs match the grade spread, in grade order", () => {
  const tabs = tierTabs(RAG.results, RAG.grades);
  assert.deepEqual(tabs.map((x) => [x.tier, x.count]), [["A", 10], ["B", 8], ["C", 5], ["D", 14], ["F", 24]]);
});

t("every hit lands on exactly one tab, and none is lost", () => {
  const tabs = tierTabs(RAG.results, RAG.grades);
  assert.equal(tabs.reduce((n, x) => n + x.count, 0), RAG.results.length);
  const seen = RAG.results.map((r) => tierOf(r, RAG.grades));
  assert.equal(seen.filter((t2) => t2 === undefined || t2 === null).length, 0);
});

t("empty tiers are omitted rather than shown at zero", () => {
  const results = [hit("a"), hit("b")];
  const tabs = tierTabs(results, graded({ a: "A", b: "F" }));
  assert.deepEqual(tabs.map((x) => x.tier), ["A", "F"]);
});

t("the ungraded tab appears only when something is ungraded", () => {
  const results = [hit("a"), hit("b")];
  assert.deepEqual(tierTabs(results, graded({ a: "A", b: "B" })).map((x) => x.tier), ["A", "B"]);
  const withGap = tierTabs([...results, hit("c")], graded({ a: "A", b: "B" }));
  assert.deepEqual(withGap.map((x) => x.tier), ["A", "B", "-"]);
  assert.equal(withGap[2].label, "ungraded");
  assert.equal(withGap[2].count, 1);
});

t("ungraded sorts last, after F, not among the grades", () => {
  const results = [hit("u"), hit("f"), hit("a")];
  const tabs = tierTabs(results, graded({ f: "F", a: "A" }));
  assert.deepEqual(tabs.map((x) => x.tier), ["A", "F", "-"]);
});

t("nothing graded yet means no tabs at all — one page while streaming", () => {
  // A lone "ungraded" tab would be a page break that divides nothing, and it would appear and
  // then move under the reader as verdicts land.
  assert.deepEqual(tierTabs([hit("a"), hit("b")], {}), []);
  assert.deepEqual(tierTabs([], {}), []);
  assert.equal(defaultTier([]), null);
});

t("a grade that is not a grade counts as ungraded, not as a tab of its own", () => {
  // Salvaged verdicts can carry junk; a stray "Z" must not open a Z tab.
  const tabs = tierTabs([hit("a"), hit("b")], graded({ a: "A", b: "Z" }));
  assert.deepEqual(tabs.map((x) => x.tier), ["A", "-"]);
});

t("the default tab is the best non-empty tier", () => {
  assert.equal(defaultTier(tierTabs(RAG.results, RAG.grades)), "A");
  const noA = tierTabs([hit("c")], graded({ c: "C" }));
  assert.equal(defaultTier(noA), "C");
});

t("the reader's chosen tab survives new results arriving", () => {
  // "fetch 10 more" must not move them off the page they are reading.
  const tabs = tierTabs(RAG.results, RAG.grades);
  assert.equal(resolveTier(tabs, "D"), "D");
});

t("a chosen tab that no longer exists falls back to the default", () => {
  const tabs = tierTabs([hit("c")], graded({ c: "C" }));
  assert.equal(resolveTier(tabs, "A"), "C");
  assert.equal(resolveTier([], "A"), null);
});

t("tier names are read from a URL, and nonsense is not", () => {
  assert.equal(parseTier("B"), "B");
  assert.equal(parseTier("b"), "B");
  assert.equal(parseTier("ungraded"), "-");
  assert.equal(parseTier("-"), "-");
  assert.equal(parseTier("Z"), null);
  assert.equal(parseTier(""), null);
  assert.equal(parseTier(null), null);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
