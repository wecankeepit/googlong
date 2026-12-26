// Searching a derived query instead of the words that were typed.
//
// The whole feature turns on one thing being true and one thing being false: the derived form IS
// the search's identity, and the typed form is NOT part of it. Get the second wrong and two
// questions that derive alike stop sharing a cache entry — silently, with a bill as the only
// symptom.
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

const SRC = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
  .replace(/^[ \t]*\/\/.*$/gm, (m) => m.replace(/[^\n]/g, " "));

t("the cache key is built from params and nothing else", () => {
  assert.match(
    SRC,
    /const key = sha1\(`\$\{CACHE_VERSION\}\\n\$\{setStamp\}\\n\$\{JSON\.stringify\(params\)\}`\)/,
    "if the key stops being a function of params alone, the reasoning below stops holding"
  );
});

t("the typed query never enters params, so two inputs that derive alike share an entry", () => {
  // The point of the feature's caching: "what are alternatives to RAG" and "better RAG
  // alternatives" derive to the same query and should cost one search, not two.
  const i = SRC.indexOf("function normalize(");
  assert.ok(i > 0, "normalize must exist");
  const body = SRC.slice(i, SRC.indexOf("\n}\n", i));
  assert.ok(!/asTyped/.test(body), "asTyped inside normalize would put it in the cache key");
});

t("asTyped is read straight off the request, outside params", () => {
  assert.match(SRC, /const asTypedRaw = \(request\.data\?\.asTyped/);
});

t("an empty or unchanged asTyped is not stored", () => {
  // Its absence is the statement "this is the query the searcher wrote". Storing the typed form
  // on every search would make that absence mean nothing, which is the defect we spent a day
  // removing from four other fields.
  assert.match(SRC, /asTypedRaw && asTypedRaw !== params\.query \? asTypedRaw : ""/);
  assert.match(SRC, /\.\.\.\(asTyped \? \{ asTyped \} : \{\}\)/);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall derived-search tests passed");
