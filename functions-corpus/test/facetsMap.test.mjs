// The map of a large listing (PLAN, "Step 4b"): the rows, the cubes and corpusFacets' answers, each
// against its reference.
// - Rows: the files turned back into lines and through joinPages (src/facets/rows.ts) equal
//   joinPages over urls.jsonl.gz, which is what the small map reads, for every merge fixture.
// - Cubes: cube*.parquet read back equal facets.ts cubeRows over those rows, at their cuts.
// - Answers: corpusFacetsAnswer (cubes, then the files) equals memoryEngine over every row, view for
//   view, with the clone marked "not joined"; past the bound it refuses; the clone's facets refuse.
// - The function: corpusFacets is a callable; the cloud trial's private function is gone.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import * as F from "../lib/vendor/facets.js";
import { joinPages } from "../lib/vendor/map-rows.js";
import { runMerge } from "../lib/merge/merge.js";
import { dirStore } from "../lib/merge/store.js";
import { LINE_COLUMNS, rowsOfFiles } from "../lib/facets/rows.js";
import { corpusFacetsAnswer, _forget } from "../lib/facets/answer.js";
import * as cf from "../lib/corpusFacets.js";
import * as corpusIndex from "../lib/index.js";
const { artifactOf, corpusFacets } = cf;
import { genListing } from "../scripts/listing-gen.mjs";
import { handFixture, paulgrahamParts } from "./fixtures.mjs";
import { cubeViews, sameAnswer } from "../../functions/test/facetcube.cases.mjs";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack ?? e.message}`);
  }
}

const db = await DuckDBInstance.create(":memory:");
const c = await db.connect();
const key = (r) => JSON.stringify(r);
const sortRows = (rows) => rows.map(key).sort();

/** A merged artifact from parts made by `make`, with its rows both ways. */
async function merged(make, name) {
  const dir = mkdtempSync(join(tmpdir(), `facetsmap-${name}-`));
  await make(join(dir, "parts"));
  await runMerge(dirStore(dir), { input: "parts/", output: "out/", domain: "example.test", runId: "t", threads: 2, memoryGb: 2 });
  const out = join(dir, "out");
  const index = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
  const lines = gunzipSync(readFileSync(join(out, "urls.jsonl.gz"))).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const files = index.files.map((f) => `'${join(out, f.name)}'`).join(", ");
  const fileRows = (await c.runAndReadAll(`SELECT ${LINE_COLUMNS.join(", ")} FROM read_parquet([${files}])`)).getRows().map((x) => Object.fromEntries(LINE_COLUMNS.map((k, i) => [k, x[i]])));
  return { dir, out, index, small: joinPages(lines, []), large: rowsOfFiles(fileRows) };
}

const fixtures = [];
for (const [name, make] of [
  ["hand", handFixture],
  ["paulgraham", paulgrahamParts],
  ["generated", (d) => genListing(d, { scale: 0.0015 })],
]) fixtures.push({ name, ...(await merged(make, name)) });

await t("rows: a large listing's rows (its files through joinPages) are the small map's rows (urls.jsonl.gz through joinPages), every fixture", () => {
  for (const f of fixtures) {
    assert.ok(f.small.length > 0, f.name);
    assert.deepEqual(sortRows(f.large), sortRows(f.small), f.name);
  }
  // The fixtures meet what the mapping must get right: typeless sitemap files, unk, old HTML-by-filter
  // lines, record lengths from either source, and a hoisted host.
  const all = fixtures.flatMap((f) => f.large);
  assert.ok(all.some((r) => r.mt === null && r.mg === 1) && all.some((r) => r.mt === "unknown") && all.some((r) => r.mt === "text/html"));
  assert.ok(all.some((r) => r.bl === null) && all.some((r) => typeof r.bl === "number"));
  assert.ok(F.prepare(fixtures.find((f) => f.name === "paulgraham").large).hoist !== null, "paulgraham.com is hoisted");
});

await t("cubes: each cube file reads back as cubeRows over the rows, at its cut", async () => {
  for (const f of fixtures) {
    for (const k of f.index.cubes) {
      // Keyed by the cube's key columns; sums of ages may differ in their last bits by the order added.
      const byKey = (recs) => new Map(recs.map((r) => [[r.h, r.p, r.m, r.src, r.mime, r.cl, r.tx, r.ts, r.band].join("|"), r]));
      const back = byKey((await c.runAndReadAll(`SELECT * FROM read_parquet('${join(f.out, k.name)}')`)).getRowObjects().map((r) => F.cubeRecord(F.cubeRowOf(r))));
      const want = byKey(F.cubeRows(f.small, k.cut).map((r) => F.cubeRecord(r)));
      assert.deepEqual([...back.keys()].sort(), [...want.keys()].sort(), `${f.name} ${k.name}: keys`);
      for (const [kk, r] of want) sameAnswer(back.get(kk), r, `${f.name} ${k.name} ${kk}`);
      assert.equal(k.rows, want.size);
    }
  }
});

/** The row engine's answer as corpusFacets gives it: the clone marked not joined. */
function expected(rows, v) {
  const ans = F.facetTree(F.prepare(rows), v.path, v.measure, v.within ?? [], v.budget);
  const note = { available: false, max: 1 };
  return { ...ans, facets: { ...ans.facets, text: note, length: note }, measures: { ...ans.measures, tokens: { available: false, withValue: 0 } } };
}
const strip = (a) => ({ ...a, facets: { ...a.facets, text: { ...a.facets.text, note: undefined }, length: { ...a.facets.length, note: undefined } }, measures: { ...a.measures, tokens: { ...a.measures.tokens, note: undefined } } });
const asOf = { listedAt: null, corpusVersion: null, corpusBuiltAt: null };

await t("answers: corpusFacets equals the row engine on every view, from a cube or the files, and says which", async () => {
  for (const f of fixtures) {
    _forget();
    const st = dirStore(f.dir);
    const top = F.facetTree(F.prepare(f.small), [{ kind: "url", depth: 1 }], "files").root.k?.find((k) => !k.o && k.f > 1);
    const views = cubeViews(top).filter((v) => !v.path.some((s) => s.kind === "text" || s.kind === "length") && v.measure !== "tokens");
    views.push({ name: "url:3 inside the zoom", path: [{ kind: "url", depth: 3 }], measure: "bytes", within: top ? [[[{ k: "url", d: 1, v: top.v }]]] : [] });
    views.push({ name: "url:1 then time:2", path: [{ kind: "url", depth: 1 }, { kind: "time", depth: 2 }], measure: "files" });
    const sources = new Set();
    for (const v of views) {
      const tm = {};
      const got = await corpusFacetsAnswer(st, "out/", "example.test", asOf, { path: v.path, measure: v.measure, within: v.within, ...(v.budget ? {} : {}) }, tm);
      assert.ok(!("refused" in got), `${f.name} ${v.name}: ${got.refused}`);
      assert.equal(got.clone, "not joined");
      assert.equal(got.denominator, "listed");
      const { domain: _d, asOf: _a, denominator: _n, mode: _m, clone: _c, ...ans } = got;
      // corpusFacets answers at the default budget; the folded view is compared at it too.
      sameAnswer(strip(ans), strip(expected(f.small, { ...v, budget: undefined })), `${f.name} ${v.name}`);
      sources.add(tm.source);
    }
    assert.ok(sources.has("url cube"), f.name);
    if (f.name !== "hand") assert.ok(sources.has("files") && sources.has("time cube"), `${f.name}: ${[...sources]}`);
    // The URL list, from the files: the row engine's.
    if (top) {
      const within = [[[{ k: "url", d: 1, v: top.v }]]];
      const u = await corpusFacetsAnswer(st, "out/", "example.test", asOf, { mode: "urls", within, limit: 7 });
      assert.deepEqual({ urls: u.urls, files: u.files }, F.facetUrls(F.prepare(f.small), within, 7));
    }
  }
});

await t("refusals: the clone's facets until the manifest join; past the drill-down's bound; a bad request as domainFacets refuses it", async () => {
  const f = fixtures.find((x) => x.name === "generated");
  _forget();
  const st = dirStore(f.dir);
  for (const q of [{ path: [{ kind: "text", depth: 1 }] }, { path: [{ kind: "url", depth: 1 }], measure: "tokens" }, { path: [{ kind: "length", depth: 1 }] }]) {
    const r = await corpusFacetsAnswer(st, "out/", "example.test", asOf, q);
    assert.match(r.refused, /the clone is not joined into its cubes yet/);
  }
  // The answer marks the clone's facets unavailable, with the reason, instead of "nothing is cloned".
  const ok = await corpusFacetsAnswer(st, "out/", "example.test", asOf, { path: [{ kind: "mime", depth: 1 }] });
  assert.equal(ok.facets.text.available, false);
  assert.match(ok.facets.text.note, /not joined/);
  assert.match(ok.measures.tokens.note, /not joined/);
  // The bound: the whole listing's URLs are more than a bound of 100 files.
  const big = await corpusFacetsAnswer(st, "out/", "example.test", asOf, { mode: "urls", limit: 5 }, {}, { rows: 100, paths: 1_000 });
  assert.match(big.refused, /reads all [\d,]+ files one by one, more than the map reads at once \(100\); zoom into a smaller part first/);
  // A zoom whose cube estimate is over the bound but whose exact count is not: counted, then answered.
  // A tile past the cube's cut, of under 100 files, inside a cube row of more: the cube's estimate is over.
  const answer = F.facetTree(F.prepare(f.small), [{ kind: "url", depth: 3 }], "files", [], 100_000);
  const deep = [];
  const walk = (n) => (n.k ?? []).forEach((k) => (k.l === 2 && !k.o && k.f > 1 && k.f < 100 && n.f > 100 ? deep.push(k) : walk(k)));
  walk(answer.root);
  const top = deep[0];
  const tm = {};
  const z = await corpusFacetsAnswer(st, "out/", "example.test", asOf, { mode: "urls", limit: 3, within: [[[{ k: "url", d: answer.levels[2].d, v: top.v }]]] }, tm, { rows: 100, paths: 1_000_000 });
  assert.equal(z.files, top.f);
  assert.equal(tm.drill.counted, true, "the estimate was over, so DuckDB counted");
  // An artifact from before the cubes: said, not thrown.
  _forget();
  const old = JSON.parse(readFileSync(join(f.out, "index.json"), "utf8"));
  const oldDir = mkdtempSync(join(tmpdir(), "facetsmap-old-"));
  writeFileSync(join(oldDir, "index.json"), JSON.stringify({ ...old, artifact: 1, cubes: undefined, cube: "cube.parquet" }));
  assert.match((await corpusFacetsAnswer(dirStore(oldDir), "", "example.test", asOf, {})).refused, /merged before its map had cubes/);
  _forget();
  // Request checks are facets.ts parseFacetRequest's, as domainFacets'.
  assert.match((await corpusFacetsAnswer(st, "out/", "example.test", asOf, { measure: "minutes" })).refused, /measure/);
  assert.match((await corpusFacetsAnswer(st, "out/", "example.test", asOf, { mode: "urls", limit: 99_999 })).refused, /limit/);
});

await t("functions: corpusFacets is a callable that reads the record's artifact; the trial function is removed", () => {
  assert.ok(corpusFacets.__endpoint.callableTrigger, "corpusFacets is a callable");
  assert.equal(cf.corpusFacetsTrial, undefined, "no trial function in the module");
  assert.equal(corpusIndex.corpusFacetsTrial, undefined, "nor among the codebase's exports");
  assert.equal(artifactOf("e.gov", { archive: { runId: "20261125-abc", listedAt: "x", urlsFile: false } }), "corpora/e.gov/archive/20261125-abc/");
  assert.match(artifactOf("e.gov", {}).refused, /not been listed/);
  assert.match(artifactOf("e.gov", { archive: { runId: "../x", listedAt: "x" } }).refused, /not been listed/);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
process.exit(0);
