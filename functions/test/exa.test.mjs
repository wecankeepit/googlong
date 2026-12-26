// Exa runs in a named retrieval mode, never by Exa's router.
//
// The failure this prevents is silent by construction: the adapter carried a comment saying
// keyword was the default, and every one of 356 cached searches ran `auto`, because the client
// always sent a type and the `?? "keyword"` never applied. Nothing errored and nothing on screen
// said which mode ran.
import { strict as assert } from "node:assert";
import { exaMode, exaSearch, resolvedMode } from "../lib/adapters/exa.js";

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

t("an explicit neural choice is preserved", () => {
  // The one value that must survive: the user is about to want it, and it names a real mode.
  assert.equal(exaMode("neural"), "neural");
});

t("keyword stays keyword", () => {
  assert.equal(exaMode("keyword"), "keyword");
});

t("the routing modes become keyword", () => {
  // `auto` and `fast` are routing, not retrieval. Exa documents neither as saying which
  // retrieval it performs, so neither can be sent when the point is sending it explicitly.
  assert.equal(exaMode("auto"), "keyword");
  assert.equal(exaMode("fast"), "keyword");
});

t("an absent type becomes keyword, never an omitted field", () => {
  // An omitted `type` means Exa's own default, which is its router — so "absent" is the most
  // dangerous input here, not the most harmless.
  assert.equal(exaMode(undefined), "keyword");
  assert.equal(exaMode(null), "keyword");
  assert.equal(exaMode(""), "keyword");
});

t("anything unrecognised becomes keyword rather than being passed through", () => {
  // A client two deploys old, a hand-edited URL, a replayed cache entry, a new vendor mode we
  // have never evaluated. All of them land on the mode we can describe.
  for (const v of ["deep", "instant", "deep-reasoning", "NEURAL", 123, {}, []]) {
    assert.equal(exaMode(v), "keyword", JSON.stringify(v));
  }
});

// ---- what Exa says it actually did ----

t("the billed mode is read from the cost breakdown", () => {
  // Measured against the live API on 2026-09-11: sending "keyword" bills search.keyword, and
  // both "auto" and an omitted type bill search.neural. The cost line is the only place the
  // mode is observable, so it is the only honest source for the label on the card.
  assert.equal(resolvedMode({ costDollars: { total: 0.007, search: { keyword: 0.007 } } }), "keyword");
  assert.equal(resolvedMode({ costDollars: { total: 0.007, search: { neural: 0.007 } } }), "neural");
});

t("resolvedSearchType is not trusted, because Exa returns it empty", () => {
  // It ships on every response and is "" every time. A field whose name promises exactly this
  // answer and never gives it is worse than one that is absent.
  assert.equal(
    resolvedMode({ resolvedSearchType: "", costDollars: { search: { keyword: 0.007 } } }),
    "keyword"
  );
  // If Exa ever starts populating it, it wins — it is the vendor stating the answer outright.
  assert.equal(
    resolvedMode({ resolvedSearchType: "neural", costDollars: { search: { keyword: 0.007 } } }),
    "neural"
  );
});

t("an unreadable envelope reports null rather than guessing", () => {
  // null makes the card say "unverified". Inferring a mode from result quality would be exactly
  // the false assurance this task exists to prevent.
  assert.equal(resolvedMode({}), null);
  assert.equal(resolvedMode({ costDollars: { total: 0.007 } }), null);
  // Two keys is ambiguous — a future response shape we have not seen — so it also says nothing.
  assert.equal(resolvedMode({ costDollars: { search: { keyword: 0.004, neural: 0.003 } } }), null);
});

// ---- the request that actually goes out ----

/** Captures the body exaSearch posts, without reaching the network. */
async function bodySentFor(opts) {
  const real = globalThis.fetch;
  let sent = null;
  globalThis.fetch = async (_url, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, json: async () => ({ results: [], costDollars: { total: 0.007, search: { keyword: 0.007 } } }) };
  };
  try {
    await exaSearch("a query", 10, opts, "test-key");
  } finally {
    globalThis.fetch = real;
  }
  return sent;
}

await (async () => {
  const cases = [
    [{ type: "neural" }, "neural", "an explicit neural request goes out as neural"],
    [{ type: "keyword" }, "keyword", "keyword goes out as keyword"],
    [{ type: "auto" }, "keyword", "a routing mode is rewritten before it leaves"],
    [{ type: "fast" }, "keyword", "so is fast"],
    [{}, "keyword", "an absent type is filled in, never omitted"],
  ];
  for (const [opts, want, why] of cases) {
    const body = await bodySentFor(opts);
    try {
      // The field must be PRESENT: an omitted `type` means Exa's own default, which is its
      // router, so "absent" is the dangerous case rather than the harmless one.
      assert.ok("type" in body, "no type field was sent at all");
      assert.equal(body.type, want);
      console.log(`ok   ${why}`);
    } catch (e) {
      failures++;
      console.error(`FAIL ${why}\n     ${e.message}`);
    }
  }
})();

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
