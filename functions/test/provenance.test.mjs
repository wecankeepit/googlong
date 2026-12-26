// Where a source's results came from, and why.
//
// An empty `onebrowserFallbacks` used to mean two things: *the mini answered* and *we never asked
// it*. cse mode goes straight to Serper's site: search and never enters the try/catch that records
// a fallback, so a curated search and a successful mini call left the same document — and a public
// statement was made on the strength of reading the meaning that came to mind.
//
// **The test that matters is the one pinning the distinction**, not the one checking a field
// exists: an entry where the mini was asked and refused, and an entry where it was never asked,
// must not produce the same document.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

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

const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

t("a curated search records that the mini was not asked", () => {
  const branch = src.slice(src.indexOf("if (narrowSerper && cse) {"));
  const body = branch.slice(0, branch.indexOf("serperSiteSearch"));
  assert.match(body, /onebrowserSkipped\.google = "cse"/);
});

t("a via=serper search records its own reason, distinct from cse", () => {
  assert.match(src, /params\.via === "serper"\) onebrowserSkipped\.google = "via=serper"/);
});

// The distinction: three states, three different records, none of them each other's absence.
t("refused, skipped and answered are three different records", () => {
  assert.match(src, /onebrowserFallbacks\.google = refusalCode\(e\)/, "refused");
  assert.match(src, /onebrowserSkipped\.google = "cse"/, "skipped");
  assert.match(src, /onebrowserEmpty\.google = true/, "answered with nothing");
  // And none is inferred from another being absent.
  assert.ok(
    !/!onebrowserFallbacks|Object\.keys\(onebrowserFallbacks\)\.length === 0/.test(src),
    "nothing may read a missing fallback as evidence of anything"
  );
});

// The guard that would have made the fix unreachable: these were nested under a condition true of
// neither a curated search nor a via=serper one. The check is now positional rather than textual —
// the field must not appear anywhere inside the `onebrowserCalls > 0` spread — because the earlier
// version pinned the exact wrapper it happened to have, and broke on the change that removed the
// wrapper entirely. A test that fails when its subject improves is worse than absent.
t("the skip field is not gated on the mini having been called", () => {
  const i = src.indexOf("...(onebrowserCalls > 0 ||");
  assert.ok(i > 0, "the onebrowserCalls spread must still exist for this to be meaningful");
  const spread = src.slice(i, src.indexOf("        : {}),", i));
  assert.ok(
    !spread.includes("onebrowserSkipped"),
    "a field describing 'we never called the mini' cannot be conditional on having called it"
  );
});

// ---------- what each source was actually asked ----------
//
// This replaces four `noteEmpty` assertions. They pinned the four sources that could answer
// ok-with-nothing, which was the right question when the field only existed for empty answers —
// and the wrong shape now that every source records every send. A list of four is a list that
// goes stale the first time a fifth source needs it.

/** Every `if (src === "x") {` branch of the pipeline, discovered rather than enumerated. */
function sourceBranches(text) {
  const re = /(?:\} else if|if) \(src === "([a-z_]+)"\) \{/g;
  const marks = [];
  let m;
  while ((m = re.exec(text))) marks.push({ name: m[1], at: m.index });
  return marks.map((mark, i) => ({
    name: mark.name,
    body: text.slice(mark.at, i + 1 < marks.length ? marks[i + 1].at : text.length),
  }));
}

t("every source branch records what it asked", () => {
  const branches = sourceBranches(src);
  // A scan that matches nothing passes for the wrong reason. Ten named branches plus the final
  // `else` for marginalia is the pipeline; if this count collapses, the regex broke, not the code.
  assert.ok(branches.length >= 10, `found ${branches.length} source branches, expected 10 or more`);
  const silent = branches.filter((b) => !/\basked\(src,/.test(b.body)).map((b) => b.name);
  assert.deepEqual(silent, [], `these ask an engine without recording the question: ${silent}`);
});

// marginalia has no `src === "marginalia"` branch — it is the final `else` — so it is asserted
// through the call that actually sends, which is the thing worth pinning anyway.
t("marginalia records the branch it sent, not the query it was given", () => {
  // An OR query reaches marginalia one branch at a time. "We asked it this" is only true of `b`.
  assert.match(src, /marginaliaSearch\(asked\(src, "marginalia", b\)/);
  assert.match(src, /marginaliaSiteSearch\(asked\(src, "marginalia\+site", b\)/);
});

// tv is asked a five-word trim, and the adapter is the only thing that knows what survived it.
t("tv records the phrase GDELT actually searched, not the raw query", () => {
  assert.match(src, /asked\(src, "gdelt", tv\.phrase\)/);
});

// The anti-drift property, and the reason this is a wrapper rather than a second argument: the
// string recorded and the string sent are one value. A recorder that did not return its input
// would let the two diverge silently, which is the defect the whole surface exists to prevent.
t("the recorder returns the string it was given", () => {
  const fn = src.slice(src.indexOf("const asked = (src: string"));
  const body = fn.slice(0, fn.indexOf("};") + 2);
  assert.match(body, /return q;/, "asked() must hand back the value it recorded");
  assert.ok(!/status\[/.test(body), "recording a question must not change a source's status");
  assert.ok(!/"error"|"unavailable"/.test(body), "asking is not failing");
});

// Written on every entry, all four of them. A field omitted when it has nothing to say cannot
// later be told apart from a field that did not exist — and these four exist for no other purpose
// than making an absence readable, so omitting them defeated them permanently, not just until the
// availability floor passed.
t("the four provenance maps are written unconditionally", () => {
  for (const field of ["onebrowserEmpty", "onebrowserSkipped", "onebrowserRetryClamped", "askedAs"]) {
    assert.ok(
      !new RegExp(`\\.\\.\\.\\(Object\\.keys\\(${field}\\)`).test(src),
      `${field} is behind a length>0 guard, so "{}" would never be written`
    );
    assert.match(
      src,
      new RegExp(`${field}: mergeBySource\\(`),
      `${field} must be written every time, merged per source`
    );
  }
});

// Unconditional and whole would be a regression: mergeFields replaces a named field entirely, so
// a refresh that re-ran one source would wipe the record for every source it left alone.
t("an unconditional write is merged per source, not replaced whole", () => {
  const i = src.indexOf("export function mergeBySource");
  assert.ok(i > 0, "the merge rule must exist");
  const body = src.slice(i, src.indexOf("\n}", i));
  assert.match(body, /attempted\.includes\(src\)/, "the kept set is the sources this run did not touch");
});

// The maps have to be READ BACK for the merge to have anything to keep. They were write-only, and
// that is precisely why writing them unconditionally would have destroyed them.
t("the seed carries the provenance maps it is expected to preserve", () => {
  for (const field of ["onebrowserEmpty", "onebrowserSkipped", "onebrowserRetryClamped", "askedAs"]) {
    assert.match(
      src,
      new RegExp(`${field}: data\\.${field} \\?\\? \\{\\}`),
      `${field} must be read back from the cached entry, or a refresh has nothing to keep`
    );
  }
});

// ---------- a request we sent is a request they served ----------
//
// Every `onebrowserCalls++` used to sit AFTER its `await`, inside the `try`, so a refusal, a
// timeout or a parse failure was a call we made and did not count. Measured over the cache on
// 2026-09-13: 243 counted against at least 67 made-and-missed — a **21.6% undercount**, and a
// lower bound, since it can only see failures recorded elsewhere.
//
// It is load-bearing now: their google.com site lever is 60 an hour counting searches, videos and
// resolves together, so this is the number a shared budget is planned against.

t("every onebrowser call is counted before it is made", () => {
  // Comments blanked, not deleted, so offsets still point at code — a docstring naming `obSearch`
  // while explaining the wrapper is not a call. (The first version of this scan looked for
  // `await ob…(`, which matched nothing once the calls became `await obCall(() => obSearch(…))`.
  // The `>= 6` line below is what caught that, rather than a green all-clear.)
  const code = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
                  .replace(/^[ \t]*\/\/.*$/gm, (m) => m.replace(/[^\n]/g, " "));
  const calls = [...code.matchAll(/\b(ob(?:Search|Engine|Videos|Tapesearch))\(/g)];
  assert.ok(calls.length >= 6, `found ${calls.length} onebrowser calls, expected at least 6`);
  const unwrapped = calls
    .filter((m) => !code.slice(Math.max(0, m.index - 60), m.index).includes("obCall(() =>"))
    .map((m) => m[1]);
  assert.deepEqual(
    unwrapped,
    [],
    `these reach the mini without the request being counted: ${unwrapped.join(", ")}`
  );
});

t("the counter increments before the await, not after it", () => {
  const i = src.indexOf("const obCall =");
  assert.ok(i > 0, "the wrapper must exist");
  const body = src.slice(i, src.indexOf("\n  };", i));
  const inc = body.indexOf("onebrowserCalls++");
  const call = body.indexOf("return await fn()");
  assert.ok(inc > 0 && call > 0, "the wrapper must both count and call");
  assert.ok(inc < call, "counting after the call is the bug this replaces: a throw skips the count");
});

// The count is what we report as usage, so it must not be quietly gated the way the provenance
// fields were. A failed call still spent a request against their lever.
t("nothing filters the count by whether the call succeeded", () => {
  const i = src.indexOf("const obCall =");
  const body = src.slice(i, src.indexOf("\n  };", i));
  assert.ok(!/catch|then|\.ok|success/.test(body), "the wrapper must not inspect the outcome");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
