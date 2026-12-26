// The tree's feeder for a large listing (merge/treeFeed.ts) against the in-memory one
// (text/treeBuild.ts): on listings small enough for both, the two builds are the same objects, byte
// for byte. No Firebase, no network.
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMerge } from "../lib/merge/merge.js";
import { dirStore } from "../lib/merge/store.js";
import { objectStoreOf } from "../lib/clone/store.js";
import { feedTree } from "../lib/merge/treeFeed.js";
import { buildTree } from "../lib/text/treeBuild.js";
import { readLeaves, readNode } from "../lib/text/tree.js";
import { writePart as cWritePart, publishParts } from "../lib/vendor/publish.js";
import { genListing } from "../scripts/listing-gen.mjs";
import { handFixture } from "./fixtures.mjs";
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
const D = "e.gov";
const DIR = `corpora/${D}/archive/l1/`;
const NOW = new Date("2026-02-03T04:05:06Z");
const words = (s, n = 30) => Array.from({ length: n }, (_, i) => `w${s}z${i}`).join(" ");
const doc = (url, capturedAt, s, source = "cc") => ({ source, url, title: `t${s}`, text: words(s), capturedAt, crawl: source === "cc" ? "CC-MAIN-2024-10" : "", words: 30 });

async function listing(make, name) {
  const dir = mkdtempSync(join(tmpdir(), `treefeed-${name}-`));
  await make(join(dir, "parts"));
  const st = dirStore(dir);
  await runMerge(st, { input: "parts/", output: DIR, domain: D, runId: "l1", threads: 2, memoryGb: 2 });
  return { dir, st };
}
async function corpus(parts) {
  const st = memStore();
  let v = null;
  for (const [k, docs] of parts.entries()) {
    await cWritePart(st, { domain: D, part: `p${k}`, docs });
    v = (await publishParts(st, { domain: D, previous: v, part: `p${k}`, capped: false, scope: [], collect: false })).version;
  }
  return { st, version: v };
}
/** Both builds of one listing and version; returns the two stores' tree objects. */
async function both(f, cst, version) {
  const lst = objectStoreOf(f.st);
  const a = memStore();
  const small = await buildTree({ store: { read: async (p) => (await cst.read(p)) ?? (await lst.read(p)), write: a.write }, domain: D, version, listingRun: "l1", now: NOW });
  const b = memStore();
  const large = await feedTree({ store: f.st, corpus: cst, out: b, domain: D, listing: "l1", version, now: NOW });
  return { a, b, small, large };
}
function same(a, b) {
  assert.deepEqual([...a.m.keys()].sort(), [...b.m.keys()].sort());
  for (const [k, v] of a.m) assert.ok(v.equals(b.m.get(k)), `${k} differs`);
}

await t("the hand listing with every case of the join: the feeder's tree is the in-memory tree, object for object", async () => {
  const f = await listing(handFixture, "hand");
  const { st, version } = await corpus([
    [
      doc("https://e.gov/many", "2024-05-02T00:00:00Z", 1),
      doc("https://e.gov/https?x=1", "2024-02-01T00:00:00Z", 2),
      doc("https://e.gov/old?b=2", "2024-03-01T00:00:00Z", 3),
      doc("https://e.gov/tie", "2024-06-20T00:00:00Z", 6, "wayback"),
      doc("https://e.gov/brand-new", "2023-01-01T00:00:00Z", 12, "wayback"),
      doc("https://e.gov/brand-new/", "2023-01-01T00:00:00Z", 13),
      doc("https://e.gov/brand-new/under", "2023-02-01T00:00:00Z", 14),
    ],
  ]);
  const { a, b, small, large } = await both(f, st, version);
  assert.ok(small.root.n > 5 && small.root.c === 7, JSON.stringify(small.root));
  assert.deepEqual(large.index, small);
  same(a, b);
  // /brand-new and /brand-new/ are one place and two addresses: both are files of the directory, in a fixed order.
  const dir = await readNode(b, large.index, ["e.gov", "brand-new"].join("\u0000"));
  assert.deepEqual((await readLeaves(b, large.index, dir, 0, dir.f)).map((x) => x[0]), ["https://e.gov/brand-new", "https://e.gov/brand-new/", "https://e.gov/brand-new/under"]);
});

await t("a generated listing of thousands of files on many hosts, a third cloned, with variants and unlisted pages: the same objects; the feeder's counts are the listing's and the version's", async () => {
  const f = await listing((d) => genListing(d, { scale: 0.002 }), "gen");
  const lines = (await objectStoreOf(f.st).read(`${DIR}urls.jsonl.gz`)) ?? null;
  assert.ok(lines);
  const { gunzipSync } = await import("node:zlib");
  const urls = gunzipSync(lines).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).url);
  const docs = [];
  urls.forEach((u, i) => {
    if (i % 3 === 0) docs.push(doc(u, `202${i % 5}-0${1 + (i % 9)}-01T00:00:00Z`, i, i % 2 ? "cc" : "wayback"));
    if (i % 11 === 0) docs.push(doc(`${u}${u.includes("?") ? "&" : "?"}cj=${i}`, `202${(i + 1) % 5}-0${1 + (i % 7)}-01T00:00:00Z`, 100_000 + i));
  });
  for (let k = 0; k < 40; k++) docs.push(doc(`https://fda.gov/unlisted/k${k}${k % 4 === 0 ? "?x=1" : ""}`, "2025-01-01T00:00:00Z", 200_000 + k));
  const { st, version } = await corpus([docs.slice(0, Math.floor(docs.length / 2)), docs.slice(Math.floor(docs.length / 2))]);
  const { a, b, small, large } = await both(f, st, version);
  assert.equal(large.listed, urls.length);
  assert.equal(large.rows, docs.length);
  assert.ok(urls.length > 3_000 && small.root.c > 1_000 && small.nodes > 50, `${urls.length} ${small.root.c} ${small.nodes}`);
  assert.equal(small.root.l, urls.length);
  assert.equal(small.root.c, docs.length, "every address the version holds is its own entry");
  assert.deepEqual(large.index, small);
  same(a, b);
});

await t("the task's plan: only a public domain with a version; files go through the feeder, a URL list through memory; the task is not exported", async () => {
  const { treePlan, treeTaskId } = await import("../lib/corpusTree.js");
  const rec = (o) => ({ public: { text: "full" }, corpus: { version: 3 }, archive: { runId: "l1" }, ...o });
  assert.deepEqual(treePlan(rec({}), true), { how: "feed", listing: "l1", version: 3 });
  assert.deepEqual(treePlan(rec({}), false), { how: "memory", listing: "l1", version: 3 });
  assert.deepEqual(treePlan(rec({ archive: undefined }), false), { how: "memory", listing: null, version: 3 });
  assert.equal(treePlan(rec({ public: undefined }), true).how, "none");
  assert.equal(treePlan(rec({ public: { text: "yes" } }), true).how, "none");
  assert.equal(treePlan(rec({ corpus: {} }), true).how, "none");
  assert.equal(treePlan(undefined, true).how, "none");
  assert.equal(treeTaskId("fda.gov", 0), "tree-fda-gov-0");
  const { readFileSync } = await import("node:fs");
  const idx = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(idx, /corpusTree/, "the tree's task waits with the pages it serves");
});

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("treeFeed: all ok");
