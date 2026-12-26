// postings.ts reads a segment's postings without DuckDB: its answers are DuckDB's, and what it does not know it leaves to DuckDB.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connection } from "../lib/read/localSegments.js";
import { docsInGroup, NotRead, Wanted } from "../lib/read/postings.js";
import { evalCond, postingsRead } from "../lib/read/segment.js";

let failed = 0;
const t = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.stack}`);
  }
};
const c = await connection();
const rows = async (sql) => (await c.runAndReadAll(sql)).getRows();
const root = mkdtempSync(join(tmpdir(), "postings-"));
let dirs = 0;
const dir = () => mkdtempSync(join(root, `${dirs++}-`));

/** A postings file as segment.ts and tiers.ts write it, from a query of (key, doc). */
const write = async (select, options = "COMPRESSION 'zstd', ROW_GROUP_SIZE 2048") => {
  const d = dir();
  await c.run(`COPY (${select} ORDER BY key, doc) TO '${d}/postings.parquet' (FORMAT PARQUET, ${options})`);
  return d;
};
const byDuck = async (d, keys) => new Set((await rows(`SELECT DISTINCT doc FROM read_parquet('${d}/postings.parquet') WHERE key IN (${keys.map((k) => `'${k.replace(/'/g, "''")}'`).join(", ")})`)).map((r) => Number(r[0])));
const sorted = (s) => [...s].sort((a, b) => a - b);
const same = async (d, keys, how) => {
  const [groups, asked] = [postingsRead.groups, postingsRead.asked];
  const want = await byDuck(d, keys);
  const { docs } = await evalCond(c, d, { exact: keys }, new Set());
  assert.deepEqual(sorted(docs), sorted(want), `${d} ${keys}`);
  if (how === "here") assert.deepEqual([postingsRead.asked, postingsRead.groups > groups || !want.size], [asked, true], `read here: ${postingsRead.why}`);
  if (how === "duck") assert.equal(postingsRead.asked, asked + 1, "DuckDB was asked");
  return want.size;
};

// Few long keys, many short ones, and ones that share a beginning or a length; documents close together and far apart.
const word = (n) => `CASE WHEN i % 5 = 0 THEN 'the' WHEN i % 7 = 0 THEN 'pump' WHEN i % 11 = 0 THEN 'the ' WHEN i % 13 = 0 THEN 'été''s' WHEN i % 17 = 0 THEN chr(66600) ELSE 'w' || (hash(i) % ${n}) END`;
const KEYS = ["the", "pump", "the ", "été's", "\u{10428}", "w1", "w17", "w999", "w", "nothere", "", "zzz"];

await t("every key's documents are DuckDB's: 32 and 64 bits, plain and by dictionary, one group and many, one key and several", async () => {
  let read = 0;
  for (const type of ["UINTEGER", "UBIGINT"]) for (const words of [3, 400, 100_000]) for (const doc of ["i", "(i * 7919) % 65536", "i % 300 + 70000", type === "UBIGINT" ? "i * 1000003 + 4294967296 * (i % 9)" : "4294967295 - i"]) {
    const d = await write(`SELECT ${word(words)} AS key, (${doc})::${type} AS doc FROM range(30000) r(i)`);
    for (const k of KEYS) read += await same(d, [k], "here");
    await same(d, KEYS, "here");
    await same(d, (await rows(`SELECT DISTINCT key FROM read_parquet('${d}/postings.parquet') USING SAMPLE 300 ROWS (reservoir, 5)`)).map((r) => r[0]), "here");
  }
  const encodings = new Set((await rows(`SELECT DISTINCT encodings, type FROM parquet_metadata('${root}/*/postings.parquet')`)).map((r) => `${r[1]} ${r[0]}`));
  assert.ok(encodings.size >= 6, `control: both encodings of all three kinds are among the files: ${[...encodings]}`);
  assert.ok(read > 10_000);
});

await t("a file written another way is left to DuckDB, and the answer is the same", async () => {
  const q = `SELECT ${word(400)} AS key, i::UINTEGER AS doc FROM range(9000) r(i)`;
  await same(await write(q, "COMPRESSION 'snappy'"), ["the", "w17"], "duck");
  await same(await write(q, "COMPRESSION 'uncompressed'"), ["the", "w17"], "duck");
  await same(await write(`SELECT ${word(400)} AS key, i::DOUBLE AS doc FROM range(9000) r(i)`), ["the"], "duck");
  await same(await write(`SELECT ${word(400)} AS key, i::UINTEGER AS doc, 1 AS more FROM range(9000) r(i)`), ["the"], "duck");
  // A missing value anywhere in a group that is read.
  await same(await write(`SELECT ${word(400)} AS key, CASE WHEN i % 3 = 0 AND i % 5 > 0 THEN NULL ELSE i END::UINTEGER AS doc FROM range(9000) r(i) WHERE i % 5 = 0 OR i % 3 > 0 OR i < 500`).catch(() => assert.fail()), ["pump"]);
  // The newer page layout and encodings, where this DuckDB writes them.
  await same(await write(q, "COMPRESSION 'zstd', PARQUET_VERSION 'V2'"), ["the", "w17"]);
});

await t("a group that is not whole is not read: cut, longer, or with a count that is not its own", async () => {
  const d = await write(`SELECT ${word(400)} AS key, i::UINTEGER AS doc FROM range(2000) r(i)`);
  const [[from, to, n]] = await rows(`SELECT min(least(coalesce(nullif(dictionary_page_offset, 0), data_page_offset), data_page_offset)), max(least(coalesce(nullif(dictionary_page_offset, 0), data_page_offset), data_page_offset) + total_compressed_size), min(row_group_num_rows) FROM parquet_metadata('${d}/postings.parquet')`);
  const [k, v] = (await rows(`SELECT repetition_type FROM parquet_schema('${d}/postings.parquet') WHERE type IS NOT NULL`)).map((r) => r[0] !== "REQUIRED");
  const shape = { width: 4, keyOptional: k, docOptional: v };
  const b = readFileSync(join(d, "postings.parquet")).subarray(Number(from), Number(to));
  const read = (bytes, rows = Number(n), sh = shape) => {
    const out = [];
    docsInGroup(bytes, rows, sh, new Wanted(["the"]), (x) => out.push(x));
    return out;
  };
  assert.equal(read(b).length, 400);
  assert.throws(() => read(b, Number(n) - 1), NotRead);
  assert.throws(() => read(b, Number(n) + 1), NotRead);
  assert.throws(() => read(b, Number(n), { ...shape, width: 8 }), NotRead);
  assert.throws(() => read(b, Number(n), { ...shape, keyOptional: !k }), NotRead);
  assert.throws(() => read(b, Number(n), { ...shape, docOptional: !v }), NotRead);
  assert.throws(() => read(Buffer.concat([b, Buffer.alloc(3)])), NotRead);
  assert.throws(() => read(Buffer.alloc(b.length)), NotRead);
  for (let cut = 0; cut < b.length; cut += 97) assert.throws(() => read(b.subarray(0, cut)));
  // In the file: DuckDB is asked, and says that it is damaged. It is never an empty answer.
  const file = join(d, "postings.parquet");
  const whole = readFileSync(file);
  const hurt = dir();
  writeFileSync(join(hurt, "postings.parquet"), whole.fill(0, Number(from) + 40, Number(to) - 40));
  const asked = postingsRead.asked;
  await assert.rejects(evalCond(c, hurt, { exact: ["the"] }, new Set()));
  assert.equal(postingsRead.asked, asked + 1);
});

process.exit(failed ? 1 : 0);
