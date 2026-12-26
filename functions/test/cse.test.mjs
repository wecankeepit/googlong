// What a curated search actually runs.
//
// cse mode means curated results, so a source no list can narrow has no business in the answer.
// The capture that prompted this had 48 of 85 hits from sources the lists never touched. These
// sources are not merely filtered out afterwards — they are never called, which is the
// difference between wasting Exa dollars and not spending them.
import { strict as assert } from "node:assert";
import { MODALITIES, cseSourcePlan, curatedModality } from "../lib/cseSets.js";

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

const ALL = [
  "exa", "google", "marginalia", "books", "video",
  "scholar", "ia_scholar", "podcast", "captions", "tv", "film", "archive",
];
const sets = (o) => ({ web: "none", video: "none", film: "none", paper: "none", ...o });

t("modality: every source belongs to exactly one, and only four can be curated", () => {
  // The map does two jobs — fusion merges within a modality, cse windows one — and they have to
  // agree or the app contradicts itself.
  for (const src of ALL) {
    const owners = Object.entries(MODALITIES).filter(([, list]) => list.includes(src));
    assert.equal(owners.length, 1, `${src} belongs to ${owners.length} modalities`);
  }
  assert.equal(curatedModality("exa"), "web");
  assert.equal(curatedModality("captions"), "video");
  assert.equal(curatedModality("ia_scholar"), "paper");
  assert.equal(curatedModality("film"), "film");
});

t("modality: books, podcasts and TV news are curated by nothing", () => {
  // Not an oversight — there is no list of shows or channels to rank them against, which is
  // precisely why cse mode cannot search them.
  for (const src of ["books", "podcast", "tv", "archive"]) assert.equal(curatedModality(src), null, src);
});

t("plan: a chosen set searches its modality's sources", () => {
  const p = cseSourcePlan(ALL, sets({ web: "web-curated" }));
  assert.deepEqual(p.searched, ["exa", "google", "marginalia"]);
  assert.deepEqual(p.skipped, ["books", "video", "scholar", "ia_scholar", "podcast", "captions", "tv", "film", "archive"]);
});

t("plan: \"none\" means off, not unwindowed", () => {
  // The old behaviour: a modality at "none" was simply not narrowed, so its results came back
  // uncurated in a mode whose whole purpose is curation.
  const p = cseSourcePlan(["exa", "video", "captions"], sets({ web: "web-curated", video: "none" }));
  assert.deepEqual(p.searched, ["exa"]);
  assert.deepEqual(p.skipped, ["video", "captions"]);
});

t("plan: several sets chosen at once", () => {
  const p = cseSourcePlan(ALL, sets({ web: "web-curated", paper: "laureates" }));
  assert.deepEqual(p.searched, ["exa", "google", "marginalia", "scholar", "ia_scholar"]);
  assert.ok(!p.searched.includes("books"));
  assert.ok(!p.searched.includes("tv"));
});

t("plan: every set chosen still cannot reach books, podcasts or TV news", () => {
  // The rule is about what a list can narrow, not about how many lists are chosen.
  const p = cseSourcePlan(ALL, { web: "w", video: "v", film: "f", paper: "p" });
  assert.deepEqual(p.skipped, ["books", "podcast", "tv", "archive"]);
  assert.equal(p.searched.length, 8);
});

t("plan: no sets chosen searches nothing", () => {
  const p = cseSourcePlan(ALL, sets({}));
  assert.deepEqual(p.searched, []);
  assert.equal(p.skipped.length, ALL.length);
});

t("plan: only the sources actually requested are considered", () => {
  // An unticked source is not "skipped because uncurated"; it was never asked for.
  const p = cseSourcePlan(["exa", "books"], sets({ web: "web-curated" }));
  assert.deepEqual(p.searched, ["exa"]);
  assert.deepEqual(p.skipped, ["books"]);
});

t("plan: the searched and skipped lists together account for every request, once", () => {
  const p = cseSourcePlan(ALL, sets({ web: "w", film: "f" }));
  assert.deepEqual([...p.searched, ...p.skipped].sort(), [...ALL].sort());
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
