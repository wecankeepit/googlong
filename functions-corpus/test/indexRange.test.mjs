// The index read by range (src/read/ranged.ts; PLAN, "The index read by range"): a segment of which only the
// parts a query needs are fetched answers exactly as the whole one, and a part that is missing is an error.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirStore } from "../lib/merge/store.js";
import { rangeObjectStoreOf } from "../lib/clone/store.js";

// A mount's first guess at the footer is larger than this test's whole file: made small, so the file has holes.
process.env.INDEX_TAIL_BYTES = "64";
const { evalCond, postingsRead } = await import("../lib/read/segment.js");
const { connection } = await import("../lib/read/localSegments.js");
const { boundGroups, fetchedByRange, groupsMeeting, mountSegment, runsOf } = await import("../lib/read/ranged.js");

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
const c = await connection();
const D = "e.gov";
const lit = (s) => `'${s.replace(/'/g, "''")}'`;

/** A segment of many small row groups: words of every length and script, common ones over several groups, and some whose group does not say its range. */
let seed = 11;
const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
const LONG = `m${"n".repeat(9_000)}`;
// fda.gov's own case: a scan's noise read as a run of one letter outside ASCII, at a group's edge.
const RUNS = Array.from({ length: 1_500 }, (_, i) => `${"ǥ".repeat(20 + (i % 200))}${i}`);
const words = ["device", "stent", "zebra", "a", "é", "记忆", "\u0001记", "zz~", "𝒳math", LONG, ...RUNS, ...Array.from({ length: 9_000 }, () => (rnd(3) ? "" : "x") + (rnd(1e9) + 1e8).toString(36))];
const root = mkdtempSync(join(tmpdir(), "ir-"));
const seg = join(root, `corpora/${D}/index/s1`);
mkdirSync(seg, { recursive: true });
await c.run("CREATE TABLE p (key VARCHAR, doc UINTEGER)");
{
  const app = await c.createAppender("p");
  words.forEach((w, i) => {
    for (let n = i < 2 ? 9_000 : 1 + rnd(8), d = rnd(50); n > 0; n--, d += 1 + rnd(6)) {
      app.appendVarchar(w);
      app.appendUInteger(d);
      app.endRow();
    }
  });
  app.closeSync();
}
const put = (sql, f) => c.run(`COPY (${sql}) TO ${lit(join(seg, f))} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 2048)`);
await put("SELECT DISTINCT key, doc FROM p ORDER BY key, doc", "postings.parquet");
await put("SELECT key, count(*)::UINTEGER n FROM p GROUP BY key ORDER BY key", "dict.parquet");
await put("SELECT reverse(key) rkey, key FROM (SELECT DISTINCT key FROM p) ORDER BY rkey", "rdict.parquet");
await put("SELECT 0 doc, 'x' key", "lines.parquet");
const size = (f) => statSync(join(seg, f)).size;
writeFileSync(join(seg, "segment.json"), JSON.stringify({ docs: 1, bytes: { postings: size("postings.parquet"), dict: size("dict.parquet"), rdict: size("rdict.parquet") } }));
const meta = async (f) => (await c.runAndReadAll(`SELECT count(DISTINCT row_group_id), count(*) FILTER (WHERE column_id = 0 AND stats_min_value IS NULL), count(bloom_filter_offset) FROM parquet_metadata(${lit(f)})`)).getRows()[0].map(Number);
const st = rangeObjectStoreOf(dirStore(root));
const cacheOf = () => mkdtempSync(join(tmpdir(), "ir-c-"));

const some = Array.from({ length: 60 }, () => words[rnd(words.length)]);
const CONDS = [
  ...words.slice(0, 10).map((w) => ({ exact: [w] })), { exact: [RUNS[0], RUNS[777]] }, { prefix: "ǥǥǥ" }, { suffix: "ǥ1" }, { exact: ["nothere"] }, { exact: ["0"] }, { exact: ["\u{10FFFE}"] },
  { exact: some.slice(0, 5) }, { exact: some }, { exact: [...some, ...words.slice(0, 200)] },
  { prefix: "x1" }, { prefix: "d" }, { prefix: "记" }, { prefix: "mnn" }, { prefix: "qqqqqq" }, { suffix: "7" }, { suffix: "ice" }, { suffix: "忆" }, { suffix: "nnn" }, { infix: "ten" }, { infix: "9z" }, { infix: "nn" },
  { all: [{ exact: ["device"] }, { exact: ["stent"] }] }, { any: [{ prefix: "x2" }, { exact: ["zebra"] }] }, { every: true },
];
const sorted = (d) => (d === "all" ? d : [...d].sort((a, b) => a - b));

await t("a segment read by range answers as the whole one, in any order of asking, from a small part of it", async () => {
  const [groups, open, bloom] = await meta(join(seg, "postings.parquet"));
  assert.ok(groups > 15 && open >= 1 && bloom > 5, `the file is a hard one: ${groups} groups, ${open} without a range, ${bloom} Bloom filters`);
  const want = [];
  for (const x of CONDS) want.push(sorted((await evalCond(c, seg, x, new Set())).docs));
  assert.ok(want.filter((x) => x.length > 0).length > 20, "the conditions match something");
  // Each alone on a fresh mount, so none leans on what another fetched.
  for (const [i, x] of CONDS.entries()) {
    const dir = await mountSegment(st, D, "s1", cacheOf());
    assert.deepEqual(sorted((await evalCond(c, dir, x, new Set())).docs), want[i], JSON.stringify(x).slice(0, 80));
  }
  // All on one, twice, backwards the second time: what is there is not fetched again.
  const dir = await mountSegment(st, D, "s1", cacheOf());
  for (const [i, x] of CONDS.entries()) assert.deepEqual(sorted((await evalCond(c, dir, x, new Set())).docs), want[i]);
  const n = fetchedByRange.requests;
  for (const [i, x] of [...CONDS.entries()].reverse()) assert.deepEqual(sorted((await evalCond(c, dir, x, new Set())).docs), want[i]);
  assert.equal(fetchedByRange.requests, n);
});

await t("a file that DuckDB must read, by range: its Bloom filters are there first, so no match is lost", async () => {
  // The same rows in another compression, which postings.ts does not know.
  const s2 = join(root, `corpora/${D}/index/s2`);
  mkdirSync(s2, { recursive: true });
  for (const f of ["dict.parquet", "rdict.parquet", "lines.parquet"]) copyFileSync(join(seg, f), join(s2, f));
  await c.run(`COPY (SELECT DISTINCT key, doc FROM p ORDER BY key, doc) TO ${lit(join(s2, "postings.parquet"))} (FORMAT PARQUET, COMPRESSION 'snappy', ROW_GROUP_SIZE 2048)`);
  assert.ok((await meta(join(s2, "postings.parquet")))[2] > 5);
  const bytes = { postings: statSync(join(s2, "postings.parquet")).size, dict: size("dict.parquet"), rdict: size("rdict.parquet") };
  writeFileSync(join(s2, "segment.json"), JSON.stringify({ docs: 1, bytes }));
  let found = 0;
  for (const w of [...words.slice(0, 9), ...some.slice(0, 12)]) {
    const asked = postingsRead.asked;
    const got = sorted((await evalCond(c, await mountSegment(st, D, "s2", cacheOf()), { exact: [w] }, new Set())).docs);
    assert.deepEqual(got, sorted((await evalCond(c, seg, { exact: [w] }, new Set())).docs), w);
    assert.equal(postingsRead.asked, asked + 1);
    found += got.length;
  }
  assert.ok(found > 1_000);
});

await t("one word fetches little of the postings, and requests at once share one mount", async () => {
  let bytes = 0;
  let mounts = 0;
  const counting = { ...st, read: (p) => (p.endsWith("segment.json") && mounts++, st.read(p)), readRange: (p, o, l) => (p.endsWith("/postings.parquet") && o + l < size("postings.parquet") && (bytes += l), st.readRange(p, o, l)) };
  const cache = cacheOf();
  const [dir] = await Promise.all([mountSegment(counting, D, "s1", cache), mountSegment(counting, D, "s1", cache)]);
  assert.equal(mounts, 1);
  await evalCond(c, dir, { exact: ["zebra"] }, new Set());
  assert.ok(bytes > 0 && bytes < 0.4 * size("postings.parquet"), `${bytes} of ${size("postings.parquet")}`);
});

await t("a directory another process left is mounted again, not trusted", async () => {
  const cache = cacheOf();
  const mod = (f) => JSON.stringify(new URL(`../lib/${f}`, import.meta.url).href);
  execFileSync(process.execPath, ["--input-type=module", "-e", `const [a, b, c] = await Promise.all([import(${mod("merge/store.js")}), import(${mod("clone/store.js")}), import(${mod("read/ranged.js")})]); await c.mountSegment(b.rangeObjectStoreOf(a.dirStore(${JSON.stringify(root)})), ${JSON.stringify(D)}, "s1", ${JSON.stringify(cache)}); process.exit(0);`]);
  assert.ok(statSync(join(cache, D, "s1", "segment.json")).size > 0, "the other process mounted it");
  const dir = await mountSegment(st, D, "s1", cache);
  const want = sorted((await evalCond(c, seg, { exact: ["zebra"] }, new Set())).docs);
  assert.ok(want.length > 0);
  assert.deepEqual(sorted((await evalCond(c, dir, { exact: ["zebra"] }, new Set())).docs), want);
});

await t("a part that was not fetched is an error, never an empty answer", async () => {
  const { size: whole } = statSync(join(seg, "postings.parquet"));
  const f = join(cacheOf(), "postings.parquet");
  copyFileSync(join(seg, "postings.parquet"), f);
  const b = readFileSync(f);
  const [[at, end]] = (await c.runAndReadAll(`SELECT min(coalesce(dictionary_page_offset, data_page_offset)), max(data_page_offset + total_compressed_size) FROM parquet_metadata(${lit(f)}) WHERE stats_min_value <= 'zebra' AND stats_max_value >= 'zebra' AND column_id = 0`)).getRows();
  b.fill(0, Number(at), Number(end));
  writeFileSync(f, b);
  assert.equal(b.length, whole);
  await assert.rejects(c.runAndReadAll(`SELECT doc FROM read_parquet(${lit(f)}) WHERE key = 'zebra'`));
});

await t("groups without a range take their neighbours'; a key's groups; runs stay few and leave no group out", () => {
  const g = (min, max) => ({ min, max, bytes: 1, at: 0, end: 1 });
  const two = boundGroups([g("a", "c"), g(null, null), g(null, null), g("f", "f"), g(null, null), g(null, null)]);
  assert.deepEqual([groupsMeeting(two, "d", "d"), groupsMeeting(two, "c", "c"), groupsMeeting(two, "z", "z"), groupsMeeting(two, "a", "a")], [[1, 2], [0, 1, 2], [4, 5], [0]], "a key may be in any of a row of groups that do not say");
  const gs = boundGroups([g("a", "c"), g(null, null), g("f", "f"), g("f", "h"), g("k", "m")]);
  assert.deepEqual([gs[1].min, gs[1].max, gs[1].open], ["c", "f", true]);
  assert.deepEqual(groupsMeeting(gs, "f", "f"), [1, 2, 3]);
  assert.deepEqual(groupsMeeting(gs, "i", "j"), []);
  assert.deepEqual(groupsMeeting(gs, "d", "z"), [1, 2, 3, 4]);
  const many = boundGroups(Array.from({ length: 400 }, (_, i) => g(String(1000 + i), String(1000 + i))));
  const keys = Array.from({ length: 130 }, (_, i) => String(1000 + i * 3));
  const runs = runsOf(many, keys, 24);
  assert.equal(runs.length, 24);
  assert.deepEqual(runs.flatMap((r) => r.keys), keys);
  for (const r of runs) for (const k of r.keys) for (const i of groupsMeeting(many, k, k)) assert.ok(i >= r.groups[0] && i <= r.groups[1]);
  assert.ok(runs.every((r, i) => !i || r.groups[0] > runs[i - 1].groups[1]), "in order, apart");
});

if (failures) process.exit(1);
