// Which stored summary wins when a candidate has two.
//
// `findSummary` returns the first hit over `SUMMARY_KINDS`, and one (url, query, lang) genuinely
// holds two documents: a `snippet` summary written from the listing blurb when no page text was
// fetched, and later a full-text one once a fetch succeeded. The full one wins because it sits
// earlier in an array whose name says "kinds" and whose shape is a priority order.
//
// Nothing else asserts that. Appending a kind, alphabetising, or grouping the media types would
// start serving the blurb in place of the page, and every other test would pass because A summary
// was still found.
import { strict as assert } from "node:assert";
import { FULL_TEXT_KINDS, SUMMARY_KINDS, fromListing } from "../lib/enrich.js";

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

t("the listing-blurb summary ranks behind every full-text kind", () => {
  const snippet = SUMMARY_KINDS.indexOf("snippet");
  assert.notEqual(snippet, -1, "snippet must be looked up at all");
  for (const k of FULL_TEXT_KINDS) {
    const i = SUMMARY_KINDS.indexOf(k);
    assert.notEqual(i, -1, `${k || "page"} must be looked up at all`);
    assert.ok(i < snippet, `"${k || "page"}" must be preferred over "snippet", got ${i} vs ${snippet}`);
  }
});

t("every kind a writer uses is looked up", () => {
  // The five literals in enrich.ts plus the default "" that pageSummary writes under.
  for (const k of ["", "paper", "book", "snippet", "tv", "video"]) {
    assert.ok(SUMMARY_KINDS.includes(k), `missing kind: "${k}"`);
  }
});

t("the order has no duplicates, which would make the preference ambiguous", () => {
  assert.equal(new Set(SUMMARY_KINDS).size, SUMMARY_KINDS.length);
});

// The label is a claim about the document in hand. A failed read is a claim about one we could
// not reach, and folding them together tagged a rich page-derived summary as a blurb whenever a
// higher-priority read blipped — false about material the model can see, which hands the grader a
// contradiction and invites it to discount good text.
t("a listing-derived summary is labelled as one", () => {
  assert.equal(fromListing({ page: {}, kind: "snippet", mayBeDowngraded: false }), true);
});

t("a page-derived summary is never labelled, even when a better read failed", () => {
  for (const kind of FULL_TEXT_KINDS) {
    assert.equal(
      fromListing({ page: {}, kind, mayBeDowngraded: true }),
      false,
      `"${kind || "page"}" served after a failed read is still page-derived`
    );
  }
});

t("a genuine downgrade is still labelled, because it is genuinely a blurb", () => {
  assert.equal(fromListing({ page: {}, kind: "snippet", mayBeDowngraded: true }), true);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
