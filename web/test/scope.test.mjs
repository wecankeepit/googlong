// The web's mirror of the one scope rule (web/src/scope.ts ← functions/src/scope.ts): the same text,
// and the server's own cases (functions/test/scope.test.mjs) run against the copy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WHOLE, inScope, isWhole, parseScope, pathOfUrl, scopeKey } from "../src/scope.ts";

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

t("the mirror is the server's file, byte for byte, from its first declaration on", () => {
  const from = (src) => {
    const at = src.indexOf("/** At most this many prefixes");
    assert.ok(at >= 0, "positive control: the marker is found");
    return src.slice(at);
  };
  const server = readFileSync(new URL("../../functions/src/scope.ts", import.meta.url), "utf8");
  const mine = readFileSync(new URL("../src/scope.ts", import.meta.url), "utf8");
  assert.equal(from(mine), from(server));
});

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
  // "/drugs" covers "/drugstore/" by string prefix, and that is the rule; "/drugs/" does not.
  assert.deepEqual(parseScope({ prefixes: ["/drugs", "/drugstore/"] }), { prefixes: ["/drugs"] });
  assert.deepEqual(parseScope({ prefixes: ["/drugs/", "/drugstore/"] }), { prefixes: ["/drugs/", "/drugstore/"] });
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
  assert.ok(!inScope("https://www.fda.gov/drugstore/", s), "/drugs/ does not reach /drugstore/");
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
