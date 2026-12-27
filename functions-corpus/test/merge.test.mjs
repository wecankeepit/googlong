// corpusMerge's merge against listing.ts's own mergeSources.
//
// The reference is `mergeSources` from functions/src/listing.ts, brought in by the vendor step
// verbatim (test/vendor.test.mjs fails if a byte differs) and run here on EVERY row of the parts, in
// the order the listing reads them (`readParts`: Common Crawl's parts, Wayback's, the sitemap's, each
// by number). The merge under test runs DuckDB's reduction, the partitioning, and mergeSources per
// family on the kept rows. Equality is asserted on `urls.jsonl.gz`'s bytes — what `writeArchive`
// writes from mergeSources' lines — and on bySource and capped, so every field of every line, and the
// line order, must match.
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mergeSources } from "../lib/vendor/merge-sources.js";
import { pageIdentity } from "../lib/vendor/pageIdentity.js";
import { runMerge, FILE_ROWS, locatorOf, locators } from "../lib/merge/merge.js";
import { dirStore } from "../lib/merge/store.js";
import { genListing } from "../scripts/listing-gen.mjs";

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

const root = () => mkdtempSync(join(tmpdir(), "merge-"));
const writePart = (dir, kind, n, rows) => {
  mkdirSync(join(dir, kind), { recursive: true });
  writeFileSync(join(dir, kind, `${String(n).padStart(5, "0")}.jsonl.gz`), gzipSync(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"));
};
/** Every row of a listing's parts, in the order the listing reads them. */
function readAll(dir) {
  const out = {};
  for (const kind of ["cc", "wb", "sm"]) {
    out[kind] = [];
    const d = join(dir, kind);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d).filter((x) => /^\d{5}\.jsonl\.gz$/.test(x)).sort()) {
      for (const l of gunzipSync(readFileSync(join(d, f))).toString("utf8").split("\n")) if (l) out[kind].push(JSON.parse(l));
    }
  }
  return out;
}
/** What writeArchive writes for these rows: writeJsonl(urls.jsonl.gz, lines.map(JSON.stringify)). */
function reference(dir, cap = Infinity) {
  const { cc, wb, sm } = readAll(dir);
  const r = mergeSources(cc, wb, cap, sm);
  return { ...r, urls: gzipSync(Buffer.from(r.lines.length ? `${r.lines.map((l) => JSON.stringify(l)).join("\n")}\n` : "", "utf8")) };
}
async function merge(rootDir, opts = {}) {
  const out = opts.output ?? "out/";
  const res = await runMerge(dirStore(rootDir), { input: "parts/", output: out, domain: "example.test", runId: "t", threads: 2, memoryGb: 2, ...opts });
  const read = (p) => (existsSync(join(rootDir, out, p)) ? readFileSync(join(rootDir, out, p)) : null);
  return { res, read, index: JSON.parse(read("index.json").toString("utf8")) };
}
function assertEqualToReference(ref, got, label) {
  const want = gunzipSync(ref.urls).toString("utf8").split("\n");
  const have = gunzipSync(got.read("urls.jsonl.gz")).toString("utf8").split("\n");
  assert.equal(have.length, want.length, `${label}: line count`);
  for (let k = 0; k < want.length; k++) if (have[k] !== want[k]) assert.fail(`${label}: line ${k}\n  want ${want[k]}\n  have ${have[k]}`);
  assert.ok(got.read("urls.jsonl.gz").equals(ref.urls), `${label}: urls.jsonl.gz bytes`);
  assert.deepEqual(got.res.bySource, ref.bySource, `${label}: bySource`);
  assert.equal(got.res.capped, ref.capped, `${label}: capped`);
}

import { handFixture, paulgrahamParts } from "./fixtures.mjs";

await t("must-not: a listing of paulgraham.com's shape through the new path publishes the old in-process path's urls.jsonl.gz", async () => {
  const dir = root();
  paulgrahamParts(join(dir, "parts"));
  const ref = reference(join(dir, "parts"));
  assert.ok(ref.lines.length >= 879, `${ref.lines.length} files`);
  assert.equal(ref.bySource.pages, 840);
  const got = await merge(dir);
  assertEqualToReference(ref, got, "paulgraham.com");
  // And the counts the run will publish come from the merge's index.
  assert.deepEqual(got.index.counts.bySource, ref.bySource);
  assert.equal(got.index.urls, "urls.jsonl.gz");
});

await t("must-not: a merge that fails part-way leaves every part and writes no index", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  const hash = (p) => createHash("sha1").update(readFileSync(p)).digest("hex");
  const partsBefore = Object.fromEntries(readdirSync(join(dir, "parts", "cc")).map((f) => [f, hash(join(dir, "parts", "cc", f))]));
  const st = dirStore(dir);
  const broken = { ...st, upload: async (local, p, ct) => { if (p.endsWith("cube.parquet")) throw new Error("the bucket went away"); return st.upload(local, p, ct); } };
  await assert.rejects(runMerge(broken, { input: "parts/", output: "out/", domain: "example.test", runId: "t", threads: 2, memoryGb: 2 }), /the bucket went away/);
  assert.deepEqual(Object.fromEntries(readdirSync(join(dir, "parts", "cc")).map((f) => [f, hash(join(dir, "parts", "cc", f))])), partsBefore, "every part as it was");
  assert.equal(existsSync(join(dir, "out", "index.json")), false, "no index, so the run keeps waiting and then holds");
});

await t("hand fixtures: every row vintage, ties, https, many rows a file, unk, every fold case — equal to mergeSources", async () => {
  const dir = root();
  handFixture(join(dir, "parts"));
  const ref = reference(join(dir, "parts"));
  // Controls: the cases are present in the reference as intended, so a pass is not a vacuous one.
  const byUrl = Object.fromEntries(ref.lines.map((l) => [l.url, l]));
  assert.equal(byUrl["https://e.gov/index.cfm"].v, 2, "ApplNo=1 (same digest) and ApplNo=3 (no digest) fold");
  assert.ok(byUrl["https://e.gov/index.cfm?ApplNo=2"], "ApplNo=2 (its own digest) stays");
  assert.ok(byUrl["https://e.gov/lonely.php?id=7"], "a variant with no bare file stays");
  assert.equal(byUrl["https://e.gov/unk"].mime, "application/pdf", "unk gives way");
  assert.equal(byUrl["https://e.gov/doc"].v, 2, "order-dependent fold: v=2 takes v=1's digest");
  assert.equal(byUrl["https://e.gov/rep"].v, 2, "first-read order: v=1 folds first and hands over the capture v=2 shares");
  assert.ok(byUrl["https://e.gov/https"], "https upgrade");
  const got = await merge(dir);
  assertEqualToReference(ref, got, "hand");
  assert.equal(got.res.identityDrift, 0);
});

await t("the partition path (a tiny forced budget) writes the same artifact, file for file, as the whole merge", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  const whole = await merge(dir, { output: "whole/" });
  const parted = await merge(dir, { output: "parted/", budgetRows: 300 });
  assert.equal(whole.res.partitions, 1);
  assert.ok(parted.res.partitions > 5, `only ${parted.res.partitions} partitions`);
  const names = readdirSync(join(dir, "whole", "files")).sort();
  assert.deepEqual(readdirSync(join(dir, "parted", "files")).sort(), names);
  for (const n of [...names.map((x) => `files/${x}`), "cube.parquet", "cube-time.parquet", "urls.jsonl.gz", "index.json"]) {
    assert.ok(whole.read(n).equals(parted.read(n)), `${n} differs between the whole and the partitioned merge`);
  }
});

await t("generated listing (every vintage, many rows a file, the four variant kinds): equal to mergeSources, whole and partitioned", async () => {
  const dir = root();
  const g = await genListing(join(dir, "parts"), { scale: 0.0015 });
  const ref = reference(join(dir, "parts"));
  // The rows carry the identity the walker writes; the merge relies on it.
  const all = readAll(join(dir, "parts"));
  for (const r of [...all.cc, ...all.wb, ...all.sm].slice(0, 5000)) assert.equal(r[0], pageIdentity(r[1]));
  assert.ok(g.variants > 50 && ref.lines.some((l) => l.v) && ref.lines.some((l) => l.url.includes("?")), "the fixture folds some variants and keeps others");
  assertEqualToReference(ref, await merge(dir, { output: "a/" }), "generated, whole");
  assertEqualToReference(ref, await merge(dir, { output: "b/", budgetRows: 2_000 }), "generated, partitioned");
});

await t("out of memory is never the end state: an injected OOM splits the partition and the artifact is the same", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  const whole = await merge(dir, { output: "whole/" });
  let first = true;
  const got = await merge(dir, { output: "oom/", injectOom: () => (first ? ((first = false), true) : false) });
  assert.ok(got.res.splits >= 1, "it split");
  assert.ok(got.res.partitions >= 2);
  for (const n of ["urls.jsonl.gz", "cube.parquet", "index.json", "files/00000.parquet"]) assert.ok(whole.read(n).equals(got.read(n)), n);
});

await t("the cap, as mergeSources applies it", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  const ref = reference(join(dir, "parts"), 500);
  assert.equal(ref.capped, true);
  assertEqualToReference(ref, await merge(dir, { cap: 500, budgetRows: 400 }), "capped");
});

await t("idempotent: the same parts give the same bytes; a re-run repairs a half-written prefix and touches nothing else", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  const a = await merge(dir);
  const before = Object.fromEntries(["urls.jsonl.gz", "cube.parquet", "index.json", "files/00000.parquet"].map((n) => [n, a.read(n)]));
  // A half-written prefix: a stale file from an earlier, larger attempt, a torn cube, no index — and
  // something that is not the merge's.
  writeFileSync(join(dir, "out", "files", "00042.parquet"), "stale");
  writeFileSync(join(dir, "out", "cube.parquet"), "torn");
  rmSync(join(dir, "out", "index.json"));
  writeFileSync(join(dir, "out", "notes.txt"), "not the merge's");
  const b = await merge(dir);
  for (const [n, bytes] of Object.entries(before)) assert.ok(b.read(n).equals(bytes), `${n} changed between runs`);
  assert.equal(existsSync(join(dir, "out", "files", "00042.parquet")), false, "the stale file is gone");
  assert.equal(readFileSync(join(dir, "out", "notes.txt"), "utf8"), "not the merge's");
});

await t("urls.jsonl.gz reads as the existing readers expect: one ArchiveLine of JSON a line, known keys and types", async () => {
  const dir = root();
  handFixture(join(dir, "parts"));
  const got = await merge(dir);
  const KEYS = new Set(["url", "cc", "crawl", "wb", "wbAt", "wbUrl", "wbMime", "wbLen", "sm", "v", "mime", "len", "dg"]);
  // readArchive: gunzip, split on "\n", drop empty, JSON.parse each.
  const lines = gunzipSync(got.read("urls.jsonl.gz")).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.length > 5);
  for (const l of lines) {
    for (const k of Object.keys(l)) assert.ok(KEYS.has(k), `unknown key ${k}`);
    assert.equal(typeof l.url, "string");
    for (const k of ["cc", "crawl", "wb"]) assert.ok(l[k] === null || typeof l[k] === "string", k);
    assert.ok(l.sm === null || l.sm === true || typeof l.sm === "string");
  }
});

await t("index.json: each file's first and last identity and rows, the schema, provenance and counts", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  const got = await merge(dir);
  const ix = got.index;
  assert.equal(ix.artifact, 3);
  // The locator's columns, described.
  for (const n of ["cc_file", "cc_offset", "cc_length"]) assert.ok(ix.schema.some((c) => c.name === n && /null/.test(c.about)), n);
  // The cubes, each with its cut and what it answers; the rows they are made of.
  assert.deepEqual(ix.cubes.map((c) => [c.name, c.cut]), [["cube.parquet", { path: 1, time: 1 }], ["cube-time.parquet", { path: 0, time: 2 }]]);
  assert.ok(ix.cubes.every((c) => c.files === ix.rows && c.rows > 0 && c.rows <= c.files && c.bytes > 0 && /URL levels/.test(c.answers)));
  assert.match(ix.mapRows.joinPages, /^[0-9a-f]{40}$/);
  assert.equal(ix.mapRows.clone, null);
  assert.equal(ix.rows, ix.counts.bySource.distinct);
  assert.equal(ix.files.reduce((a, f) => a + f.rows, 0), ix.rows);
  assert.ok(ix.files.every((f) => f.first <= f.last && f.rows <= FILE_ROWS));
  for (let k = 1; k < ix.files.length; k++) assert.ok(ix.files[k - 1].last < ix.files[k].first, "files are in identity order");
  assert.ok(ix.schema.length >= 20 && ix.schema.every((c) => c.name && c.type && c.about.endsWith(".")));
  assert.ok(ix.provenance.crawls.length > 0 && ix.provenance.crawls.every((c) => c.startsWith("CC-MAIN-")));
  assert.match(ix.provenance.cdxQuery, /^https:\/\/web\.archive\.org\/cdx\/search\/cdx\?url=example\.test&matchType=domain/);
  assert.ok(ix.provenance.rules.fold.includes("digest"));
  assert.match(ix.provenance.rulesSource, /^[0-9a-f]{40}$/);
});

// ---- the Common Crawl locator (S6) ----

await t("the locator: the newest capture's WARC file, offset and length, the file's own before a variant's, a 200 before another 2xx", async () => {
  const W = (f) => `crawl-data/CC-MAIN-2026-40/segments/1/warc/${f}.warc.gz`;
  const row = (id, month, crawl, status, len, file, off) => [id, `https://e.gov/${id.split("/")[1]}`, month, crawl, "text/html", status, len, "D", ...(file ? [W(file), off] : [])];
  const line = { url: "https://e.gov/p", cc: "2026-10", crawl: "CC-9", wb: null };
  // The newest month's rows: a 206 first, then a 200; an older month's row; a folded variant's row of the same month.
  const cc = [
    { id: "e.gov/p", row: row("e.gov/p", "2026-10", "CC-9", "206", 900, "a", 10) },
    { id: "e.gov/p?x=1", row: row("e.gov/p?x=1", "2026-10", "CC-9", "200", 800, "v", 20) },
    { id: "e.gov/p", row: row("e.gov/p", "2026-10", "CC-9", "200", 1200, "b", 30) },
    { id: "e.gov/p", row: row("e.gov/p", "2025-01", "CC-1", "200", 700, "c", 40) },
  ];
  assert.deepEqual(locatorOf(line, "e.gov/p", cc), { file: W("b"), offset: 30, length: 1200 }, "its own 200 of the newest month");
  assert.deepEqual(locatorOf(line, "e.gov/p", cc.slice(0, 2)), { file: W("a"), offset: 10, length: 900 }, "its own row before a variant's 200");
  assert.deepEqual(locatorOf(line, "e.gov/p", cc.slice(1, 2)), { file: W("v"), offset: 20, length: 800 }, "a folded variant's newest when it gave the line its month");
  assert.equal(locatorOf(line, "e.gov/p", [{ id: "e.gov/p", row: row("e.gov/p", "2026-10", "CC-9", "200", 1, null, null) }]), null, "an 8-field row from before has none");
  assert.equal(locatorOf({ ...line, cc: null }, "e.gov/p", cc), null, "no Common Crawl capture, no locator");
});

await t("the locator reaches files/*.parquet; urls.jsonl.gz is unchanged; old parts read, their locators null", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  const ref = reference(join(dir, "parts"));
  const got = await merge(dir);
  assertEqualToReference(ref, got, "with locators");
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const c = await (await DuckDBInstance.create(":memory:")).connect();
  const files = got.index.files.map((f) => `'${join(dir, "out", f.name)}'`).join(",");
  const [withLoc, withCc, badRange] = (await c.runAndReadAll(`SELECT count(cc_file), count(cc), count(*) FILTER (WHERE cc_file IS NOT NULL AND (cc_offset IS NULL OR cc_length IS NULL OR cc IS NULL)) FROM read_parquet([${files}])`)).getRows()[0].map(Number);
  assert.ok(withLoc > 0 && withLoc <= withCc, `${withLoc} of ${withCc}`);
  assert.equal(badRange, 0, "a locator is whole, and only where Common Crawl lists the file");
  // The same listing without locators (rows as written before): the same urls.jsonl.gz, no locator.
  const old = root();
  await genListing(join(old, "parts"), { scale: 0.0004, locator: false });
  const got2 = await merge(old);
  assert.ok(got2.read("urls.jsonl.gz").equals(got.read("urls.jsonl.gz")), "urls.jsonl.gz does not carry the locator");
  const files2 = got2.index.files.map((f) => `'${join(old, "out", f.name)}'`).join(",");
  assert.equal(Number((await c.runAndReadAll(`SELECT count(cc_file) FROM read_parquet([${files2}])`)).getRows()[0][0]), 0);
});

/** The artifact's files under `a/` and `b/`, byte for byte. */
const sameArtifact = (dir, a, b) => {
  const names = readdirSync(join(dir, a, "files")).sort().map((x) => `files/${x}`);
  assert.deepEqual(readdirSync(join(dir, b, "files")).sort().map((x) => `files/${x}`), names);
  for (const n of [...names, "cube.parquet", "cube-time.parquet", "urls.jsonl.gz", "index.json"]) assert.ok(readFileSync(join(dir, a, n)).equals(readFileSync(join(dir, b, n))), `${n} differs between ${a} and ${b}`);
};

await t("partitions folded on three threads at once write the same artifact, out-of-memory splits included", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  await merge(dir, { output: "one/", budgetRows: 300 });
  const three = await merge(dir, { output: "three/", budgetRows: 300, folders: 3 });
  assert.ok(three.res.partitions > 5);
  sameArtifact(dir, "one", "three");
  let once = 0;
  const split = await merge(dir, { output: "split/", budgetRows: 300, folders: 3, injectOom: (p) => p.rows > 200 && once++ < 2 });
  assert.equal(split.res.splits, 2);
  sameArtifact(dir, "one", "split");
});

await t("a merge out of time keeps what it finished; the next attempt carries on, reads no part again, writes the same artifact and leaves nothing kept", async () => {
  const dir = root();
  await genListing(join(dir, "parts"), { scale: 0.0004 });
  await merge(dir, { output: "whole/", budgetRows: 300 });
  const inner = dirStore(dir);
  const opened = [];
  const store = { ...inner, open: (p) => (opened.push(p), inner.open(p)) };
  const o = { input: "parts/", output: "again/", domain: "example.test", runId: "t", threads: 2, memoryGb: 2, budgetRows: 300, keep: "parts/merge/" };
  let looks = 0;
  // `until` is read twice a look, and there is a look before each partition and one while it is folded: two are begun.
  const cutOff = Object.defineProperty({ ...o }, "until", { get: () => (looks++ < 6 ? Infinity : 0) });
  await assert.rejects(runMerge(store, cutOff), /out of time with 2 of \d+ partitions folded; they are kept/);
  assert.equal(existsSync(join(dir, "again", "index.json")), false, "no index before the end");
  const parts = () => opened.filter((p) => /^parts\/(cc|wb|sm)\//.test(p)).length;
  assert.ok(parts() > 0);
  opened.length = 0;
  const r = await runMerge(store, { ...o, folders: 2 });
  assert.equal(r.carried, 2);
  assert.equal(parts(), 0, "the staged rows were kept too");
  sameArtifact(dir, "whole", "again");
  assert.deepEqual(readdirSync(join(dir, "parts", "merge"), { recursive: true }).filter((f) => /\.(json|parquet)$/.test(f)), [], "nothing is left kept");
  // Kept for other parts, or by other code: not used.
  looks = 0;
  await assert.rejects(runMerge(store, Object.defineProperty({ ...o, output: "other/" }, "until", { get: () => (looks++ < 6 ? Infinity : 0) })), /out of time/);
  writePart(join(dir, "parts"), "cc", 77_777, [["example.test/new", "https://example.test/new", "2026-10", "CC-1"]]);
  const more = await runMerge(store, { ...o, output: "other/" });
  assert.equal(more.carried, 0);
  assert.equal(more.rows, r.rows + 1);
});

await t("the locator's index gives what a search of every row gave, and reads a family's rows once however many lines ask", async () => {
  // The search it replaced, as it was until 2026-12-27.
  const search = (line, id, cc) => {
    if (line.cc === null) return null;
    let best = null;
    for (const { id: rid, row } of cc) {
      if (row.length < 10 || row[2] !== line.cc || row[3] !== line.crawl) continue;
      const own = rid === id;
      const ok = row[5] === "200";
      if (!best || (own && !best.own) || (own === best.own && ok && !best.ok)) best = { own, ok, row };
    }
    return best && { file: best.row[8], offset: best.row[9], length: best.row[6] };
  };
  let a = 7;
  const r = (n) => ((a = (a * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
  let found = 0;
  let none = 0;
  for (let f = 0; f < 3_000; f++) {
    const cc = Array.from({ length: r(9) }, (_, i) => {
      const row = [`x?${r(4)}`, "u", `2014-0${1 + r(2)}`, `C${r(2)}`];
      if (r(6)) row.push("t", r(2) ? "200" : "206", r(3) ? i : null, "d", `f${i}`, i);
      return { id: row[0], row };
    });
    const go = locators(cc);
    for (let k = 0; k < 6; k++) {
      const line = { cc: r(8) ? `2014-0${1 + r(2)}` : null, crawl: `C${r(2)}` };
      const id = `x?${r(5)}`;
      const want = search(line, id, cc);
      assert.deepEqual(go(line, id), want);
      if (want) found++;
      else none++;
    }
  }
  assert.ok(found > 1_000 && none > 1_000, `${found} found, ${none} none`);
  let passes = 0;
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: `x?${i}`, row: [`x?${i}`, "u", "2014-10", "C", "t", "200", 1, "d", "f", i] }));
  const counted = { [Symbol.iterator]: () => (passes++, rows[Symbol.iterator]()) };
  const go = locators(counted);
  for (let i = 0; i < 500; i++) assert.equal(go({ cc: "2014-10", crawl: "C" }, `x?${i}`).offset, i);
  assert.equal(passes, 1);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
process.exit(0);
