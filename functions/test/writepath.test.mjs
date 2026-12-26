// An optional field in a mergeFields payload is destructive.
//
// `db.settings({ ignoreUndefinedProperties: true })` strips the value while `Object.keys()` keeps
// the key — so the field is named for merging with nothing behind it, and Firestore reads that as
// *remove this field*. Probed against real Firestore, because a mock cannot show it: the setting is
// the client's and the deletion is the server's.
//
//   seeded                      {"keep":"A","cseVideoCount":7}
//   set({keep:"B", cseVideoCount:undefined}, {mergeFields:["keep","cseVideoCount"]})
//   after                       {"keep":"B"}        no error, no warning
//
// `?? null` is not the fix — the same probe wrote `null` over the stored 7, losing the value
// visibly rather than silently. Only omitting the key preserves it.
//
// **These pin the deletion, not the write.** A test that only checked the happy path passes today.
import { strict as assert } from "node:assert";
import { mergeBySource, unrecordedSources, writableFields } from "../lib/index.js";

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

t("an undefined value takes its key out of the payload entirely", () => {
  const out = writableFields({ keep: "B", cseVideoCount: undefined });
  assert.deepEqual(out, { keep: "B" });
  assert.deepEqual(Object.keys(out), ["keep"], "and out of mergeFields, which is built from these");
});

// The case that matters: a partial refresh of a curated search with no video set selected must not
// erase the count the original full search recorded.
t("a field a run had nothing to say about survives the run", () => {
  const videoSet = undefined;
  const payload = { cseMatched: 12, cseVideoCount: videoSet?.count };
  const fields = writableFields(payload);
  assert.ok(!("cseVideoCount" in fields), "naming it would delete the stored count");
  assert.ok("cseMatched" in fields, "while everything the run did compute is still written");
});

// null is a value and must reach the document: a field that genuinely needs clearing writes null
// deliberately, and that now reads as the decision it is.
t("null is written, because clearing on purpose is different from having nothing to say", () => {
  assert.deepEqual(writableFields({ exaResolved: null }), { exaResolved: null });
});

t("falsy values that are not undefined are all kept", () => {
  const out = writableFields({ a: 0, b: "", c: false, d: null, e: NaN });
  assert.deepEqual(Object.keys(out).sort(), ["a", "b", "c", "d", "e"]);
});

t("an empty payload stays empty rather than becoming a delete-everything", () => {
  assert.deepEqual(writableFields({}), {});
  assert.deepEqual(writableFields({ a: undefined }), {});
});

t("nested undefined is left alone, because only top-level keys are merge fields", () => {
  const out = writableFields({ chosen: { web: undefined, video: null } });
  assert.deepEqual(out, { chosen: { web: undefined, video: null } },
    "a nested key is not a mergeFields path, so it cannot delete a sibling");
});

// ---------- results without a recorded question ----------
//
// The one invariant behind `asked()`, stated once rather than at nineteen call sites. Every other
// shape of absence is legitimate and means something: a source skipped for budget, an
// `unavailable` one, a source asked that answered with nothing. Results with no question is the
// only one that is simply a gap in the record.
t("a source with results and no recorded question is reported", () => {
  assert.deepEqual(unrecordedSources({ google: [1, 2] }, {}), ["google"]);
});

t("a source asked and answered with nothing is not a gap", () => {
  assert.deepEqual(unrecordedSources({ google: [] }, { google: [{ engine: "serper", q: "a" }] }), []);
});

t("a source with neither results nor a question is not a gap", () => {
  // Budget exhausted, or never reached. There is nothing to record and nothing wrong.
  assert.deepEqual(unrecordedSources({ google: [] }, {}), []);
});

t("a recorded source with results is not a gap", () => {
  assert.deepEqual(unrecordedSources({ google: [1] }, { google: [{ engine: "serper", q: "a" }] }), []);
});

t("every gap is named, not just the first", () => {
  assert.deepEqual(unrecordedSources({ google: [1], video: [1], tv: [] }, {}), ["google", "video"]);
});


// ---------- a per-source record survives a partial refresh ----------
//
// Writing these fields unconditionally is what makes their absence readable. Writing them
// unconditionally AND whole would be a regression, because `mergeFields` replaces a named field
// entirely: a refresh that re-ran one source would overwrite the map with that source's answer
// alone and wipe the record for the ten sources whose results the entry still serves. The panel
// would then say "not asked" over results that came from real questions.

t("a refresh keeps the record of sources it did not re-run", () => {
  const seeded = { google: "cse", video: "via=serper" };
  assert.deepEqual(mergeBySource(seeded, {}, ["ia_scholar"]), seeded);
});

t("a re-run source takes this run's answer", () => {
  assert.deepEqual(
    mergeBySource({ google: "cse", video: "via=serper" }, { google: "via=serper" }, ["google"]),
    { google: "via=serper", video: "via=serper" }
  );
});

t("a re-run source with nothing to say loses its stale record", () => {
  // google was skipped last time and asked this time. A standing "skipped: cse" must not outlive
  // the run that skipped — that is the same untruth as a label describing results nobody serves.
  assert.deepEqual(mergeBySource({ google: "cse" }, {}, ["google"]), {});
});

t("a full search keeps nothing, because it produced everything", () => {
  assert.deepEqual(
    mergeBySource({ google: "cse", video: "x" }, { video: "y" }, ["google", "video", "tv"]),
    { video: "y" }
  );
});

t("no seed is this run's answer alone", () => {
  assert.deepEqual(mergeBySource(undefined, { google: "cse" }, ["google"]), { google: "cse" });
});

t("an empty result is a value, not an omission", () => {
  // The whole point of the change: `{}` is written, and `writableFields` must keep it, or the
  // field goes back to being absent and unreadable.
  const fields = writableFields({ onebrowserSkipped: mergeBySource(undefined, {}, ["google"]) });
  assert.ok("onebrowserSkipped" in fields, "an empty map must still be written");
  assert.deepEqual(fields.onebrowserSkipped, {});
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
