// domainProbe, offline: the request it makes, how it is gated, and that DuckDB never loads at the
// top of the codebase. The network halves are run by scripts/probe-pair.mjs, not here.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { probeUrl, PROBE_DOMAIN, EGRESS_URL, duckHalf } from "../lib/probe.js";
import { waybackQuery } from "../lib/vendor/wayback-query.js";
import { ARCHIVE_UA } from "../lib/vendor/domains.js";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

const SRC = readFileSync(new URL("../src/probe.ts", import.meta.url), "utf8");

await t("the request is the listing's own CDX query for paulgraham.com, limit 1", () => {
  assert.equal(PROBE_DOMAIN, "paulgraham.com");
  assert.equal(probeUrl(), waybackQuery("paulgraham.com", null, 1));
  const u = new URL(probeUrl());
  assert.equal(u.searchParams.get("limit"), "1");
  assert.equal(u.searchParams.has("collapse"), false, "the listing no longer collapses (S14), so neither does its paired control");
  assert.equal(u.searchParams.get("matchType"), "domain");
});

await t("one fixed User-Agent, through archiveGet; the only other host is the egress check", () => {
  assert.match(ARCHIVE_UA, /^googlong-corpus\//);
  assert.match(SRC, /await archiveGet\(url,/);
  assert.ok(!/User-Agent/i.test(SRC.replace(/\/\*[\s\S]*?\*\//g, "")), "no User-Agent of its own");
  assert.equal(EGRESS_URL, "https://checkip.amazonaws.com");
  const hosts = [...SRC.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1]).filter((h) => !/^(web\.archive\.org)$/.test(h));
  assert.deepEqual([...new Set(hosts)], ["checkip.amazonaws.com"]);
});

await t("gated as domainCloneWorker is: a task queue function with no invoker loosened", () => {
  assert.match(SRC, /export const domainProbe = onTaskDispatched/);
  assert.ok(!/invoker/.test(SRC.replace(/\/\*[\s\S]*?\*\//g, "")), "no invoker option");
  assert.match(SRC, /retryConfig: \{ maxAttempts: 1 \}/);
  assert.match(SRC, /memory: "2GiB"/);
  assert.match(SRC, /timeoutSeconds: 120/);
});

await t("writes nothing: no Firestore, no Storage, no store of any kind", () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  for (const bad of [/\bdb\.(collection|doc|batch|runTransaction|getAll)\b/, /from "\.\/common\.js"/, /firestore/i, /getStorage/, /\.save\(/, /bucket\(/, /addUsage/]) assert.ok(!bad.test(code), String(bad));
});

await t("DuckDB stays in this codebase: the app's functions neither import nor install it", () => {
  const app = new URL("../../functions/", import.meta.url);
  for (const f of readdirSync(new URL("src/", app)).filter((f) => f.endsWith(".ts"))) {
    assert.ok(!/@duckdb\//.test(readFileSync(new URL(`src/${f}`, app), "utf8")), `functions/src/${f} names DuckDB`);
  }
  const pkg = JSON.parse(readFileSync(new URL("package.json", app), "utf8"));
  assert.equal(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((d) => d.startsWith("@duckdb/")), false);
  const lock = readFileSync(new URL("package-lock.json", app), "utf8");
  assert.ok(!lock.includes("@duckdb/"), "functions/package-lock.json lists DuckDB");
});

await t("the probe loads DuckDB inside its handler, so a load failure is a logged field, not a dead codebase", () => {
  assert.ok(!/^import[^;]*["']@duckdb\//m.test(SRC), "probe.ts imports DuckDB at the top");
  assert.match(SRC, /await import\("@duckdb\/node-api"\)/);
});

await t("the DuckDB half runs here: select 42, and a 100,000-row Parquet written and read back", async () => {
  const d = await duckHalf();
  assert.equal(d.error, null);
  assert.equal(d.loaded, true);
  assert.equal(d.select42, 42);
  assert.equal(d.parquetRows, 100_000);
  assert.ok(d.parquetBytes > 0);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
process.exit(0);
