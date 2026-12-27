// Index segments at publish and their merges in tiers (PLAN, "Step 6c"); beside read.test.mjs, which says what the scan is.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirStore } from "../lib/merge/store.js";
import { objectStoreOf } from "../lib/clone/store.js";
import { writePart, publishParts, heldTexts } from "../lib/vendor/publish.js";
import { docId } from "../lib/vendor/clone-parts.js";
import { searchSelection, scanSelection } from "../lib/read/search.js";
import { genDocs, rng, FUNCTION_WORDS } from "../scripts/read-corpus-gen.mjs";
import { c, corpus, D, done, same, t } from "./read.shared.mjs";

await t("segments at publish, merged in tiers: each version answers as the scan through its own v{n}.json; every index file is written once and an old version's stay valid", async () => {
  const { indexVersion, coverOf, sourcesOf, readVersionIndex } = await import("../lib/read/tiers.js");
  const { indexDomain } = await import("../lib/corpusIndex.js");
  const TIERS = [2, 4];
  const vocab = [...FUNCTION_WORDS, ...Array.from({ length: 800 }, (_, i) => `w${i.toString(36)}`), "boxes", "box"];
  const docs = [...genDocs({ n: 270, seed: 3, vocab, meanWords: 60, sigma: 0.6, cjk: 0.05, sections: 9 })].map((d) => ({ ...d, crawl: "CC-MAIN-2025-05", source: "cc" }));
  // Nine parts of 30; parts 5 and 8 re-capture earlier pages with new text, and one repeats a text.
  const runs = Array.from({ length: 9 }, (_, k) => docs.slice(k * 30, (k + 1) * 30));
  runs[4] = [...runs[4], ...docs.slice(0, 10).map((d, i) => ({ ...d, text: `${d.text} again ${i}`, capturedAt: "2026-01-01T00:00:00Z" }))];
  runs[7] = [...runs[7], { ...docs[40], url: "https://www.e.gov/s1/t1/elsewhere", title: "okapi" }];
  const root = mkdtempSync(join(tmpdir(), "tiers-"));
  const st = objectStoreOf(dirStore(root));
  const indexDir = (name) => join(root, `corpora/${D}/index/${name}`);
  const files = () => new Map(readdirSync(join(root, `corpora/${D}/index`), { recursive: true }).filter((f) => /\.(parquet|json)$/.test(f)).map((f) => [f, createHash("sha1").update(readFileSync(join(root, `corpora/${D}/index`, f))).digest("hex")]));
  const r = rng(9);
  const qs = [];
  for (let i = 0; i < 40; i++) {
    const w = docs[Math.floor(r() * docs.length)].text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const a = w[Math.floor(r() * w.length)] ?? "x";
    const b = w[Math.floor(r() * w.length)] ?? "y";
    qs.push(i % 4 === 0 ? `${a} -${b}` : i % 4 === 1 ? `${a} OR ${b}` : i % 4 === 2 ? `"${a} ${b}"` : `${a} ${b}`);
  }
  qs.push("okapi", "again", "box");
  let prev = null;
  const seen = new Map();
  const answers = new Map();
  const ask = async (v) => {
    const out = [];
    for (const q of qs) {
      const got = await searchSelection({ c, reader: st, indexDir, domain: D, version: v, selection: {}, query: q });
      const want = await scanSelection({ reader: st, domain: D, version: v, selection: {}, query: q });
      assert.deepEqual(got.rows.map((x) => x.url), want.rows.map((x) => x.url), `v${v} [${q}]`);
      assert.equal(got.fromVersionIndex, true);
      out.push(got.rows.map((x) => x.url));
    }
    return out;
  };
  for (const [k, part] of runs.entries()) {
    await writePart(st, { domain: D, part: `p${k}`, docs: part, shardBytes: 3_000, held: await heldTexts(st, D, prev, part.map((d) => docId(d.text))) });
    prev = (await publishParts(st, { domain: D, previous: prev, part: `p${k}`, capped: false, scope: [], chunkRows: 9 })).version;
    const rep = await indexVersion({ c, st, domain: D, version: prev, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")), tiers: TIERS });
    assert.deepEqual(rep.built, [`p${k}`], "the new part's segment, built at its publish");
    // Groups complete at the 2nd, 4th, 6th, 8th part: a merge then and only then.
    assert.deepEqual(rep.merged.length, { 1: 1, 3: 2, 5: 1, 7: 2 }[k] ?? 0, `merges at part ${k + 1}`);
    assert.deepEqual(rep.index.segments, coverOf(runs.slice(0, k + 1).map((_, j) => `p${j}`), TIERS));
    answers.set(prev, await ask(prev));
    // Nothing written before is written again.
    const now = files();
    for (const [f, h] of seen) assert.equal(now.get(f), h, `${f} rewritten`);
    for (const [f, h] of now) seen.set(f, h);
  }
  const v9 = await readVersionIndex(st, D, prev);
  assert.deepEqual(v9.segments.map((x) => [x.tier, x.parts.length]), [[2, 4], [2, 4], [0, 1]]);
  assert.deepEqual(sourcesOf(v9.segments[0], TIERS).map((x) => x.tier), [1, 1], "a tier-2 segment is merged from its tier-1 segments");
  // Every old version, after every later merge: the same answers, through the segments its file names.
  for (const [v, a] of answers) assert.deepEqual(await ask(v), a, `v${v} after all publishes`);
  // Fewer segments read than parts.
  const g = await searchSelection({ c, reader: st, indexDir, domain: D, version: prev, selection: {}, query: "box" });
  assert.equal(g.segments, 3);
  // Asked again: the version's file is returned as it is, nothing built.
  const again = await indexVersion({ c, st, domain: D, version: prev, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")), tiers: TIERS });
  assert.deepEqual([again.built, again.merged], [[], []]);
  assert.deepEqual(again.index, v9);
  // Backfill: a corpus published without indexing gets every version's file from one task, newest first.
  const root2 = mkdtempSync(join(tmpdir(), "tiers2-"));
  const st2 = objectStoreOf(dirStore(root2));
  let p2 = null;
  for (const [k, part] of runs.slice(0, 5).entries()) {
    await writePart(st2, { domain: D, part: `p${k}`, docs: part, shardBytes: 3_000 });
    p2 = (await publishParts(st2, { domain: D, previous: p2, part: `p${k}`, capped: false, scope: [], chunkRows: 9 })).version;
  }
  const reps = await indexDomain({ c, st: st2, domain: D, version: p2, tiers: TIERS });
  assert.deepEqual(reps.map((x) => x.version), [5, 4, 3, 2, 1]);
  assert.deepEqual(reps[0].built.length, 5, "the newest builds every part's segment; the older reuse them");
  assert.ok(reps.slice(1).every((x) => x.built.length === 0));
  for (let v = 1; v <= 5; v++) assert.ok(await readVersionIndex(st2, D, v), `v${v}.json`);
  // `asIs`: where a top-tier merge is due and not there, its tier-1 segments stand in; the answers are the same, and a later version makes it.
  const root3 = mkdtempSync(join(tmpdir(), "tiers3-"));
  const st3 = objectStoreOf(dirStore(root3));
  const index3 = (v, asIs) => indexVersion({ c, st: st3, domain: D, version: v, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")), tiers: TIERS, asIs });
  let p3 = null;
  for (const [k, part] of runs.slice(0, 5).entries()) {
    await writePart(st3, { domain: D, part: `p${k}`, docs: part, shardBytes: 3_000 });
    p3 = (await publishParts(st3, { domain: D, previous: p3, part: `p${k}`, capped: false, scope: [], chunkRows: 9 })).version;
  }
  const held = await index3(4, true);
  assert.deepEqual(held.index.segments.map((x) => [x.tier, x.parts.length]), [[1, 2], [1, 2]]);
  assert.deepEqual(held.index.segments, sourcesOf(coverOf(["p0", "p1", "p2", "p3"], TIERS)[0], TIERS));
  for (const q of qs) {
    const got = await searchSelection({ c, reader: st3, indexDir: (name) => join(root3, `corpora/${D}/index/${name}`), domain: D, version: 4, selection: {}, query: q });
    const want = await scanSelection({ reader: st3, domain: D, version: 4, selection: {}, query: q });
    assert.deepEqual(got.rows.map((x) => x.url), want.rows.map((x) => x.url), `asIs [${q}]`);
  }
  const later = await index3(5, false);
  assert.deepEqual([later.merged.length, later.index.segments.map((x) => x.tier)], [1, [2, 0]], "made by the next version");
  // A merge sorted in slices of the alphabet writes the same rows in the same order as one sorted at once.
  const { mergeSegments, mergedName } = await import("../lib/read/tiers.js");
  const srcs = ["p0", "p1", "p2", "p3"].map((p) => ({ dir: join(root3, `corpora/${D}/index/${p}`), parts: [p] }));
  const ref = { name: mergedName(1, ["p0", "p1", "p2", "p3"]), tier: 1, parts: ["p0", "p1", "p2", "p3"] };
  const rowsOf = async (sliceRows) => {
    const out = mkdtempSync(join(tmpdir(), "slices-"));
    const info = await mergeSegments(c, srcs, out, ref, sliceRows);
    assert.deepEqual(readdirSync(out).filter((f) => f.startsWith("slice-")), []);
    const all = {};
    for (const f of ["postings", "dict", "rdict", "lines"]) all[f] = (await c.runAndReadAll(`SELECT * FROM read_parquet('${out}/${f}.parquet')`)).getRows().map((x) => x.map(String).join("\u0001"));
    return { all, n: info.postings };
  };
  const once = await rowsOf(1e9);
  assert.ok(once.n > 1_000);
  for (const k of [97, 1_000, Math.ceil(once.n / 2)]) assert.deepEqual((await rowsOf(k)).all, once.all, `slices of ${k}`);
  // The task is asked once a domain a window: a second publish in it is the same task.
  const { indexTaskId, INDEX_WINDOW_S } = await import("../lib/corpusIndex.js");
  const w = INDEX_WINDOW_S * 1000;
  assert.equal(indexTaskId("e.gov", 10 * w + 1), indexTaskId("e.gov", 11 * w - 1));
  assert.notEqual(indexTaskId("e.gov", 10 * w + 1), indexTaskId("e.gov", 11 * w + 1));
});

done();
