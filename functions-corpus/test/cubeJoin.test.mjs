// The clone joined into a large listing's cubes (merge/cubeJoin.ts, PLAN "Step 4c"). The control is
// the small map: joinPages over urls.jsonl.gz and the version's manifest, as domainFacets reads them.
// On listings small enough for both, the joined cubes read back as cubeRows over those rows, and
// corpusFacets answers every view (CLONED, LENGTH and tokens included, from a cube or the files)
// exactly as the row engine does.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import * as F from "../lib/vendor/facets.js";
import { joinPages } from "../lib/vendor/map-rows.js";
import { runMerge } from "../lib/merge/merge.js";
import { dirStore } from "../lib/merge/store.js";
import { joinClone } from "../lib/merge/cubeJoin.js";
import { corpusFacetsAnswer, _forget } from "../lib/facets/answer.js";
import { readManifest } from "../lib/vendor/corpusLayout.js";
import { writePart as cWritePart, publishParts } from "../lib/vendor/publish.js";
import { genListing } from "../scripts/listing-gen.mjs";
import { handFixture } from "./fixtures.mjs";
import { cubeViews, sameAnswer } from "../../functions/test/facetcube.cases.mjs";
import { memStore } from "../../functions/test/memstore.mjs";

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
const D = "e.gov";
const DIR = `corpora/${D}/archive/l1/`;
const words = (s, n = 30) => Array.from({ length: n }, (_, i) => `w${s}z${i}`).join(" ");
const doc = (url, capturedAt, s, source = "cc") => ({ source, url, title: "t", text: words(s), capturedAt, crawl: source === "cc" ? "CC-MAIN-2024-10" : "", words: 30 });

async function listing(make, name) {
  const dir = mkdtempSync(join(tmpdir(), `cubejoin-${name}-`));
  await make(join(dir, "parts"));
  const st = dirStore(dir);
  await runMerge(st, { input: "parts/", output: DIR, domain: D, runId: "l1", threads: 2, memoryGb: 2 });
  const lines = gunzipSync(readFileSync(join(dir, DIR, "urls.jsonl.gz"))).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { dir, st, lines };
}

/** A corpus whose versions are these parts, published in order: version k holds parts 1..k. */
async function corpus(parts) {
  const st = memStore();
  let v = null;
  for (const [k, docs] of parts.entries()) {
    await cWritePart(st, { domain: D, part: `p${k}`, docs });
    v = (await publishParts(st, { domain: D, previous: v, part: `p${k}`, capped: false, scope: [], collect: false })).version;
  }
  return { st, version: v };
}

/** The control: the small map's rows for this listing and version. */
async function small(lines, cst, version) {
  return joinPages(lines, (await readManifest(cst, D, version)).rows);
}

async function cubesOf(f) {
  const index = JSON.parse(readFileSync(join(f.dir, DIR, "index.json"), "utf8"));
  return { index, cubes: index.cubes.map((k) => ({ ...k, path: join(f.dir, DIR, k.name) })) };
}

async function sameCubes(f, rows, at) {
  const { cubes } = await cubesOf(f);
  for (const k of cubes) {
    const byKey = (recs) => new Map(recs.map((r) => [[r.h, r.p, r.m, r.src, r.mime, r.cl, r.tx, r.ts, r.band].join("|"), r]));
    const back = byKey((await c.runAndReadAll(`SELECT * FROM read_parquet('${k.path}')`)).getRowObjects().map((r) => F.cubeRecord(F.cubeRowOf(r))));
    const want = byKey(F.cubeRows(rows, k.cut).map((r) => F.cubeRecord(r)));
    assert.deepEqual([...back.keys()].sort(), [...want.keys()].sort(), `${at} ${k.name}: keys`);
    for (const [kk, r] of want) sameAnswer(back.get(kk), r, `${at} ${k.name} ${kk}`);
  }
}

async function sameAnswers(f, rows, version, at) {
  _forget();
  const asOf = { listedAt: null, corpusVersion: version, corpusBuiltAt: null };
  const top = F.facetTree(F.prepare(rows), [{ kind: "url", depth: 1 }], "files").root.k?.find((k) => !k.o && k.f > 1);
  const views = cubeViews(top);
  views.push({ name: "CLONED:1 inside the zoom, url:3", path: [{ kind: "text", depth: 1 }, { kind: "url", depth: 3 }], measure: "tokens", within: top ? [[[{ k: "url", d: 1, v: top.v }]]] : [] });
  views.push({ name: "LENGTH then url:2 by files", path: [{ kind: "length", depth: 1 }, { kind: "url", depth: 2 }], measure: "files" });
  views.push({ name: "zoom by CLONED", path: [{ kind: "url", depth: 1 }], measure: "files", within: [[[{ k: "text", d: 1, v: "cloned" }]]] });
  const sources = new Set();
  for (const v of views) {
    const tm = {};
    const got = await corpusFacetsAnswer(f.st, DIR, D, asOf, { path: v.path, measure: v.measure, within: v.within }, tm);
    assert.ok(!("refused" in got), `${at} ${v.name}: ${got.refused}`);
    assert.equal(got.clone, undefined, "joined");
    assert.equal(got.asOf.corpusVersion, version);
    const { domain: _d, asOf: _a, denominator: _n, mode: _m, ...ans } = got;
    sameAnswer(ans, F.facetTree(F.prepare(rows), v.path, v.measure, v.within ?? []), `${at} ${v.name}`);
    sources.add(tm.source);
  }
  // The URL list of a zoom by CLONED: from the files and the clone's sidecars.
  const within = [[[{ k: "text", d: 1, v: "cloned" }]]];
  const u = await corpusFacetsAnswer(f.st, DIR, D, asOf, { mode: "urls", within, limit: 5_000 });
  assert.deepEqual({ urls: [...u.urls].sort(), files: u.files }, ((x) => ({ urls: [...x.urls].sort(), files: x.files }))(F.facetUrls(F.prepare(rows), within, 5_000)), `${at}: urls`);
  return sources;
}

// ---- the hand listing: every case joinPages decides ----
const hand = await listing(handFixture, "hand");
const handDocs = [
  doc("https://e.gov/many", "2024-05-02T00:00:00Z", 1), // listed, its own identity
  doc("https://e.gov/https?x=1", "2024-02-01T00:00:00Z", 2), // a variant not listed, its bare listed
  doc("https://e.gov/old?b=2", "2024-03-01T00:00:00Z", 3), // two variants of one listed page: the newer month wins
  doc("https://e.gov/old?a=1", "2024-01-01T00:00:00Z", 4),
  doc("https://e.gov/tie?q=1", "2024-06-03T00:00:00Z", 5), // the same month as the next: the earlier in publish order wins
  doc("https://e.gov/tie", "2024-06-20T00:00:00Z", 6, "wayback"),
  doc("https://e.gov/fresh?v=1", "2024-04-01T00:00:00Z", 7), // an unlisted variant before its unlisted bare: two pages
  doc("https://e.gov/fresh", "2024-04-02T00:00:00Z", 8),
  doc("https://e.gov/later", "2024-04-03T00:00:00Z", 9), // an unlisted bare before its variant: one page
  doc("https://e.gov/later?p=2", "2024-07-01T00:00:00Z", 10),
  doc("https://e.gov/index.cfm?ApplNo=2", "2024-02-02T00:00:00Z", 11), // a variant listed as its own file
  doc("https://e.gov/brand-new", "2023-01-01T00:00:00Z", 12, "wayback"), // a page no file lists
];

await t("the hand listing: the joined cubes are cubeRows over joinPages(lines, manifest), every case of the join included", async () => {
  const { st, version } = await corpus([handDocs]);
  const r = await joinClone({ store: hand.st, corpus: st, domain: D, listing: "l1", version });
  assert.equal(r.skipped, undefined, r.skipped);
  assert.equal(r.documents, handDocs.length);
  const rows = await small(hand.lines, st, version);
  // The control can see the cases: a page not listed, a variant folded into its listed bare, two unlisted pages of one bare.
  assert.ok(rows.some((x) => x.p === "/brand-new" && x.a === 0 && x.w === 30));
  assert.ok(rows.some((x) => x.p === "/https" && x.a === 1 && x.cm === "2024-02"));
  assert.equal(rows.filter((x) => x.p.startsWith("/fresh")).length, 2);
  assert.equal(rows.filter((x) => x.p.startsWith("/later")).length, 1);
  assert.equal(rows.find((x) => x.p === "/tie").ts, "cc", "the earlier of one month");
  await sameCubes(hand, rows, "hand");
  const { index } = await cubesOf(hand);
  assert.deepEqual([index.mapRows.clone.version, index.mapRows.clone.files], [version, `clone-c${version}/`]);
  assert.deepEqual(index.cubes.map((k) => k.name), [`cube-c${version}.parquet`, `cube-time-c${version}.parquet`]);
  await sameAnswers(hand, rows, version, "hand");
});

await t("the generated listing: thousands of files, a third of them cloned, variants and unlisted pages; cubes and answers equal the small map's, from cubes and from the files", async () => {
  const gen = await listing((d) => genListing(d, { scale: 0.002 }), "gen");
  const urls = gen.lines.map((l) => l.url);
  const docs = [];
  urls.forEach((u, i) => {
    if (i % 3 === 0) docs.push(doc(u, `202${i % 5}-0${1 + (i % 9)}-01T00:00:00Z`, i, i % 2 ? "cc" : "wayback"));
    if (i % 11 === 0) docs.push(doc(`${u}${u.includes("?") ? "&" : "?"}cj=${i}`, `202${(i + 1) % 5}-0${1 + (i % 7)}-01T00:00:00Z`, 100_000 + i));
  });
  for (let k = 0; k < 40; k++) docs.push(doc(`https://fda.gov/unlisted/k${k}${k % 4 === 0 ? "?x=1" : ""}`, "2025-01-01T00:00:00Z", 200_000 + k));
  const { st, version } = await corpus([docs.slice(0, Math.floor(docs.length / 2)), docs.slice(Math.floor(docs.length / 2))]);
  const r = await joinClone({ store: gen.st, corpus: st, domain: D, listing: "l1", version });
  assert.equal(r.skipped, undefined, r.skipped);
  const rows = await small(gen.lines, st, version);
  assert.ok(rows.filter((x) => x.w !== null).length > 1_000, `${rows.filter((x) => x.w !== null).length} cloned rows`);
  assert.ok(rows.some((x) => x.a === 0));
  await sameCubes(gen, rows, "generated");
  const sources = await sameAnswers(gen, rows, version, "generated");
  assert.ok(sources.has("url cube") && sources.has("files"), [...sources].join(", "));
});

await t("as of a version: behind the current one, the answer says so; a newer join replaces it; an older or repeated one is dropped; only the previous cubes are kept", async () => {
  const { st, version: v1 } = await corpus([handDocs.slice(0, 6)]);
  const f = await listing(handFixture, "versions");
  await joinClone({ store: f.st, corpus: st, domain: D, listing: "l1", version: v1 });
  // A second version published; the map still carries the first.
  await cWritePart(st, { domain: D, part: "p9", docs: handDocs.slice(6) });
  const v2 = (await publishParts(st, { domain: D, previous: v1, part: "p9", capped: false, scope: [], collect: false })).version;
  _forget();
  const behind = await corpusFacetsAnswer(f.st, DIR, D, { listedAt: null, corpusVersion: v2, corpusBuiltAt: null }, { path: [{ kind: "text", depth: 1 }] });
  assert.equal(behind.asOf.corpusVersion, v1);
  assert.equal(behind.cloneNote, `The cloned figures are as of corpus version ${v1}; version ${v2} was published since and is not joined into this map yet.`);
  assert.match((await joinClone({ store: f.st, corpus: st, domain: D, listing: "l1", version: v1 })).skipped, /already carry version/);
  await joinClone({ store: f.st, corpus: st, domain: D, listing: "l1", version: v2 });
  const now = await corpusFacetsAnswer(f.st, DIR, D, { listedAt: null, corpusVersion: v2, corpusBuiltAt: null }, { path: [{ kind: "text", depth: 1 }] });
  assert.equal(now.asOf.corpusVersion, v2);
  assert.equal(now.cloneNote, undefined);
  sameAnswer(
    ((x) => { const { domain, asOf, denominator, mode, ...a } = x; return a; })(now),
    F.facetTree(F.prepare(await small(f.lines, st, v2)), [{ kind: "text", depth: 1 }], "files"),
    "after the second join"
  );
  // A third join: the first join's cubes and sidecars go, the second's stay for readers that opened them.
  await cWritePart(st, { domain: D, part: "p10", docs: [doc("https://e.gov/third", "2025-03-01T00:00:00Z", 999)] });
  const v3 = (await publishParts(st, { domain: D, previous: v2, part: "p10", capped: false, scope: [], collect: false })).version;
  await joinClone({ store: f.st, corpus: st, domain: D, listing: "l1", version: v3 });
  const names = (await f.st.list(DIR)).map((n) => n.slice(DIR.length)).filter((n) => /^(cube|clone-c)/.test(n));
  assert.ok(!names.some((n) => n.includes(`c${v1}`)), names.join(", "));
  assert.ok(names.includes(`cube-c${v2}.parquet`) && names.includes(`cube-c${v3}.parquet`) && names.includes(`clone-c${v2}/unlisted.parquet`));
  assert.ok(names.includes("cube.parquet"), "the merge's own cubes are the merge's");
});

await t("before a join, the map refuses the clone's views as before, and says why", async () => {
  const f = await listing(handFixture, "unjoined");
  _forget();
  const r = await corpusFacetsAnswer(f.st, DIR, D, { listedAt: null, corpusVersion: 3, corpusBuiltAt: null }, { path: [{ kind: "text", depth: 1 }] });
  assert.match(r.refused, /the clone is not joined into its cubes yet \(it is after the next publish/);
});

await t("the two cloners ask for one join a domain a window: the same task name in both codebases", async () => {
  const { cubeJoinTaskId, CUBE_JOIN_WINDOW_S } = await import("../lib/corpusCubeJoin.js");
  assert.equal(cubeJoinTaskId("www.fda.gov", CUBE_JOIN_WINDOW_S * 1000 * 7 + 5), "cubejoin-www-fda-gov-7");
  const src = readFileSync(new URL("../../functions/src/clone.ts", import.meta.url), "utf8");
  assert.ok(src.includes("id: `cubejoin-${domain.replace(/[^a-z0-9-]/g, \"-\")}-${Math.floor(now / (windowS * 1000))}`"), "the default cloner names it the same way");
  assert.ok(src.includes("const windowS = 15 * 60;") && CUBE_JOIN_WINDOW_S === 15 * 60);
});

await t("while a run goes on its map is redrawn four times a day at most; its end asks in the short window", async () => {
  const { cubeJoinTaskId, CUBE_JOIN_RUNNING_WINDOW_S: S } = await import("../lib/corpusCubeJoin.js");
  const day = Array.from({ length: 96 }, (_, i) => cubeJoinTaskId("www.fda.gov", i * 15 * 60_000, S));
  assert.equal(new Set(day).size, 4);
  assert.notEqual(cubeJoinTaskId("www.fda.gov", 1_798_700_000_000, S), cubeJoinTaskId("www.fda.gov", 1_798_700_000_000));
  const src = readFileSync(new URL("../src/clone/cloud.ts", import.meta.url), "utf8");
  assert.ok(src.includes('if ("finished" in res && r.version) await enqueueCubeJoin(domain);'));
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
