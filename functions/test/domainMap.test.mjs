// The domain map's rows (functions/src/domainMap.ts): the listing and the manifest joined into one
// page per identity, stored once per (listing, version), and read whole into the facet engine. The
// grouping itself is facets.test.mjs's. Offline.
import { strict as assert } from "node:assert";
import { gzipSync } from "node:zlib";
import { PAGE_CHUNK, buildMap, domainFacetsAnswer, facetEngine, joinPages, mapTag } from "../lib/domainMap.js";
import { facetTree, prepare } from "../lib/facets.js";
import { memStore } from "./memstore.mjs";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack.split("\n").slice(0, 4).join("\n     ")}`);
  }
}
const A = (url, cc = "2026-10", wb = null, sm = null, v) => ({ url, cc, crawl: cc ? "CC-MAIN-2026-43" : null, wb, sm, ...(v ? { v } : {}) });
const M = (url, capturedAt = "2026-10-01T00:00:00Z", words = 800) => ({ url, capturedAt, words });
const totals = (archive, manifest) => facetTree(prepare(joinPages(archive, manifest)), [], "files").totals;
const byPath = (pages) => Object.fromEntries(pages.map((p) => [p.h + p.p, p]));

await t("numerator against denominator: the sources per page, exclusive and overlapping, and the freshest months", () => {
  const archive = [A("https://e.org/drugs/a", "2026-10", "2024-01"), A("https://e.org/drugs/b", "2025-03"), A("https://e.org/drugs/news/c", null, "2019-05"), A("https://e.org/drugs/news/d", "2026-01"), A("https://e.org/drugs/news/e", null, null, "2026-11")];
  const manifest = [M("https://e.org/drugs/a", "2025-12-01T00:00:00Z", 1200), M("https://e.org/drugs/news/d", "2026-01-02T00:00:00Z", 300)];
  const pages = byPath(joinPages(archive, manifest));
  const a = pages["e.org/drugs/a"];
  assert.deepEqual([a.a, a.cc, a.wb, a.sm, a.m, a.cm, a.w], [1, 1, 1, 0, "2026-10", "2025-12", 1200]);
  assert.deepEqual([pages["e.org/drugs/news/e"].sm, pages["e.org/drugs/news/e"].sl], [1, "2026-11"]);
  const t0 = totals(archive, manifest);
  assert.deepEqual([t0.listed, t0.cloned, t0.stale], [5, 2, 0]);
  assert.deepEqual(t0.bySource, { cc: 2, wayback: 1, both: 1, sitemapOnly: 1, unlisted: 0 });
  assert.deepEqual([t0.inCc, t0.inWayback, t0.inSitemap], [3, 2, 1]);
});

await t("one identity: tracking, credential, www., scheme and port variants are one page", () => {
  const pages = joinPages([A("https://e.org/x/a"), A("https://e.org/x/b")], [M("https://www.e.org/x/a?utm_source=rss&ref=y", "2026-01-01T00:00:00Z", 100), M("http://e.org:80/x/a?fbclid=1&accessToken=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc", "2026-05-01T00:00:00Z", 900)]);
  assert.equal(pages.length, 2);
  assert.equal(byPath(pages)["e.org/x/a"].w, 900, "one page, the newer capture's words");
  assert.ok(!/eyJ/.test(JSON.stringify(pages)), "no token is kept");
});

await t("a cloned query variant counts as its listed bare page; an unlisted one stays its own page", () => {
  const pages = byPath(joinPages([A("https://e.org/q/a.html", "2026-10", null, null, 3), A("https://e.org/q/b.html")], [M("https://e.org/q/a.html?arc"), M("https://e.org/q/c.php?id=7")]));
  assert.deepEqual([pages["e.org/q/a.html"].w, pages["e.org/q/a.html"].v], [800, 3]);
  assert.equal(pages["e.org/q/c.php?id=7"].a, 0, "a cloned page with no listed bare page is its own page");
});

await t("a page cloned but absent from the listing: counted as cloned, not as listed", () => {
  const t1 = totals([A("https://e.org/a/1"), A("https://e.org/a/2")], [M("https://e.org/a/1"), M("https://e.org/a/gone", "2024-02-01T00:00:00Z", 50)]);
  assert.deepEqual([t1.files, t1.listed, t1.cloned, t1.bySource.unlisted], [3, 2, 2, 1]);
  const over = totals([A("https://e.org/b/1")], [M("https://e.org/b/1"), M("https://e.org/b/2")]);
  assert.deepEqual([over.listed, over.cloned], [1, 2], "cloned can exceed listed");
});

await t("changed since cloned: a sitemap lastmod newer than the cloned capture counts as stale", () => {
  const t1 = totals([A("https://e.org/s/1", "2026-01", null, "2026-09"), A("https://e.org/s/2", "2026-01", null, "2025-12"), A("https://e.org/s/3", "2026-01", null, true), A("https://e.org/s/4", null, null, "2026-11")], [M("https://e.org/s/1", "2026-01-05T00:00:00Z"), M("https://e.org/s/2", "2026-01-05T00:00:00Z"), M("https://e.org/s/3", "2026-01-05T00:00:00Z")]);
  assert.equal(t1.stale, 1);
  assert.equal(t1.inSitemap, 4);
});

await t("hosts: www. folds into the domain; a real subdomain and a mistyped host stay their own", () => {
  const pages = joinPages([A("https://www.e.org/a/1"), A("https://e.org/a/2"), A("https://e.org/b"), A("http://articleswww.e.org/x"), A("https://blog.e.org/p/1"), A("https://blog.e.org/p/2")], []);
  const ds = prepare(pages);
  assert.deepEqual(ds.hosts, [["e.org", 3], ["blog.e.org", 2], ["articleswww.e.org", 1]]);
  assert.equal(ds.hoist, null, "3 of 6 is no host to hoist");
});

await t("stored: pages only, sorted and chunked, index last, older tags removed; read whole once per instance", async () => {
  const st = memStore();
  const N = 25_000;
  const lines = [];
  for (let i = 0; i < N; i++) lines.push(JSON.stringify(A(`https://e.org/s${i % 50}/d${Math.floor(i / 50) % 2}/p${i}`)));
  lines.push(JSON.stringify(A("https://blog.e.org/flat")));
  await st.write("corpora/e.org/archive/R1/urls.jsonl.gz", gzipSync(lines.join("\n") + "\n"));
  await st.write("corpora/e.org/v2/manifest.jsonl.gz", gzipSync(JSON.stringify({ ...M("https://e.org/s3/d0/p3", "2026-10-01T00:00:00Z", 700), tokensEst: 900, source: "cc" }) + "\n"));
  await st.write("corpora/e.org/map/R0-v1-m2/index.json", "{}");
  await st.write("corpora/e.org/map/R0-v1-m2/nodes/00000.jsonl.gz", "x");
  const rec = { archive: { runId: "R1", listedAt: "2026-11-18T00:00:00.000Z" }, corpus: { version: 2, builtAt: "2026-11-18T01:00:00.000Z" } };
  assert.equal(mapTag(rec), "R1-v2-m4");
  const t0 = Date.now();
  const built = await buildMap(st, "e.org", rec);
  const buildMs = Date.now() - t0;
  assert.equal(built.v, 3);
  assert.equal(built.pages, N + 1);
  assert.deepEqual(built.hosts, [["e.org", N], ["blog.e.org", 1]]);
  const files = [...st.m.keys()].filter((k) => k.startsWith(`corpora/e.org/map/${built.tag}/`));
  assert.deepEqual(files.filter((k) => !k.includes("/pages/")), [`corpora/e.org/map/${built.tag}/index.json`], "no node chunks any more");
  assert.equal(files.filter((k) => k.includes("/pages/")).length, Math.ceil((N + 1) / PAGE_CHUNK));
  assert.equal([...st.m.keys()].some((k) => k.includes("R0-v1-m2")), false, "an older aggregate is removed");
  st.reads.length = 0;
  const { engine, ix } = await facetEngine(st, "e.org", rec);
  assert.equal(ix.tag, built.tag);
  assert.deepEqual(st.reads.filter((p) => p.includes("/pages/")).length, Math.ceil((N + 1) / PAGE_CHUNK), "every chunk once");
  assert.ok(!st.reads.some((p) => p.endsWith("index.json")), "the index is cached from the build");
  const a = engine.query([{ kind: "url", depth: 1 }], "tokens", []);
  assert.equal(a.totals.value, 900);
  st.reads.length = 0;
  await facetEngine(st, "e.org", rec);
  assert.deepEqual(st.reads, [], "a second question reads nothing");
  const none = await domainFacetsAnswer(memStore(), "e.org", {}, {});
  assert.deepEqual([none.denominator, none.totals.files], ["none", 0]);
  const bytes = (pre) => [...st.m].filter(([k]) => k.startsWith(pre)).reduce((s, [, v]) => s + v.length, 0);
  console.log(`     ${N + 1} URLs: pages built in ${buildMs} ms; index ${bytes(`corpora/e.org/map/${built.tag}/index.json`)} B, pages ${bytes(`corpora/e.org/map/${built.tag}/pages/`)} B gz`);
});

await t("no listing: the pages from the corpus alone, and the answer says the denominator is none", async () => {
  const st = memStore();
  await st.write("corpora/e.org/v1/manifest.jsonl.gz", gzipSync([M("https://e.org/a/1"), M("https://e.org/a/2"), M("https://e.org/b")].map((m) => JSON.stringify(m)).join("\n")));
  const r = await domainFacetsAnswer(st, "e.org", { corpus: { version: 1, builtAt: "2026-11-18T01:00:00.000Z" } }, { path: [{ kind: "url", depth: 1 }] });
  assert.equal(r.denominator, "none");
  assert.deepEqual([r.totals.files, r.totals.cloned, r.totals.listed], [3, 3, 0]);
  assert.equal(r.asOf.listedAt, null);
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall domain map tests pass");
