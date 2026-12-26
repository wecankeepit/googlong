// The one definition of what a selected branch of a domain matches (functions/src/scope.ts).
import assert from "node:assert/strict";
import { WHOLE, inScope, isWhole, parseScope, pathOfUrl, scopeKey } from "../lib/scope.js";

let failed = 0;
const t = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
};

t("absent, null, no prefixes and \"/\" are all the whole corpus", () => {
  for (const raw of [undefined, null, {}, { prefixes: [] }, { prefixes: ["/"] }, { prefixes: ["/drugs/", "/"] }]) {
    const s = parseScope(raw);
    assert.equal(typeof s, "object");
    assert.ok(isWhole(s), JSON.stringify(raw));
  }
  assert.equal(scopeKey(WHOLE), "");
});

t("a malformed scope is refused with a sentence, never widened to everything", () => {
  for (const raw of ["/drugs/", ["/drugs/"], { prefixes: "/drugs/" }, { prefixes: [3] }, { prefixes: ["drugs/"] }, { prefixes: ["https://fda.gov/drugs/"] }, { prefixes: ["/a b"] }, { prefixes: ["/" + "x".repeat(600)] }, { prefixes: Array.from({ length: 51 }, (_, i) => `/p${i}/`) }]) {
    assert.equal(typeof parseScope(raw), "string", JSON.stringify(raw).slice(0, 60));
  }
});

t("prefixes are deduplicated, sorted, and a covered prefix is dropped", () => {
  const s = parseScope({ prefixes: ["/drugs/news/", "/food/", "/drugs/", "/food/"] });
  assert.deepEqual(s, { prefixes: ["/drugs/", "/food/"] });
  assert.equal(scopeKey(s), "/drugs/\n/food/");
  // "/drugs" does not cover "/drugstore/" being listed separately only by string prefix: it does, and that is the rule.
  assert.deepEqual(parseScope({ prefixes: ["/drugs", "/drugstore/"] }), { prefixes: ["/drugs"] });
});

t("the path of a URL is its path and query, whatever the host", () => {
  assert.equal(pathOfUrl("https://www.fda.gov/drugs/news?id=3#top"), "/drugs/news?id=3");
  assert.equal(pathOfUrl("http://fda.gov"), "/");
  assert.equal(pathOfUrl("https://fda.gov?x=1"), "/?x=1");
  assert.equal(pathOfUrl("ftp://fda.gov/drugs/"), null);
  assert.equal(pathOfUrl("not a url"), null);
});

t("a document is in scope when its path starts with a prefix; www and subdomains match", () => {
  const s = parseScope({ prefixes: ["/drugs/", "/food/recalls"] });
  assert.ok(inScope("https://www.fda.gov/drugs/news", s));
  assert.ok(inScope("https://fda.gov/drugs/", s));
  assert.ok(inScope("https://open.fda.gov/food/recalls-2026", s));
  assert.ok(!inScope("https://www.fda.gov/drug", s));
  assert.ok(!inScope("https://www.fda.gov/Drugs/news", s), "paths are case-sensitive");
  assert.ok(!inScope("https://www.fda.gov/about/drugs/", s), "a prefix matches at the start only");
  assert.ok(!inScope("mailto:someone", s));
});

t("the whole corpus holds everything, a non-URL included", () => {
  assert.ok(inScope("https://fda.gov/anything", WHOLE));
  assert.ok(inScope("not a url", null));
});

if (failed) {
  console.log(`\n${failed} failing`);
  process.exit(1);
}
console.log("\nall passing");
