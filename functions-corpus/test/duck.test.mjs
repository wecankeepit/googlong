// DuckDB, the module the listing's store will rest on (PLAN.md, "Domain corpora at scale", step 1).
//
// Small and offline: the merge SQL in scripts/duck-spike.mjs on hand-written parts in the listing's
// own row shapes, with the cases a synthetic listing at scale never produces — a query variant whose
// bare page is not listed, a page only the sitemap lists, http and https of one page, the Wayback
// capture replay must read. Both shapes (the compactor-shaped one and the one-aggregation one the
// function would run) must give the same listing.
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { DuckDBInstance, version } from "@duckdb/node-api";
import { mergeSql, mergeSqlV2 } from "../scripts/duck-spike.mjs";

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

const dir = mkdtempSync(join(tmpdir(), "duck-"));
const part = (kind, rows) => {
  mkdirSync(join(dir, "parts", kind), { recursive: true });
  writeFileSync(join(dir, "parts", kind, "00000.jsonl.gz"), gzipSync(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"));
};
// CcRow + [mime, length]; 7-field WbRow; SmRow.
part("cc", [
  ["e.gov/a", "http://www.e.gov/a", "2020-01", "CC-1", "text/html", 100],
  ["e.gov/a", "http://e.gov/a", "2024-03", "CC-9", "text/html", 120],
  ["e.gov/q?id=1", "https://e.gov/q?id=1", "2023-01", "CC-5", "text/html", 50],
  ["e.gov/d.pdf", "https://e.gov/d.pdf", "2022-02", "CC-4", "application/pdf", 9000],
]);
part("wb", [
  ["e.gov/a?page=2", "https://e.gov/a?page=2", "2025-06", "20250601000000", "https://e.gov/a?page=2", "text/html", 130],
  ["e.gov/a", "http://e.gov/a", "2019-01", "20190101000000", "http://e.gov/a", "text/html", 90],
  ["e.gov/w", "http://e.gov/w", "2018-05", "20180501000000", "http://e.gov/w", "text/html", null],
]);
part("sm", [
  ["e.gov/s", "https://e.gov/s", ""],
  ["e.gov/a", "https://e.gov/a", "2021-07"],
]);

async function run(shape) {
  const c = await (await DuckDBInstance.create(":memory:")).connect();
  const out = join(dir, `${shape.name}.parquet`);
  for (const sql of shape(join(dir, "parts"), out)) await c.run(sql);
  const rows = (await c.runAndReadAll(`SELECT * FROM read_parquet('${out}') ORDER BY id`)).getRowObjectsJson();
  return Object.fromEntries(rows.map((r) => [r.id, r]));
}

await t(`the module loads (${version()}) and both merge shapes run`, async () => {
  const a = await run(mergeSql);
  const b = await run(mergeSqlV2);
  assert.deepEqual(Object.keys(a), ["e.gov/a", "e.gov/d.pdf", "e.gov/q?id=1", "e.gov/s", "e.gov/w"]);
  assert.deepEqual(Object.keys(b), Object.keys(a));
});

await t("a query variant folds into its listed bare page; one with no bare page stays its own", async () => {
  for (const shape of [mergeSql, mergeSqlV2]) {
    const m = await run(shape);
    assert.equal(m["e.gov/a"].v, "1", shape.name);
    assert.equal(m["e.gov/a"].wb, "2025-06", `${shape.name}: the family's newest Wayback month`);
    assert.equal(m["e.gov/q?id=1"].v, null, shape.name);
    assert.equal(m["e.gov/q?id=1"].cc, "2023-01");
  }
});

await t("replay reads the bare page's own capture, not the newer variant's", async () => {
  for (const shape of [mergeSql, mergeSqlV2]) {
    const m = await run(shape);
    assert.equal(m["e.gov/a"].wbAt, "20190101000000", shape.name);
    assert.equal(m["e.gov/a"].wbUrl, "http://e.gov/a", shape.name);
  }
});

await t("https when any source listed https; each source keeps its own newest month and crawl", async () => {
  for (const shape of [mergeSql, mergeSqlV2]) {
    const m = await run(shape);
    assert.ok(m["e.gov/a"].url.startsWith("https://"), `${shape.name}: ${m["e.gov/a"].url}`);
    assert.equal(m["e.gov/a"].cc, "2024-03");
    assert.equal(m["e.gov/a"].crawl, "CC-9");
    assert.equal(m["e.gov/a"].sm, "2021-07");
  }
});

await t("must-not: a page only the sitemap lists is kept, with sm true when it gives no lastmod", async () => {
  for (const shape of [mergeSql, mergeSqlV2]) {
    const m = await run(shape);
    assert.ok(m["e.gov/s"], shape.name);
    assert.equal(m["e.gov/s"].sm, "true");
    assert.equal(m["e.gov/s"].cc, null);
    assert.equal(m["e.gov/s"].wb, null);
  }
});

await t("the map's own columns, and the newest capture's type and size", async () => {
  const m = await run(mergeSqlV2);
  assert.equal(m["e.gov/d.pdf"].host, "e.gov");
  assert.equal(m["e.gov/d.pdf"].seg1, "", "a file at the root is not a level");
  assert.equal(m["e.gov/d.pdf"].mime, "application/pdf");
  assert.equal(m["e.gov/d.pdf"].length, "9000");
  assert.equal(m["e.gov/a"].year, "2025");
  assert.equal(m["e.gov/w"].length, null, "an absent length stays absent, not zero");
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
