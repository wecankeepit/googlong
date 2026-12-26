// The search write must not be able to reach the graded halves of a cache entry.
//
// It could once: `cacheRef.set({...})` with no merge destroyed `grades` and `interpretation`, and
// because a reliably-failing source made every page load a partial refresh, it happened constantly.
// The grades came back for free from the per-hit cache; the interpretation had no such cache and
// four searches lost theirs permanently.
//
// Two defences, and this asserts both. `mergeFields` names exactly what the search owns, so an
// unnamed field survives. And round-2 verdicts live in their own collection, so the search write
// cannot address them at all — which is stronger than trusting mergeFields to behave as believed,
// since that is precisely what was believed about grades.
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

t("the search entry is written with mergeFields, never a bare set", () => {
  const fn = src.slice(src.indexOf("function writeCacheEntry"));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  // The property, not the spelling: mergeFields must be derived from the keys actually being
  // written. Pinning `Object.keys(payload)` broke the moment undefined keys had to be dropped
  // first — an over-specified assertion failing on a change that strengthened the thing it guards.
  assert.match(body, /mergeFields: Object\.keys\(\w+\)/, "merge fields come from the payload's own keys");
  assert.match(body, /ref\.set\((\w+), \{ mergeFields: Object\.keys\(\1\)/, "and from the same object that is written");
  assert.ok(!/\{\s*merge:\s*true\s*\}/.test(body), "a plain merge unions nested maps and would resurrect a deselected source");
});

t("nothing else in the search path writes the entry directly", () => {
  // Exactly one writer: the helper. A second `cacheRef.set` anywhere is how the first one got lost.
  assert.equal((src.match(/cacheRef\.set\(/g) ?? []).length, 0, "cacheRef must go through writeCacheEntry");
  assert.equal((src.match(/writeCacheEntry\(/g) ?? []).length, 2, "the definition and its one call");
});

t("the search never names the graded fields, so mergeFields cannot carry them", () => {
  const call = src.slice(src.indexOf("writeCacheEntry(cacheRef, {"));
  const payload = call.slice(0, call.indexOf("}),"));
  for (const owned of ["grades", "interpretation", "round2"]) {
    assert.ok(!new RegExp(`\\b${owned}:`).test(payload), `search must not write "${owned}"`);
  }
});

// The stronger guarantee: a write cannot clobber what it cannot address.
t("round-2 verdicts live in their own collection, out of the search's reach", () => {
  assert.match(src, /db\.collection\("round2"\)\.doc\(/);
  assert.ok(!/collection\("searches"\)[\s\S]{0,200}round2/.test(src), "round 2 must not be a field on the search entry");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
