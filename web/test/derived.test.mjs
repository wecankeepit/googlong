// Searching the derivation instead of the words that were typed.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { DERIVE_MIN_TERMS, derivedQueryFrom, inputUnits, shouldDeriveFor } from "../src/derived.ts";

let failures = 0;
function t(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failures++; console.error(`FAIL ${name}\n     ${e.message}`); }
}

const d = (over = {}) => ({
  input: "x", terms: 1, queries: ["x"], phrase: null, prompt: null, crossScript: [],
  mixedScript: false, unchanged: true, cached: false, costDollars: 0, ...over,
});

t("a quoted phrase is one unit, as it is against an index", () => {
  assert.equal(inputUnits('"meaning of life" explained'), 2);
});

t("terse input is never derived, so it costs nothing and waits for nothing", () => {
  // The whole promise for the common case: no call, no latency, no change.
  for (const q of ["mercury", "what is RAG", "how do canal locks work", "why did the semicolon decline"]) {
    assert.equal(shouldDeriveFor(q), false, q);
  }
});

t("the case this was built for is derived", () => {
  const erdogan = "are there any longform YouTube videos focused on whether erdogan of turkey should be thought of as in the same fascism or at least illeberal democracy class as putin of Russia? provide supporting titles and urls.";
  assert.equal(shouldDeriveFor(erdogan), true);
});

t("the threshold is not tied to the derived-query backstop", () => {
  // Coupling them would make a deliberately loose, untuned constant load-bearing — the
  // emergent-constant failure the backstop was written generous to avoid.
  assert.ok(DERIVE_MIN_TERMS < 12, "if these ever meet, one of them has stopped meaning what it says");
});

t("the query run is the one that passed our own guard, not the raw proposal", () => {
  // queries[1] is proposed[0] AFTER siblingOf and inheritOperators. Running the proposal directly
  // would search something the code declined to bless and would drop an operator the searcher
  // wrote — `-training` or `site:`.
  assert.equal(derivedQueryFrom(d({ queries: ["raw input", "erdogan turkey fascism putin"] })), "erdogan turkey fascism putin");
});

t("a first proposal our guard rejected does not cost us the second", () => {
  // The refinement, and the case it exists for. `queries` is [raw, ...survivors] in proposal
  // order, so `queries[1]` is the FIRST SURVIVOR rather than the model's first choice. Measured
  // 2026-09-13: 66 rejections, of which 60 are identical-to-input, `contradicts`, or inheritance
  // collapse — so "proposed[0] was rejected but a later one is good" is the common case, not an
  // edge. Running `proposed[0]` unconditionally would have fallen all the way back to the raw
  // prose while a perfectly good second proposal sat unused.
  //
  // This is not a way around the guard. Nothing `siblingOf` rejected is ever run; we are only
  // declining to treat the model's ranking as decisive when our own guard has an opinion about
  // its first choice.
  const afterRejection = d({
    input: "why did the semicolon fall out of favour in english prose",
    // proposed[0] contradicted the input and never reached `queries`; the second survived.
    queries: ["why did the semicolon fall out of favour in english prose", "semicolon decline prose"],
  });
  assert.equal(derivedQueryFrom(afterRejection), "semicolon decline prose");
});

t("a derivation with nothing usable searches as typed", () => {
  // queries[0] is always the input; length 1 means every proposal was rejected.
  assert.equal(derivedQueryFrom(d({ input: "raw", queries: ["raw"] })), null);
});

t("a null derivation searches as typed", () => {
  assert.equal(derivedQueryFrom(null), null);
});

t("a derived form identical to the input is not a replacement", () => {
  assert.equal(derivedQueryFrom(d({ input: "same words", queries: ["same words", "same words"] })), null);
});


// ---------- every way in derives the same way ----------
//
// Derivation lived inside `submit`, which made it a property of pressing the button rather than of
// the input. Loading `?q=<prose>`, going back to it, or picking it out of history set `query`
// straight from the URL — so the same words reached the engines as a 36-word keyword query, bought
// a second paid search, and cached under a different key. Measured on one input: the derived run
// returned 5 results graded A 3; the URL run returned 9 graded B 1 · C 7 · D 1.
//
// There is no pure function to test here. The bug was that three entry points did not call the one
// that already existed, so the test is about the wiring — the only place it could recur.

const APP = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

t("the searched query is never seeded from the URL", () => {
  assert.equal(
    /const \[query, setQuery\] = useState\(initial\.q\)/.test(APP),
    false,
    "seeding it searches the raw string before anything can derive it"
  );
  assert.match(APP, /const \[query, setQuery\] = useState\(""\)/);
});

t("a URL load, a back button and a history pick never search raw prose", () => {
  // The defect this guards is one query reaching the engines two different ways: derived through
  // `submit`, and raw through every other entry point. There is still exactly one derive step, and
  // every path that cannot replay a stored choice goes through it.
  assert.equal((APP.match(/async function derivedFor\(/g) ?? []).length, 1, "one derive step");
  const submit = APP.slice(APP.indexOf("async function submit("), APP.indexOf("function rememberQuery"));
  assert.match(submit, /await derivedFor\(q\)/, "submit, with the picker off");
  assert.match(APP, /void adoptRef\.current\(initial\.q\)/, "the URL at mount");
  assert.match(APP, /void adoptRef\.current\(u\.q\)/, "and on popstate");
  assert.match(APP, /async function adoptUrlQuery\(q: string\)[\s\S]{0,500}await derivedFor\(q\)/);
  // A history pick replays the pair that was chosen for those words, and derives only when there
  // is none — an entry written before the picker existed, or one a URL load put there. What it
  // must never do is hand `v.q` to the engines, which is the original defect wearing a new hat.
  assert.match(APP, /onPick=\{\(v\) => replayVisit\(v\)\}/, "and a history pick");
  const replay = APP.slice(APP.indexOf("function replayVisit("), APP.indexOf("  /**\n   * Ask whether the input is ambiguous"));
  assert.ok(replay.length > 0 && replay.length < 900, "the slice must be the function");
  assert.match(replay, /if \(v\.ran \|\| v\.brief\)/, "a stored choice is replayed");
  assert.match(replay, /void derivedFor\(v\.q\)/, "and anything else derives");
  assert.equal(
    /runSearch\(v\.q[,)]/.test(replay),
    false,
    "the typed words never go to the engines without passing derivation or a stored gated query"
  );
});

// `runSearch` resets the range and rewrites the URL. Both are right when the reader pressed the
// button and wrong when the query CAME from the URL, which carries its own range.
t("a query that arrived with the page does not rewrite the URL or drop its range", () => {
  const adopt = APP.slice(APP.indexOf("async function adoptUrlQuery("), APP.indexOf("  function runSearch("));
  assert.ok(adopt.length > 0 && adopt.length < 1200, "the slice must be the function, not the file");
  assert.equal(/runSearch\(/.test(adopt), false, "adopting is not re-searching");
  assert.equal(/writeUrl\(/.test(adopt), false);
  assert.equal(/setFloor\(|setCeiling\(/.test(adopt), false);
});

t("terse input still reaches the engines with no derive call at all", () => {
  assert.match(APP, /if \(!shouldDeriveFor\(q\)\) return \{ query: q, typed: null \};/);
  assert.equal(shouldDeriveFor("aider inktomi"), false);
  assert.equal(
    shouldDeriveFor("what did Paul Gauthier learn from building Inktomi that shaped how he designed aider"),
    true
  );
});


// ---------- the box shows what was searched, on every path ----------
//
// `runSearch` set `query`, `asTyped` and the URL and never the box. `submit` was right by accident —
// the reader had just typed into it — so the defect only showed on a path that reaches `runSearch`
// without going through `submit`. A history click left the previous search's words above results for
// a different query: the user's screenshot had the box reading one search while the results, the URL
// and the summary line read another.
//
// There is no DOM here, so the rule is asserted where it can go wrong: the wiring.

t("every path that sets the searched query also sets the box", () => {
  const lines = APP.split("\n");
  const setsQuery = lines
    .map((l, i) => [l, i])
    .filter(([l]) => /\bsetQuery\(/.test(l));
  assert.ok(setsQuery.length >= 3, `expected several setQuery sites, found ${setsQuery.length}`);
  for (const [line, i] of setsQuery) {
    const near = lines.slice(Math.max(0, i - 12), i + 12).join("\n");
    assert.match(
      near,
      /\bsetInput\(/,
      `setQuery with no setInput beside it, line ${i + 1}: ${line.trim()}`
    );
  }
});

// The substantive half: three things must agree about what was searched — the box, the history rail
// and the URL — and they now come from one expression rather than three that happen to match.
t("the box, the history entry and the URL are fed by one expression", () => {
  const fn = APP.slice(APP.indexOf("  function runSearch("), APP.indexOf("  async function submit("));
  assert.match(fn, /setInput\(shown \?\? q\)/);
  assert.match(fn, /rememberQuery\(shown \?\? q,/);
  assert.match(fn, /writeUrl\(shown \?\? q,/);
});

// A query that arrived with the page sets the box **before** the derivation is awaited: waiting
// would leave the previous search's words in it for the length of a network call.
t("a URL load fills the box immediately, not after the derivation returns", () => {
  const fn = APP.slice(APP.indexOf("  async function adoptUrlQuery("), APP.indexOf("  function runSearch("));
  const box = fn.indexOf("setInput(q)");
  const awaited = fn.indexOf("await derivedFor(q)");
  assert.ok(box > 0 && awaited > 0, "both must still be there");
  assert.ok(box < awaited, "the box is set before the await");
  // And popstate no longer sets it separately, so one function owns the box for that path.
  const pop = APP.slice(APP.indexOf("const onPop = ()"), APP.indexOf("addEventListener(\"popstate\""));
  assert.equal(/setInput\(/.test(pop), false, "two owners is how the first one drifted");
});

if (failures) { console.error(`\n${failures} failing`); process.exit(1); }
console.log("\nall derived tests passed");
