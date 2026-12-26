// The client's copy of the curated-source rule.
//
// It exists because the controls have to say which sources are off BEFORE a search runs, and it
// has to agree with `cseSourcePlan` on the server — if it drifts, the checkboxes describe a
// search different from the one that happens.
import { strict as assert } from "node:assert";
import { curatedModality, curatedPlan, neverCurated, notCuratedLine } from "../src/curated.ts";

// The same labels the cards use. Passed in rather than imported so the module stays free of
// the bundler; the point of the test is that the line reads as the reader's own vocabulary.
const LABELS = { ia_scholar: "ia scholar", captions: "said in video", tv: "tv news", archive: "internet archive" };
const label = (s) => LABELS[s] ?? s;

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

const ALL = ["exa", "google", "marginalia", "books", "video", "scholar", "ia_scholar", "podcast", "captions", "tv", "film", "archive"];
const sets = (o) => ({ web: "none", video: "none", film: "none", paper: "none", ...o });

t("the client agrees with the server on which modality owns each source", () => {
  // Duplicated deliberately — the server cannot be imported here — so it is asserted instead.
  const expected = {
    exa: "web", google: "web", marginalia: "web",
    video: "video", captions: "video",
    scholar: "paper", ia_scholar: "paper",
    film: "film",
    books: null, podcast: null, tv: null, archive: null,
  };
  for (const [src, m] of Object.entries(expected)) assert.equal(curatedModality(src), m, src);
});

t("books, podcasts and TV news are never curated in any configuration", () => {
  for (const s of ["books", "podcast", "tv", "archive"]) assert.equal(neverCurated(s), true, s);
  for (const s of ["exa", "film", "captions"]) assert.equal(neverCurated(s), false, s);
});

t("a modality at none is off, and its sources are skipped", () => {
  const p = curatedPlan(["exa", "video", "captions"], sets({ web: "w", video: "none" }));
  assert.deepEqual(p.searched, ["exa"]);
  assert.deepEqual(p.skipped, ["video", "captions"]);
});

t("the header line names the skipped sources by their card labels", () => {
  // "ia scholar" and "said in video" are what the reader sees elsewhere; the line must match.
  assert.equal(
    notCuratedLine(["books", "podcast", "tv", "ia_scholar", "captions"], label),
    "not curated, not searched: books, podcast, tv news, ia scholar, said in video"
  );
});

t("nothing skipped means no line at all, not an empty label", () => {
  // Otherwise the header reads "not curated, not searched:" followed by nothing.
  assert.equal(notCuratedLine([], label), "");
});

t("with every list chosen, only the four uncurated kinds are named", () => {
  const p = curatedPlan(ALL, { web: "w", video: "v", film: "f", paper: "p" });
  assert.equal(notCuratedLine(p.skipped, label), "not curated, not searched: books, podcast, tv news, internet archive");
});

t("a source the user never ticked is not reported as skipped", () => {
  const p = curatedPlan(["exa"], sets({ web: "w" }));
  assert.equal(notCuratedLine(p.skipped, label), "");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
