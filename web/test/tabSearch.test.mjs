// A reopened tab shows the search it showed, stored, instead of buying it afresh (2026-12-05).
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { TAB_SEARCH_KEY, parseTabSearch, readTabSearch, tabReplayKey, writeTabSearch } from "../src/tabSearch.ts";

let failures = 0;
function t(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failures++; console.error(`FAIL ${name}\n     ${e.message}`); }
}

function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), m };
}

const body = JSON.stringify({ query: "fda device recalls", n: 10, language: "en" });
const key = "3f2a9c0d1e";

t("what the tab saved comes back, and asks for the stored key only for the same request", () => {
  const s = memStore();
  writeTabSearch({ body, key }, s);
  const saved = readTabSearch(s);
  assert.deepEqual(saved, { body, key });
  assert.equal(tabReplayKey(saved, body), key);
  // A reload after a change of settings is a different search: it is searched.
  assert.equal(tabReplayKey(saved, JSON.stringify({ query: "fda device recalls", n: 10, language: "de" })), null);
  assert.equal(tabReplayKey(saved, JSON.stringify({ query: "fda device recall", n: 10, language: "en" })), null);
});

t("a new tab, with nothing saved, searches as before", () => {
  assert.equal(readTabSearch(memStore()), null);
  assert.equal(tabReplayKey(null, body), null);
  assert.equal(readTabSearch(undefined), null, "no storage at all (a test, an old browser)");
});

t("what is not a usable entry is dropped, and nothing throws", () => {
  for (const raw of ["{not json", "null", "[]", JSON.stringify({ body }), JSON.stringify({ key }), JSON.stringify({ body: "", key }), JSON.stringify({ body, key: "   " }), JSON.stringify({ body, key: "x".repeat(200) })])
    assert.equal(parseTabSearch(raw), null, raw.slice(0, 40));
  assert.deepEqual(parseTabSearch(JSON.stringify({ body, key: ` ${key} ` })), { body, key }, "positive control: a padded key is kept, trimmed");
  const blocked = { getItem: () => { throw new Error("SecurityError"); }, setItem: () => { throw new Error("QuotaExceededError"); } };
  assert.equal(readTabSearch(blocked), null);
  writeTabSearch({ body, key }, blocked);
  const s = memStore();
  s.setItem(TAB_SEARCH_KEY, "{broken");
  assert.equal(readTabSearch(s), null);
});

t("the page asks for the tab's stored search on its first search only, and remembers each search it shows", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /const \[tabSaved\] = useState\(\(\) => readTabSearch\(\)\);/);
  assert.match(app, /const fromTab = tabReplayTaken\.current \? null : tabReplayKey\(tabSaved, JSON\.stringify\(bodyRef\.current\)\);\n\s*tabReplayTaken\.current = true;/);
  // A history click's own key wins; the tab's is the fallback.
  assert.match(app, /replay && replay\.query === bodyRef\.current\.query \? \{ replay: replay\.key \} : fromTab \? \{ replay: fromTab \} : \{\}/);
  assert.match(app, /writeTabSearch\(\{ body: JSON\.stringify\(bodyRef\.current\), key: resp\.key \}\);/);
  // Written only for an answer known to answer the request on screen.
  const w = app.indexOf("writeTabSearch({");
  assert.match(app.slice(w - 200, w), /shownKey\.current !== requestKey\) return;/);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
