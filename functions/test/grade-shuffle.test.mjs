// Decorrelating binder membership from fused rank.
//
// `packBinders` walks candidates in arrival order, which is fused rank order, so binder 1 was the
// top results and binder 2 the next. Grading is comparative-in-context, so a hit's grade partly
// re-encoded its retrieval rank — and the sort then treated grade and rank as independent evidence.
//
// Measured rather than argued, and the control is the point: at temperature 0 two identical runs
// are byte-identical, so the noise floor is exactly zero. Against that floor, shuffling moved 37%
// of the top grade group on two separate searches (J=0.636 and J=0.630).
import { strict as assert } from "node:assert";
import { labelled, packBinders, seededShuffle } from "../lib/grade.js";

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

const items = Array.from({ length: 100 }, (_, i) => i);

// Seeded, not random: an unseeded shuffle would make a re-grade a different experiment, and the
// grade cache exists so the same search gets the same answer.
t("the same seed gives the same order, every time", () => {
  assert.deepEqual(seededShuffle(items, "abc"), seededShuffle(items, "abc"));
});

t("different seeds give different orders", () => {
  assert.notDeepEqual(seededShuffle(items, "abc"), seededShuffle(items, "abd"));
});

// A shuffle that dropped or duplicated a candidate would silently lose a result from the SERP.
t("nothing is lost or duplicated", () => {
  const out = seededShuffle(items, "seed");
  assert.equal(out.length, items.length);
  assert.deepEqual([...out].sort((a, b) => a - b), items);
});

t("the input array is not mutated", () => {
  const original = [...items];
  seededShuffle(items, "seed");
  assert.deepEqual(items, original);
});

t("an empty or single-item list is handled", () => {
  assert.deepEqual(seededShuffle([], "s"), []);
  assert.deepEqual(seededShuffle([7], "s"), [7]);
});

// The property the change exists for. Without the shuffle, the first binder is exactly the top 40
// by rank; with it, membership should be spread across the whole ranking.
t("shard membership stops tracking rank", () => {
  const entry = (i) => ({ id: `C${i}`, url: `u${i}`, body: "x" });
  const entries = Array.from({ length: 120 }, (_, i) => entry(i));

  const plain = packBinders(entries);
  const plainFirst = plain[0].map((e) => Number(e.url.slice(1)));
  assert.equal(Math.max(...plainFirst), 39, "unshuffled binder 1 is precisely the top 40");

  const shuffledFirst = packBinders(seededShuffle(entries, "k")).map((b) =>
    b.map((e) => Number(e.url.slice(1)))
  )[0];
  assert.ok(Math.max(...shuffledFirst) > 100, "shuffled binder 1 reaches deep into the ranking");
  assert.ok(Math.min(...shuffledFirst) < 20, "and still holds some of the top");
});

t("the binders still partition the candidates exactly", () => {
  const entries = Array.from({ length: 137 }, (_, i) => ({ id: `C${i}`, url: `u${i}`, body: "x" }));
  const flat = packBinders(seededShuffle(entries, "k")).flat().map((e) => e.url);
  assert.equal(flat.length, entries.length);
  assert.equal(new Set(flat).size, entries.length);
});

// The leak that shuffling shards alone would not have closed, and would have sharpened.
//
// The candidate label is an ordinal printed as a header on every candidate the model reads. Assign
// it over the fused ranking and C001 IS the top-ranked hit — the retrieval rank handed over on
// every line, whatever else is withheld. Assign it over the fused ranking and THEN shuffle, and a
// binder reads C003 C112 C047: the same information, now conspicuous instead of uniform.
t("labels are assigned over the shuffled order, not the ranked one", () => {
  const ranked = Array.from({ length: 120 }, (_, i) => ({ url: `u${i}` }));
  const out = labelled(seededShuffle(ranked, "k"));
  assert.equal(out[0].id, "C001");
  assert.notEqual(out[0].item.url, "u0", "C001 must not be the top-ranked candidate");
  // And no shard reads a run of scrambled ordinals: within a binder the ids stay contiguous.
  const first = packBinders(out.map((o) => ({ id: o.id, url: o.item.url, body: "x" })))[0];
  assert.deepEqual(
    first.map((e) => e.id),
    first.map((_, i) => `C${String(i + 1).padStart(3, "0")}`),
    "ids inside a binder must be C001..C0NN in order"
  );
});

t("a label maps to exactly one candidate across the whole run", () => {
  const ranked = Array.from({ length: 57 }, (_, i) => ({ url: `u${i}` }));
  const out = labelled(seededShuffle(ranked, "k"));
  assert.equal(new Set(out.map((o) => o.id)).size, 57);
  assert.equal(new Set(out.map((o) => o.item.url)).size, 57);
});

// Without a shuffle the labels still have to be a clean ascending run, because that is what ships
// when the caller does not ask for one.
t("unshuffled labelling is unchanged", () => {
  const ranked = [{ url: "a" }, { url: "b" }, { url: "c" }];
  assert.deepEqual(labelled(ranked).map((o) => o.id), ["C001", "C002", "C003"]);
  assert.equal(labelled(ranked)[0].item.url, "a");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
