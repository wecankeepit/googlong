// Step 2c: the listing uses corpusMerge (PLAN.md). Run from listing.test.mjs, as filetypes.cases.mjs
// is, because functions/package.json is left alone; this file exits non-zero on any failure.
//
// The must-nots first: a held run asks for no merge and writes nothing; a merge that never reports
// leaves every part and a resumable run that says so; a run started before this change resumes.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {
  finishDecision, mergeWait, publishFromIndex, reopenHeld, listingField, nextPhase, copyParts, freshWayback, freshSitemap,
  MERGE_WAIT_MS, MERGE_POLL_S, LIST_CAP_DEFAULT, CC_ROW_BOUND, URLS_JSONL_MAX,
} from "../lib/listing.js";
import { tooLargeForMap, domainFacetsAnswer, buildMap } from "../lib/domainMap.js";
import { tooLargeNote } from "../lib/clone.js";
import { memStore } from "./memstore.mjs";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack.split("\n").slice(0, 3).join("\n     ")}`);
  }
}

const DOMAIN = "paulgraham.com";
const RUN = "20261125-abcdef01";
const runDir = `runs/${DOMAIN}/list-${RUN}`;
const archiveDir = `corpora/${DOMAIN}/archive/${RUN}`;
const run = (o = {}) => ({
  runId: RUN, domain: DOMAIN, cap: LIST_CAP_DEFAULT, phase: "finishing", crawls: ["CC-2", "CC-1"], crawlCursor: 2, blockCursor: 0,
  ccParts: 2, ccListed: 9_000, ccCapped: false,
  wb: { ...freshWayback(), state: "complete", rows: 4_501, kept: 4_501, requests: 1 }, wbParts: 1,
  sm: { ...freshSitemap(), state: "complete", files: 1, urls: 10 }, smParts: 1,
  cancel: false, leaseId: null, leaseUntil: 0, startedAt: 0, updatedAt: 0, by: "test", ...o,
});
const prevArchive = (o = {}) => ({ listedAt: "2026-11-24T00:00:00Z", wayback: { state: "complete" }, sitemap: { state: "complete" }, ...o });
async function withParts() {
  const st = memStore();
  for (const [kind, n] of [["cc", 2], ["wb", 1], ["sm", 1]]) {
    for (let i = 0; i < n; i++) await st.write(`${runDir}/${kind}/${String(i).padStart(5, "0")}.jsonl.gz`, Buffer.from(`${kind}${i}`));
  }
  return st;
}
const keys = async (st, prefix = "") => (await st.list(prefix)).sort();

// ---------- must-not: the hold ----------

await t("a held run asks for no merge and returns before anything could be written", async () => {
  let asked = 0;
  const r = run({ wb: { ...freshWayback(), state: "failed", rows: 10, kept: 10, requests: 3, note: "the Archive answered 503" } });
  const d = await finishDecision(r, prevArchive(), async () => void asked++);
  assert.equal(d.patch.phase, "held");
  assert.match(d.patch.held, /kept the earlier listing of 2026-11-24/);
  assert.equal(asked, 0, "no merge asked for, so nothing is written under corpora/");
  assert.equal(d.result, "done");
  // The control: the same run when the earlier listing was no better asks for the merge, once.
  const calls = [];
  const go = await finishDecision(r, prevArchive({ wayback: { state: "failed" } }), async (...a) => void calls.push(a), 1_000);
  assert.deepEqual(calls, [[DOMAIN, RUN, LIST_CAP_DEFAULT]]);
  assert.deepEqual(go.patch, { phase: "merging", mergeEnqueuedAt: 1_000 });
  assert.deepEqual(go.result, { waitSeconds: MERGE_POLL_S });
});

await t("a first listing (nothing to hold against) asks for the merge with the run's cap of files", async () => {
  const calls = [];
  await finishDecision(run({ cap: 4_600_000 }), null, async (...a) => void calls.push(a));
  assert.deepEqual(calls, [[DOMAIN, RUN, 4_600_000]]);
});

// ---------- must-not: a merge that fails or never reports ----------

await t("a merge that never reports: the run waits, then is held with every part, and says so", async () => {
  const st = await withParts();
  const before = await keys(st);
  const t0 = 10_000_000;
  const waiting = await mergeWait(st, run({ phase: "merging", mergeEnqueuedAt: t0 }), t0 + 60_000);
  assert.deepEqual(waiting, { waitSeconds: MERGE_POLL_S });
  const stalled = await mergeWait(st, run({ phase: "merging", mergeEnqueuedAt: t0 }), t0 + MERGE_WAIT_MS + 1);
  assert.match(stalled.stalled, /has not written its index; the walked parts are kept; resume to merge them again/);
  assert.deepEqual(await keys(st), before, "every part is still there");
  // Held for it, the resume asks for the merge again and walks nothing again.
  const held = { ...run({ phase: "held", held: stalled.stalled, mergeStalled: true, mergeEnqueuedAt: t0 }) };
  assert.equal(listingField(held).state, "held");
  assert.equal(listingField(held).held, stalled.stalled);
  const again = reopenHeld(held, prevArchive());
  assert.equal(again.phase, "finishing");
  assert.equal(again.mergeStalled, undefined);
  assert.equal(again.mergeEnqueuedAt, undefined);
  assert.equal(again.ccParts, 2, "the walk is not repeated");
});

await t("failList, a refused walk and a publish remove nothing; only a new listing over a held one, or a cancel, removes a working folder", () => {
  const LIST = readFileSync(new URL("../src/listing.ts", import.meta.url), "utf8");
  const fail = LIST.slice(LIST.indexOf("export async function failList"), LIST.indexOf("// ---------- the merge, in the corpus codebase"));
  assert.equal(/removePrefix\(/.test(fail), false, "failList deletes nothing");
  const refused = LIST.slice(LIST.indexOf("err.status === 403 && run.phase === \"cc\""), LIST.indexOf("await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0, error: message });"));
  assert.equal(/removePrefix\(/.test(refused), false, "a refused walk deletes nothing");
  const merging = LIST.slice(LIST.indexOf('if (run.phase === "merging") {'), LIST.indexOf('return "idle";\n  } catch (err) {'));
  const stalledBranch = merging.slice(merging.indexOf('if ("stalled" in w)'), merging.indexOf("const meta = await publishFromIndex"));
  assert.equal(/removePrefix\(/.test(stalledBranch), false, "a stalled merge deletes nothing");
  // A publish removes nothing: every published listing is kept, and every run's parts (2026-12-03).
  assert.equal(/removePrefix\(|\.remove\(/.test(merging), false, "a publish deletes nothing");
  assert.match(merging, /save\(run, leaseId, \{ phase: "done" \}, \{ archive: meta \}, meta\.urls\)/, "and the slice does hold the publish");
});

// ---------- the merge's index, read and published ----------

const index = (o = {}) => ({
  artifact: 1, domain: DOMAIN, runId: RUN, rows: 880, urls: "urls.jsonl.gz",
  counts: { bySource: { cc: 10, wayback: 30, both: 838, sitemapOnly: 2, inCc: 848, inWayback: 868, inSitemap: 12, distinct: 880, pages: 838 }, capped: false, cap: LIST_CAP_DEFAULT, variants: 3, waybackReplay: 860 },
  ...o,
});

await t("the run publishes only its own merge's index", async () => {
  const st = await withParts();
  await st.write(`${archiveDir}/index.json`, JSON.stringify(index({ runId: "20261125-other000" })));
  assert.ok("waitSeconds" in (await mergeWait(st, run({ phase: "merging", mergeEnqueuedAt: 0 }), 1)), "another run's index is not this run's");
  await st.write(`${archiveDir}/index.json`, JSON.stringify(index()));
  const got = await mergeWait(st, run({ phase: "merging", mergeEnqueuedAt: 0 }), 1);
  assert.equal(got.index.rows, 880);
});

await t("publishing from the index: meta.json from its counts and the run's stages, its parts named, the URL list said", async () => {
  const st = await withParts();
  const meta = await publishFromIndex(st, run(), index(), "2026-11-25T12:00:00Z");
  assert.equal(meta.urls, 880);
  assert.deepEqual(meta.bySource, index().counts.bySource);
  assert.equal(meta.source, "cc+wayback+sitemap");
  assert.equal(meta.variants, 3);
  assert.equal(meta.waybackReplay, 860);
  assert.equal(meta.capped, false);
  assert.equal(meta.urlsFile, true);
  assert.deepEqual(meta.parts, { dir: runDir, cc: 2, wb: 1, sm: 1 });
  assert.equal(meta.path, `gs://domain-corpora-000000000000/${archiveDir}/`);
  assert.deepEqual(JSON.parse((await st.read(`${archiveDir}/meta.json`)).toString()), meta);
  assert.equal(await st.read(`${archiveDir}/wayback.json`), null, "no split, no wayback.json");
  const big = await publishFromIndex(st, run({ wb: { ...freshWayback(), state: "complete", shards: { walked: 31, complete: 31, failed: 0, split: 1, dropped: 0 } } }), index({ rows: 4_707_604, urls: null, counts: { ...index().counts, capped: true } }));
  assert.equal(big.urlsFile, false);
  assert.equal(big.capped, true);
  assert.ok(await st.read(`${archiveDir}/wayback.json`), "a split stage's checkpoint is kept for a resume");
});

await t("a resume copies a merged listing's parts, numbered from 0", async () => {
  const st = await withParts();
  const n = await copyParts(st, runDir, `runs/${DOMAIN}/list-next`, "cc", 2);
  assert.equal(n, 2);
  assert.equal((await st.read(`runs/${DOMAIN}/list-next/cc/00001.jsonl.gz`)).toString(), "cc1");
});

// ---------- must-not: a run started before this change ----------

await t("a run started before this change resumes: its fields read, its phase goes on, its finish asks for the merge", async () => {
  // As stored on 2026-11-24: no merge fields, ccListed a count of distinct pages, parts de-duplicated.
  const old = run({ phase: "cc", ccListed: 1_234, ccParts: 3 });
  delete old.mergeEnqueuedAt;
  const f = listingField(old);
  assert.equal(f.state, "running");
  assert.equal(f.stage, "cc");
  assert.equal(f.listed, 1_234);
  assert.equal(nextPhase(old, "sitemap"), "finishing");
  // The walk carries on from its rows-so-far (its old count), with no earlier part read: the source
  // guard in listing.test.mjs pins that the cc phase calls ccStep with rowsBefore and no readParts.
  const LIST = readFileSync(new URL("../src/listing.ts", import.meta.url), "utf8");
  const cc = LIST.slice(LIST.indexOf('if (run.phase === "cc") {'), LIST.indexOf('if (run.phase === "wayback") {'));
  assert.match(cc, /ccStep\(\{ domain, crawls: run\.crawls, cursor: run, rowsBefore: run\.ccListed, bound: CC_ROW_BOUND/);
  assert.equal(/readParts|readJsonl/.test(cc), false, "no earlier part is read");
  assert.ok(CC_ROW_BOUND >= 100_000_000);
  // An old run that had reached its finish asks for the merge like a new one.
  const calls = [];
  await finishDecision(run({ phase: "finishing" }), null, async (...a) => void calls.push(a));
  assert.equal(calls.length, 1);
  // An old held run (held by a worse stage, no mergeStalled) reopens as it always did.
  const heldOld = run({ phase: "held", held: "kept the earlier listing", wb: { ...freshWayback(), state: "failed", rows: 10, kept: 10, requests: 1, resume: "K" } });
  const re = reopenHeld(heldOld, prevArchive());
  assert.equal(re.phase, "wayback");
  // The page is told "finishing" (whose words are "merging the sources") while the merge runs.
  assert.equal(listingField(run({ phase: "merging" })).stage, "finishing");
  assert.equal(listingField(run({ phase: "merging" })).state, "running");
});

// ---------- the readers of urls.jsonl.gz past 500,000 files ----------

await t("past 500,000 files this map sends the reader to corpusFacets, and the cloner's Wayback plan says the listing is too large for it", async () => {
  assert.equal(URLS_JSONL_MAX, 500_000);
  const rec = { archive: { runId: RUN, listedAt: "2026-11-25", urls: 4_707_604, urlsFile: false } };
  assert.match(tooLargeForMap(rec), /4,707,604 files, more than this map reads \(500,000\); its map is answered by corpusFacets/);
  assert.equal(tooLargeForMap({ archive: { runId: RUN, listedAt: "x" } }), null, "a listing from before has its URL list");
  assert.equal(tooLargeForMap({ archive: { runId: RUN, listedAt: "x", urlsFile: true } }), null);
  const st = memStore();
  const r = await domainFacetsAnswer(st, DOMAIN, rec, {});
  assert.match(r.refused, /its map is answered by corpusFacets/);
  await assert.rejects(buildMap(st, DOMAIN, rec), /its map is answered by corpusFacets/);
  assert.deepEqual(await keys(st), [], "nothing built from nothing");
  assert.match(tooLargeNote(4_707_604), /4,707,604 files, more than the URL list the cloner plans its Wayback pages from \(500,000\); this run cloned from Common Crawl only/);
});

if (failures > 0) {
  console.error(`\n${failures} failing in mergewire.cases.mjs`);
  process.exit(1);
}
