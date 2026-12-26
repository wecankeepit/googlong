// Turning a row we can reach into a row we can place.
//
// Google publishes no links now; with `accept_unlinked` the rows arrive with tokens instead. The
// failures worth guarding are not arithmetic — they are a provisional address surviving into
// something that persists, and a row kept on the page with no address behind it.
import { strict as assert } from "node:assert";
import { applyResolved, countNew, landedUrls, pendingTokens, tokenOf } from "../lib/resolve.js";
import { PROVISIONAL_SCHEME } from "../lib/common.js";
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

const prov = (tok) => `${PROVISIONAL_SCHEME}${tok}`;
const row = (url, over = {}) => ({ url, title: over.title ?? "T", snippet: "", publishedDate: null, author: null, text: null, source: "google", ...over });

t("a token is read out of a provisional address and nothing else is", () => {
  assert.equal(tokenOf(prov("abc")), "abc");
  assert.equal(tokenOf("https://example.com/goto:abc"), null, "a real url that mentions the scheme is not provisional");
  assert.equal(tokenOf("https://example.com/a"), null);
});

// ---------- what we spend a request on ----------

t("tokens are taken in the engine's rank order, not ours", () => {
  const rows = [row("https://a.example/1"), row(prov("t1")), row(prov("t2")), row(prov("t3"))];
  assert.deepEqual(pendingTokens(rows, 3), ["t1", "t2", "t3"]);
});

t("the batch is a cap, because the site gap makes a fourth token cost two more seconds", () => {
  const rows = [prov("t1"), prov("t2"), prov("t3"), prov("t4"), prov("t5")].map((u) => row(u));
  assert.deepEqual(pendingTokens(rows, 3), ["t1", "t2", "t3"]);
});

t("linked rows never consume the batch", () => {
  // Every real url in front of a token is a row we already have; spending the cap on them would
  // buy nothing and the cap is the scarce thing.
  const rows = [row("https://a/1"), row("https://a/2"), row("https://a/3"), row(prov("t1"))];
  assert.deepEqual(pendingTokens(rows, 3), ["t1"]);
});

t("a duplicate token is asked for once", () => {
  assert.deepEqual(pendingTokens([row(prov("t1")), row(prov("t1"))], 3), ["t1"]);
});

t("no tokens means no call", () => {
  assert.deepEqual(pendingTokens([row("https://a/1")], 3), []);
});

// ---------- "until K new", not "until K resolved" ----------

t("an address every other engine already returned is not new", () => {
  const known = new Set(["https://a.example/1"]);
  const byToken = new Map([["t1", "https://a.example/1"]]);
  assert.equal(countNew(byToken, known), 0, "resolving what we already hold spends a request for nothing");
});

t("newness is judged on the normalised url, as dedupe judges it", () => {
  // Otherwise the stopping rule and the merge disagree about what counts as the same page, and
  // the rule would keep buying rows the merge is about to collapse.
  const known = landedUrls({ exa: [row("https://A.Example.com/x/?utm_source=q")] });
  assert.equal(countNew(new Map([["t1", "https://a.example.com/x"]]), known), 0);
});

t("a genuinely new address counts", () => {
  assert.equal(countNew(new Map([["t1", "https://b/2"]]), new Set(["https://a/1"])), 1);
});

t("landedUrls never contains a provisional address", () => {
  const known = landedUrls({ google: [row(prov("t1")), row("https://a/1")] });
  assert.equal(known.size, 1);
  assert.ok([...known].every((u) => !u.startsWith(PROVISIONAL_SCHEME)));
});

// ---------- what happens to the rows ----------

t("a resolved row carries the real address and nothing of the token", () => {
  const out = applyResolved([row(prov("t1"))], new Map([["t1", "https://real/1"]]));
  assert.equal(out.rows[0].url, "https://real/1");
  assert.equal(out.resolved, 1);
  assert.ok(!JSON.stringify(out.rows[0]).includes(PROVISIONAL_SCHEME), "no token may survive into the row");
});

t("a row whose title fell back to its provisional address gets the real one", () => {
  const out = applyResolved([row(prov("t1"), { title: prov("t1") })], new Map([["t1", "https://real/1"]]));
  assert.equal(out.rows[0].title, "https://real/1", "a card must not be titled goto:…");
});

t("an unresolved row is dropped, and the drop is counted", () => {
  // It cannot be deduped, measured, graded, cached or opened — the address is the row's whole
  // identity downstream. A card whose link goes nowhere is worse than the row not being there.
  const out = applyResolved([row(prov("t1")), row("https://a/1")], new Map());
  assert.deepEqual(out.rows.map((r) => r.url), ["https://a/1"]);
  assert.equal(out.unresolved, 1);
  assert.equal(out.resolved, 0);
});

t("a linked row is untouched by a resolve that returned nothing", () => {
  const linked = row("https://a/1");
  const out = applyResolved([linked], new Map());
  assert.deepEqual(out.rows, [linked]);
  assert.equal(out.unresolved, 0);
});

t("a token the reply did not mention is treated as no address, never as an empty one", () => {
  // The reply returns only what it resolved. Filling in a blank would put a row on the page whose
  // address we invented.
  const out = applyResolved([row(prov("t1")), row(prov("t2"))], new Map([["t2", "https://real/2"]]));
  assert.deepEqual(out.rows.map((r) => r.url), ["https://real/2"]);
  assert.equal(out.unresolved, 1);
});

// ---------- the rule is named as what it guarantees ----------
//
// The stopping rule is resolve-until-K-new-among-what-has-landed: the sources run concurrently, so
// the set a row is judged new against is whatever has finished. That is a deliberate trade — it
// never over-spends, and the strong form would cost the guarantee that a source appears the moment
// its own branch ends. But a field called `resolvedNew` would be read cold as "new to this search",
// which it is not, and a rule that reads as a guarantee while being a best effort is the exact
// defect this repo spent a night on. Authored knowingly is still authored.
// Comments blanked, not deleted: the doc comment for this very field explains why a bare
// `resolvedNew` would mislead, and quoting the bad name is not using it. Third time tonight a
// scan flagged its own documentation.
const INDEX = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
  .replace(/^[ \t]*\/\/.*$/gm, (m) => m.replace(/[^\n]/g, " "));

t("the persisted field says what it was measured against", () => {
  assert.ok(
    !/\bresolvedNew\b(?!AmongLanded)/.test(INDEX),
    "a bare `resolvedNew` reads as a guarantee the rule does not make"
  );
  assert.match(INDEX, /resolvedNewAmongLanded/, "the qualifier is the point of the name");
});

t("the set it is measured against is the landed one, and says so", () => {
  assert.match(INDEX, /const landed = landedUrls\(bySource\)/);
  assert.match(INDEX, /countNew\(rr\.byToken, landed\)/);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall resolve tests passed");
