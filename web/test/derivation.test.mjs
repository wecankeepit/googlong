// The derivation display.
//
// This sits above a list of results it had nothing to do with, so the way it goes wrong is not a
// crash: it is a reader concluding that the queries shown are the queries that produced the page,
// or that an unchanged input means nothing happened. Both are asserted directly.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {
  derivationLines,
  derivationState,
  shouldDerive,
  shouldFetchDerivation,
} from "../src/derivation.ts";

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
  input: "canal locks",
  terms: 2,
  queries: ["canal locks"],
  phrase: "",
  prompt: "canal locks",
  crossScript: [],
  mixedScript: false,
  unchanged: true,
  cached: false,
  costDollars: 0,
  version: "8",
};
const first = (d) => derivationLines(d)[0];
const all = (d) => derivationLines(d).join(" | ");

// The user's instruction: identity is a legitimate output. "Processed, nothing to add" must not
// read as "not processed", which is a different claim about a different thing.
t("an unchanged input is reported as a result, not as an absence", () => {
  const line = first(base);
  assert.match(line, /searched as typed/);
  assert.match(line, /processed, nothing to add/);
});

t("the input as typed leads, and the rest are additions to it", () => {
  const line = first({ ...base, queries: ["canal locks", "canal lock engineering"], unchanged: false });
  assert.match(line, /as typed, and also/);
  assert.ok(line.includes("“canal lock engineering”"), line);
  // The input itself is not repeated as though it were a derivation of itself.
  assert.equal(line.match(/canal locks/g)?.length ?? 0, 0, "the as-typed form is named, not quoted back");
});

t("the exact-phrase form is its own line and keeps its quotes", () => {
  const out = all({ ...base, input: "what is the meaning of life?", terms: 6, phrase: '"meaning of life"' });
  assert.match(out, /exact phrase/);
  assert.ok(out.includes('"meaning of life"'), out);
});

// A natural-language form displayed beside keyword ones implies a retriever is waiting for it.
// None is — every source runs in explicit keyword mode by the user's standing instruction.
t("the information-need form says nothing consumes it", () => {
  const out = all({ ...base, prompt: "The mechanics of canal locks." });
  assert.match(out, /information need/);
  assert.match(out, /no source takes this yet/);
});

t("a prompt identical to the input is not shown twice", () => {
  assert.ok(!all(base).includes("information need"), all(base));
});

t("a mixed-script query says so even when the cross-script leg is off", () => {
  const out = all({ ...base, input: "Macaron AI 记忆", terms: 3, queries: ["Macaron AI 记忆"], mixedScript: true });
  assert.match(out, /mixes scripts/);
  assert.match(out, /cross-script derivation off/);
});

t("a cross-script form is shown as an addition, never as a replacement", () => {
  const out = all({
    ...base,
    input: "Macaron AI 记忆",
    terms: 3,
    queries: ["Macaron AI 记忆"],
    crossScript: ["Macaron AI memory"],
    mixedScript: true,
  });
  assert.ok(out.includes("“Macaron AI memory”"), out);
  assert.match(out, /also/);
  assert.match(out, /searched as typed/, "the query's own form is still what was searched");
});

t("an all-Latin query says nothing about scripts at all", () => {
  assert.ok(!all(base).includes("script"), all(base));
});

t("the term count is always present, because it is what the model was told", () => {
  for (const terms of [1, 2, 30]) assert.ok(first({ ...base, terms }).includes(String(terms)));
});

t("one term is not pluralised", () => {
  assert.match(first({ ...base, terms: 1 }), /1 term /);
});

t("an empty box has no forms", () => {
  assert.equal(shouldDerive(""), false);
  assert.equal(shouldDerive("   "), false);
  assert.equal(shouldDerive("rag"), true);
});

// ---------- four causes, one rendering ----------
//
// The user ran a search with `show derivation` on and no line appeared. It had not failed: the
// derivation was written to Firestore 3.1 s after the search started, with three good index-shaped
// queries in it. The surface simply could not say which kind of nothing it was — off, in flight,
// failed, or stranded all rendered identically, so a broken feature and a slow one look the same.

const ready = { input: "a", terms: 1, queries: ["a"], phrase: null, prompt: null, crossScript: [], mixedScript: false, unchanged: true, cached: true, costDollars: 0 };

t("the setting being off is the one honest silence", () => {
  assert.equal(derivationState({ enabled: false, input: "a", derivation: ready, failed: false }), "off");
});

t("empty input has nothing to derive and says nothing", () => {
  assert.equal(derivationState({ enabled: true, input: "   ", derivation: null, failed: false }), "off");
});

t("on, with nothing yet and no failure, is pending — not silence", () => {
  assert.equal(derivationState({ enabled: true, input: "a", derivation: null, failed: false }), "pending");
});

t("a failure is its own state, distinguishable from still working", () => {
  assert.equal(derivationState({ enabled: true, input: "a", derivation: null, failed: true }), "failed");
});

t("a held derivation outranks a stale failure flag", () => {
  assert.equal(derivationState({ enabled: true, input: "a", derivation: ready, failed: true }), "ready");
});

// ---------- the stamp may not outlive what it guards ----------
//
// Starting a search cleared `derivation` and left `derivedStamp` set. Re-running a query the
// session had already derived then returned early on the stamp and never fetched again: the line
// was gone for good, with the setting still on and nothing on screen saying so. The stamp's job is
// to stop a re-render buying the same derivation twice, and a remembered request with nothing to
// show for it is not a reason to skip the request.

t("a new question is always asked", () => {
  assert.equal(
    shouldFetchDerivation({ stamp: "b", lastStamp: "a", held: ready, failed: false, inFlight: false }),
    true
  );
});

t("a new question is asked even while the old one is in flight", () => {
  // The answer coming back is for a query the reader has moved on from.
  assert.equal(
    shouldFetchDerivation({ stamp: "b", lastStamp: "a", held: null, failed: false, inFlight: true }),
    true
  );
});

t("the same question is not asked twice while it is in flight", () => {
  // The regression the in-flight flag exists to prevent: without it, any unrelated re-render
  // during the 3 s a derivation takes would buy a second one.
  assert.equal(
    shouldFetchDerivation({ stamp: "a", lastStamp: "a", held: null, failed: false, inFlight: true }),
    false
  );
});

t("the same question is not asked again while we hold the answer", () => {
  assert.equal(
    shouldFetchDerivation({ stamp: "a", lastStamp: "a", held: ready, failed: false, inFlight: false }),
    false
  );
});

t("a remembered request with nothing to show for it is retried", () => {
  // This is the stranding bug, stated as the assertion that would have caught it.
  assert.equal(
    shouldFetchDerivation({ stamp: "a", lastStamp: "a", held: null, failed: false, inFlight: false }),
    true
  );
});

t("a failure is not retried on every render", () => {
  // The reader can see the failure; retrying it on each re-render would spend a call per frame.
  assert.equal(
    shouldFetchDerivation({ stamp: "a", lastStamp: "a", held: null, failed: true, inFlight: false }),
    false
  );
});

// The rules above are right and the WIRING is what stranded the surface, so the wiring is
// asserted too. `derivedStamp` guards `derivation`; a reset that clears one and not the other
// leaves a remembered request with no answer, which is the exact state the bug lived in.
const APP = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

t("clearing the derivation also clears the stamp that guards it", () => {
  const i = APP.indexOf("setDerivation(null);\n    //");
  const at = i >= 0 ? i : APP.indexOf("setDerivation(null);");
  assert.ok(at > 0, "the reset must still clear the derivation");
  // Within the same reset block, not merely somewhere in the file.
  const near = APP.slice(at, at + 700);
  assert.match(
    near,
    /derivedStamp\.current = null;/,
    "the stamp has to be cleared with the value it guards, or a repeated query never re-fetches"
  );
  assert.match(near, /deriveInFlight\.current = false;/, "an in-flight marker must not outlive the search");
});


// **Clearing both is necessary and was not sufficient.** The reset above clears the derivation and
// the stamp precisely so a refetch can happen — but the effect that would fetch did not depend on
// either, so nothing re-ran. `searchKey` is `query|numResults|cseOn|cse.min|cse.max`, and the
// derivation effect depends on none of the last four: changing the result count or a cse window
// cleared the derivation and stranded the surface on "derivation: working…", with no request in
// flight and nothing that would ever start one.
//
// `shouldFetchDerivation` would have said yes. Nobody asked it. So the test is about the wiring,
// which is the only place this could go wrong: the pure function is right and stays right.
t("the effect that fetches a derivation depends on the values it reads", () => {
  const at = APP.indexOf("const fetchIt = shouldFetchDerivation({");
  assert.ok(at > 0, "the fetch guard must still be here");
  const deps = APP.slice(at, APP.indexOf("]);", at) + 3);
  for (const dep of ["derivation", "deriveFailed"]) {
    assert.match(
      deps.slice(deps.lastIndexOf("}, [")),
      new RegExp(`\\b${dep}\\b`),
      `${dep} is read by the guard and must be a dependency, or clearing it from outside cannot re-run this`
    );
  }
});

// The state the strand left behind, stated as the pure question: nothing held, nothing failed, and
// a stamp that no longer matches. This already passed — which is the point. The function was never
// the problem.
t("after a reset, a fetch is due: no stamp, nothing held, no failure", () => {
  assert.equal(
    shouldFetchDerivation({ stamp: "q|en|false", lastStamp: null, held: null, failed: false, inFlight: false }),
    true
  );
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
