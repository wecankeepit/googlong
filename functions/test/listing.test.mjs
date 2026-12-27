// The denominator (functions/src/listing.ts) and the cloner's scoped, accumulating runs
// (functions/src/clone.ts): offline, with an injected index source, an injected fetch and a store in memory.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { CLONE_MAX_CRAWLS, planFromCdx, walkListing, publishVersion, heldCaptures, pageIdentity, docId, canonicalUrl as canonicalUrlOf } from "../lib/clone.js";
import { surtRange, ArchiveError, crawlIds } from "../lib/domains.js";
import { inScope } from "../lib/scope.js";
import {
  SeenSink, ccStep, ccRetryStep, retryPlan, CC_RETRY_WAIT_S, commonCrawlSummary, freshWayback, mergeSources, parseWaybackJson, waybackQuery, waybackRows, waybackStep, writeArchive, readArchive, readSourceRows, nextPhase, stagesToResume, WAYBACK_LIMIT, WAYBACK_MAX_ERRORS,
  WAYBACK_MAX_429, WAYBACK_TIMEOUT_MS, restoreWayback, reopenWayback, apexShard, childrenOf, holdReason, reopenHeld, listingField, freshSitemap,
} from "../lib/listing.js";
import { memStore } from "./memstore.mjs";

import { leaseCases } from "./lease.cases.mjs";
import { wbJobCases } from "./wbjob.cases.mjs";
import { hangupCases } from "./hangup.cases.mjs";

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
const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const cdx = (key, ts, j) => `${key} ${ts} ${JSON.stringify(j)}`;
const rec = (url, o = {}) => ({ url, status: "200", mime: "text/html", "mime-detected": "text/html", filename: "crawl-data/x.warc.gz", offset: "100", length: "2000", ...o });
const surt = (path) => `gov,fda)${path}`;
const line = (path, ts = "20261010000000") => cdx(surt(path), ts, rec(`https://www.fda.gov${path}`));

// ---------- the scoped listing ----------

await t("a scoped listing takes only in-scope URLs; /drugstore/ against /drugs/ follows inScope", () => {
  const scope = { prefixes: ["/drugs/"] };
  const plan = new Map();
  planFromCdx([line("/drugs/a"), line("/drugstore/b"), line("/drugs"), line("/food/c"), line("/drugs/news/d")].join("\n"), surtRange("fda.gov"), "CC-MAIN-2026-43", plan, 100, { scope });
  const urls = [...plan.values()].map((e) => e.url);
  for (const u of ["https://www.fda.gov/drugs/a", "https://www.fda.gov/drugstore/b", "https://www.fda.gov/drugs", "https://www.fda.gov/food/c", "https://www.fda.gov/drugs/news/d"]) {
    assert.equal(urls.includes(u), inScope(u, scope), `${u} follows inScope`);
  }
  assert.deepEqual(urls, ["https://www.fda.gov/drugs/a", "https://www.fda.gov/drugs/news/d"]);
  // The control: a prefix without the slash does take /drugstore/, because inScope says so.
  const loose = new Map();
  planFromCdx([line("/drugs/a"), line("/drugstore/b")].join("\n"), surtRange("fda.gov"), "c", loose, 100, { scope: { prefixes: ["/drugs"] } });
  assert.equal(loose.size, 2);
  assert.equal(inScope("https://www.fda.gov/drugstore/b", { prefixes: ["/drugs"] }), true);
});

await t("a held page is listed again only for a newer capture, so the cap buys pages the corpus lacks", () => {
  const held = new Map([[pageIdentity("https://fda.gov/drugs/a"), "2026-10-10T00:00:00Z"], [pageIdentity("https://fda.gov/drugs/b"), "2026-01-01T00:00:00Z"]]);
  const plan = new Map();
  planFromCdx([line("/drugs/a", "20261010000000"), line("/drugs/b", "20261010000000"), line("/drugs/c")].join("\n"), surtRange("fda.gov"), "c", plan, 2, { held });
  assert.deepEqual([...plan.values()].map((e) => e.url), ["https://www.fda.gov/drugs/b", "https://www.fda.gov/drugs/c"], "a (same capture held) skipped and not counted against the cap");
});

await t("the walk is the cloner's own, resumable from a cursor; the listing's sink remembers nothing and writes every capture row", async () => {
  const blocks = { "CC-2": ["b0", "b1"], "CC-1": ["b0"] };
  const text = {
    "CC-2/b0": [line("/a"), line("/b")].join("\n"),
    "CC-2/b1": [line("/c"), line("/a?utm_source=x")].join("\n"),
    "CC-1/b0": [line("/a", "20250101000000"), line("/d", "20250101000000")].join("\n"),
  };
  const reads = [];
  const source = {
    slice: async (crawl) => ({ blocks: blocks[crawl].map((k) => ({ key: k, file: k, offset: 0, length: 1 })) }),
    block: async (crawl, b) => (reads.push(`${crawl}/${b.file}`), text[`${crawl}/${b.file}`]),
  };
  // Batch one stops after the first block (the row bound is the stop here: a budget is wall-clock).
  const one = await ccStep({ domain: "fda.gov", crawls: ["CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 2, budgetMs: 60_000, source });
  assert.deepEqual(one.rows.map((r) => r[1]), ["https://www.fda.gov/a", "https://www.fda.gov/b"]);
  assert.deepEqual(one.cursor, { crawlCursor: 0, blockCursor: 1 });
  assert.equal(one.capped, true);
  assert.equal(one.read, 2);
  // Batch two knows only how many rows came before: no seen-set, no earlier part read.
  const two = await ccStep({ domain: "fda.gov", crawls: ["CC-2", "CC-1"], cursor: one.cursor, rowsBefore: one.read, bound: 100, budgetMs: 60_000, source });
  assert.deepEqual(
    two.rows.map((r) => [r[0], r[2], r[3]]),
    [["fda.gov/c", "2026-10", "CC-2"], ["fda.gov/a", "2026-10", "CC-2"], ["fda.gov/a", "2025-01", "CC-1"], ["fda.gov/d", "2025-01", "CC-1"]],
    "the tracking variant and the older capture of /a are written too: the merge keeps the newest and counts them"
  );
  assert.equal(two.read, 6, "rows read, across batches");
  assert.equal(two.walked, true);
  assert.deepEqual(reads, ["CC-2/b0", "CC-2/b1", "CC-1/b0"], "every block read once");
  assert.equal(new SeenSink().size, 0);
});

// ---------- every crawl, unreadable crawls, 2xx ----------

/** A fixture index: per crawl, its blocks' texts, or an Error to throw from the slice or a block. */
function fixtureSource(crawls) {
  const reads = [];
  const failures = {};
  return {
    reads,
    source: {
      slice: async (crawl) => {
        const c = crawls[crawl];
        if (c instanceof Error) throw c;
        return { blocks: c.map((_, i) => ({ key: String(i), file: String(i), offset: 0, length: 1 })) };
      },
      block: async (crawl, b) => {
        const x = crawls[crawl][Number(b.file)];
        reads.push(`${crawl}/${b.file}`);
        if (typeof x === "function") return x((failures[`${crawl}/${b.file}`] = (failures[`${crawl}/${b.file}`] ?? 0) + 1));
        if (x instanceof Error) throw x;
        return x;
      },
    },
  };
}

await t("the listing walks every crawl it is given, the oldest included — not the newest 16", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `CC-MAIN-20${String(26 - i).padStart(2, "0")}-01`);
  const crawls = Object.fromEntries(ids.map((id, i) => [id, [line(`/p${i}`, `20${String(26 - i).padStart(2, "0")}0101000000`)]]));
  const { source } = fixtureSource(crawls);
  const s = await ccStep({ domain: "fda.gov", crawls: ids, cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 1000, budgetMs: 60_000, source });
  assert.equal(s.walked, true);
  assert.equal(s.rows.length, 20);
  assert.equal(s.rows.at(-1)[3], ids[19], "a page only the 20th-newest crawl holds is listed");
  // The cloner's crawl list is still the newest 16 (CLONE_MAX_CRAWLS), and the listing's set adds the year-named collections.
  assert.equal(CLONE_MAX_CRAWLS, 16);
  const collinfo = ["CC-MAIN-2026-47", "CC-MAIN-2013-20", "CC-MAIN-2012", "CC-MAIN-2009-2010", "CC-MAIN-2008-2009", "CC-MAIN-2026-43", "not-a-crawl"].map((id) => ({ id }));
  assert.deepEqual(crawlIds(collinfo, { every: true }), ["CC-MAIN-2026-47", "CC-MAIN-2026-43", "CC-MAIN-2013-20", "CC-MAIN-2012", "CC-MAIN-2009-2010", "CC-MAIN-2008-2009"], "every CC-MAIN collection, newest first");
  assert.deepEqual(crawlIds(collinfo), ["CC-MAIN-2026-47", "CC-MAIN-2026-43", "CC-MAIN-2013-20"], "the cloner's set: week-numbered crawls only");
});

await t("a crawl whose index cannot be read is skipped and named; the crawls either side are still read", async () => {
  const gz = new Error("incorrect header check");
  const { source, reads } = fixtureSource({
    "CC-3": [line("/new")],
    "CC-2": new ArchiveError("data.commoncrawl.org answered 404", 404),
    "CC-1b": [line("/half", "20240101000000"), gz],
    "CC-1": [line("/old", "20230101000000")],
  });
  const s = await ccStep({ domain: "fda.gov", crawls: ["CC-3", "CC-2", "CC-1b", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 1000, budgetMs: 60_000, source });
  assert.equal(s.walked, true, "the listing went on past both");
  assert.deepEqual(s.rows.map((r) => [r[1], r[3]]), [["https://www.fda.gov/new", "CC-3"], ["https://www.fda.gov/half", "CC-1b"], ["https://www.fda.gov/old", "CC-1"]], "the readable crawls on either side, and the block read before the failure");
  assert.deepEqual(s.skipped.map((x) => x.crawl), ["CC-2", "CC-1b"]);
  assert.match(s.skipped[0].reason, /answered 404/);
  assert.match(s.skipped[1].reason, /incorrect header check \(after 1 of 2 index blocks\)/);
  assert.deepEqual(reads, ["CC-3/0", "CC-1b/0", "CC-1b/1", "CC-1/0"]);
  // The record names them.
  const cc = commonCrawlSummary(4, 4, s.skipped);
  assert.deepEqual([cc.crawls, cc.read], [4, 2]);
  assert.match(cc.note, /^2 of the 4 crawls Common Crawl names could not be read or used and were skipped: CC-2 \(/);
  assert.equal(commonCrawlSummary(4, 4, []).note, null, "nothing skipped, nothing said");
  // A dropped connection is tried once more before the crawl is given up (control: it is read).
  const blip = fixtureSource({ "CC-1": [(n) => { if (n === 1) throw new ArchiveError("data.commoncrawl.org: fetch failed (ECONNRESET)", null); return line("/x"); }] });
  const b = await ccStep({ domain: "fda.gov", crawls: ["CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 10, budgetMs: 60_000, source: blip.source });
  assert.deepEqual([b.rows.length, b.skipped.length], [1, 0]);
  const twice = fixtureSource({ "CC-2": [() => { throw new ArchiveError("data.commoncrawl.org answered 500", 500); }], "CC-1": [line("/y")] });
  const w = await ccStep({ domain: "fda.gov", crawls: ["CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 10, budgetMs: 60_000, source: twice.source });
  assert.deepEqual([w.rows.length, w.skipped.map((x) => x.crawl), twice.reads.length], [1, ["CC-2"], 3]);
});

// ---------- a crawl skipped for a passing reason is read again (S6) ----------

await t("must-not: a crawl that 503s past its immediate retries and then answers is listed whole, each capture once", async () => {
  // CC-2's second block answers 503 to the walk (twice: readOrRetry's own second try too), then answers.
  const crawls = () => ({
    "CC-3": [line("/a")],
    "CC-2": [line("/b", "20250101000000"), (n) => { if (n <= 2) throw new ArchiveError("data.commoncrawl.org answered 503", 503); return [line("/c", "20250101000000"), line("/d", "20250101000000")].join("\n"); }, line("/e", "20250101000000")],
    "CC-1": [line("/f", "20240101000000")],
  });
  const clean = fixtureSource({ ...crawls(), "CC-2": [line("/b", "20250101000000"), [line("/c", "20250101000000"), line("/d", "20250101000000")].join("\n"), line("/e", "20250101000000")] });
  const want = await ccStep({ domain: "fda.gov", crawls: ["CC-3", "CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 1000, budgetMs: 60_000, source: clean.source });
  const fx = fixtureSource(crawls());
  const s = await ccStep({ domain: "fda.gov", crawls: ["CC-3", "CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 1000, budgetMs: 60_000, source: fx.source });
  assert.deepEqual(s.skipped.map((k) => [k.crawl, k.transient, k.from]), [["CC-2", true, 1]], "skipped for a passing reason, at the block that failed");
  const plan = retryPlan(s.skipped);
  assert.deepEqual(plan.retry.map((r) => [r.crawl, r.from]), [["CC-2", 1]]);
  assert.deepEqual(plan.keep, []);
  const r = await ccRetryStep({ domain: "fda.gov", retry: plan.retry, rowsBefore: s.read, bound: 1000, budgetMs: 60_000, source: fx.source });
  assert.deepEqual([r.recovered, r.failed, r.retry], [["CC-2"], [], []]);
  const all = [...s.rows, ...r.rows].map((x) => JSON.stringify(x)).sort();
  assert.deepEqual(all, want.rows.map((x) => JSON.stringify(x)).sort(), "every capture of the clean walk, once each");
  assert.equal(new Set(all).size, all.length, "no capture twice: the block read before the failure is not read again");
  assert.deepEqual(fx.reads.filter((x) => x === "CC-2/0"), ["CC-2/0"], "block 0 read once in all");
  assert.equal(r.read, want.read);
  assert.ok(CC_RETRY_WAIT_S >= 60, "the second walk waits for the failure to pass");
});

await t("the run walks skipped crawls again once, after the wait, before the Wayback stage", () => {
  const LIST = readFileSync(new URL("../src/listing.ts", import.meta.url), "utf8");
  const cc = LIST.slice(LIST.indexOf('if (run.phase === "cc" && run.ccRetry?.length)'), LIST.indexOf('if (run.phase === "wayback")'));
  assert.match(cc, /const again = doneCc && !s\.full && !run\.ccRetried \? retryPlan\(/, "asked for once, at the end of the walk, unless the row bound stopped it");
  assert.match(cc, /ccRetry: again, ccRetryAt: Date\.now\(\) \+ CC_RETRY_WAIT_S \* 1000, ccRetried: true/);
  assert.match(cc, /return ok \? \{ waitSeconds: CC_RETRY_WAIT_S \} : "idle"/);
  assert.match(cc, /ccRetryStep\(\{ domain, retry: run\.ccRetry!, rowsBefore: run\.ccListed, bound: CC_ROW_BOUND/);
  // Both walks run under the Common Crawl lease both codebases share, and wait when it is held.
  assert.equal((cc.match(/withCcLease\(db as unknown as LeaseDb, `list:\$\{domain\}\/\$\{runId\}`/g) ?? []).length, 2);
  // The Wayback stage is seeded only once the second walk is done.
  assert.ok(cc.indexOf("const doneRetry") < cc.indexOf("seedWayback"), "the retry finishes before the Wayback stage begins");
});

await t("must-not: a crawl with no status field is not read again; one that fails again stays skipped and is named", async () => {
  const bare = (path) => cdx(surt(path), "20150227073032", { url: `http://www.fda.gov${path}`, digest: "X", length: "2712", offset: "1", filename: "crawl-data/x.warc.gz" });
  const fx = fixtureSource({
    "CC-2015": [bare("/b")],
    "CC-2": new ArchiveError("data.commoncrawl.org answered 503", 503),
    "CC-1b": [line("/half"), new Error("incorrect header check")],
  });
  const s = await ccStep({ domain: "fda.gov", crawls: ["CC-2015", "CC-2", "CC-1b"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 100, budgetMs: 60_000, source: fx.source });
  assert.deepEqual(s.skipped.map((k) => [k.crawl, !!k.transient]), [["CC-2015", false], ["CC-2", true], ["CC-1b", false]]);
  const plan = retryPlan(s.skipped);
  assert.deepEqual(plan.retry.map((r) => [r.crawl, r.from]), [["CC-2", 0]], "only the 503; a slice that failed is walked from its start");
  assert.deepEqual(plan.keep.map((k) => k.crawl), ["CC-2015", "CC-1b"]);
  const before = fx.reads.length;
  const r = await ccRetryStep({ domain: "fda.gov", retry: plan.retry, rowsBefore: s.read, bound: 100, budgetMs: 60_000, source: fx.source });
  assert.deepEqual([r.recovered, r.retry, r.rows.length], [[], [], 0]);
  assert.deepEqual(r.failed.map((k) => k.crawl), ["CC-2"]);
  assert.match(r.failed[0].reason, /answered 503.*read again after a wait, it failed again/);
  assert.deepEqual([r.failed[0].transient, r.failed[0].from], [true, 0], "failed twice: its place kept for a resume; this run reads it no third time (ccRetried)");
  assert.equal(fx.reads.length, before, "the 2015 crawl and the broken block were not asked for again");
});

await t("a crawl read whole whose lines carry no status or mime type is named, not passed off as a crawl without the site", async () => {
  // CC-MAIN-2015-06 and -11 index this way (measured on paulgraham.com, 2026-11-24).
  const bare = (path) => cdx(surt(path), "20150227073032", { url: `http://www.fda.gov${path}`, digest: "X", length: "2712", offset: "1", filename: "crawl-data/x.warc.gz" });
  const { source } = fixtureSource({ "CC-3": [line("/a")], "CC-2015": [[bare("/b"), bare("/c")].join("\n")], "CC-1": [line("/d", "20140101000000")] });
  const s = await ccStep({ domain: "fda.gov", crawls: ["CC-3", "CC-2015", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 100, budgetMs: 60_000, source });
  assert.deepEqual(s.skipped.map((x) => x.crawl), ["CC-2015"]);
  assert.match(s.skipped[0].reason, /no status or mime type for any of the domain's 2 lines/);
  assert.deepEqual(s.rows.map((r) => r[3]), ["CC-3", "CC-1"], "control: the crawls either side are listed");
  // Control: a crawl that simply does not hold the domain is not named.
  const empty = fixtureSource({ "CC-1": [line("/elsewhere").replace("gov,fda)", "org,other)")] });
  const e = await ccStep({ domain: "fda.gov", crawls: ["CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 100, budgetMs: 60_000, source: empty.source });
  assert.deepEqual([e.rows.length, e.skipped.length], [0, 0]);
});

await t("Common Crawl refusing (403) or slowing (429) this client is never skipped past; the cloner never skips", async () => {
  for (const status of [403, 429]) {
    const { source, reads } = fixtureSource({ "CC-2": new ArchiveError(`refused ${status}`, status), "CC-1": [line("/a")] });
    await assert.rejects(ccStep({ domain: "fda.gov", crawls: ["CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 10, budgetMs: 60_000, source }), new RegExp(`refused ${status}`));
    assert.deepEqual(reads, [], "no later crawl was asked for");
  }
  const { source } = fixtureSource({ "CC-2": new ArchiveError("answered 404", 404), "CC-1": [line("/a")] });
  await assert.rejects(walkListing({ domain: "fda.gov", crawls: ["CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, plan: new Map(), cap: 10, budgetMs: 60_000, source }), /answered 404/, "the cloner throws, and its queue retries");
  // Control: the same fixture with the skip read the next crawl.
  const ok = await walkListing({ domain: "fda.gov", crawls: ["CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, plan: new Map(), cap: 10, budgetMs: 60_000, source, skipUnreadable: true });
  assert.deepEqual([ok.walked, ok.skipped.length], [true, 1]);
});

await t("the listing keeps any 2xx HTML capture; the cloner keeps 200 only", async () => {
  const withStatus = (path, status) => cdx(surt(path), "20261010000000", rec(`https://www.fda.gov${path}`, { status }));
  const text = [withStatus("/ok", "200"), withStatus("/partial", "206"), withStatus("/nonauth", "203"), withStatus("/moved", "301"), withStatus("/gone", "404"), withStatus("/num", 200)].join("\n");
  const cloner = new Map();
  planFromCdx(text, surtRange("fda.gov"), "c", cloner, 100);
  assert.deepEqual([...cloner.values()].map((e) => e.url), ["https://www.fda.gov/ok", "https://www.fda.gov/num"]);
  const listing = new Map();
  planFromCdx(text, surtRange("fda.gov"), "c", listing, 100, { any2xx: true });
  assert.deepEqual([...listing.values()].map((e) => e.url), ["https://www.fda.gov/ok", "https://www.fda.gov/partial", "https://www.fda.gov/nonauth", "https://www.fda.gov/num"], "2xx kept, 3xx and 4xx not");
  const { source } = fixtureSource({ "CC-1": [text] });
  const s = await ccStep({ domain: "fda.gov", crawls: ["CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 100, budgetMs: 60_000, source });
  assert.equal(s.rows.length, 4, "the listing's step asks for 2xx");
});

// ---------- the Wayback stage ----------

const wbAnswer = (rows, resume) => JSON.stringify([["original", "timestamp", "statuscode", "mimetype"], ...rows, ...(resume ? [[], [resume]] : [])]);
// A real response: the stage reads an answer from its stream (`readCdxAnswer`), not from `text()`.
const okRes = (body) => new Response(body);

await t("the query (S14): matchType=domain, the plain index stream (no collapse, no sort), urlkey asked for, successful captures, 25,000 rows, the resumeKey", () => {
  const q = new URL(waybackQuery("thebanner.com", "K1"));
  assert.equal(q.origin + q.pathname, "https://web.archive.org/cdx/search/cdx");
  assert.equal(q.searchParams.get("url"), "thebanner.com");
  assert.equal(q.searchParams.get("matchType"), "domain");
  assert.equal(q.searchParams.has("collapse"), false, "a collapsed query made the Archive scan every capture: a 504 at 60 s for paulgraham.com");
  assert.equal(q.searchParams.has("sort"), false);
  assert.equal(q.searchParams.get("fl"), "urlkey,original,timestamp,statuscode,mimetype,length,digest", "urlkey is what makes two rows one URL");
  assert.equal(q.searchParams.get("filter"), "statuscode:2[0-9][0-9]");
  assert.equal(q.searchParams.get("limit"), String(WAYBACK_LIMIT));
  assert.equal(WAYBACK_LIMIT, 25_000);
  assert.equal(q.searchParams.get("showResumeKey"), "true");
  assert.equal(q.searchParams.get("resumeKey"), "K1");
  assert.equal(new URL(waybackQuery("thebanner.com", null)).searchParams.has("resumeKey"), false);
});

// Changed 2026-11-25 (PLAN, "Step 2a"): the listing keeps every file type; the cloner's plan still takes HTML only.
await t("every file type: pages, images, PDFs and a revisit are all listed, each with its type", () => {
  const { rows } = parseWaybackJson(JSON.parse(wbAnswer([
    ["https://thebanner.com/a", "20240101000000", "200", "text/html"],
    ["https://thebanner.com/b", "20240101000000", "200", "text/html; charset=utf-8"],
    ["https://thebanner.com/c.xhtml", "20240101000000", "200", "application/xhtml+xml"],
    ["https://thebanner.com/uploads/x.jpg", "20240101000000", "200", "image/jpeg"],
    ["https://thebanner.com/r.pdf", "20240101000000", "200", "application/pdf"],
    ["https://thebanner.com/d", "20240101000000", "200", "warc/revisit"],
  ])));
  assert.equal(rows.length, 6);
  const kept = waybackRows(rows);
  assert.deepEqual(kept.map((r) => r[1]), ["https://thebanner.com/a", "https://thebanner.com/b", "https://thebanner.com/c.xhtml", "https://thebanner.com/uploads/x.jpg", "https://thebanner.com/r.pdf", "https://thebanner.com/d"]);
  assert.deepEqual(kept.map((r) => r[5]), ["text/html", "text/html; charset=utf-8", "application/xhtml+xml", "image/jpeg", "application/pdf", "warc/revisit"], "each with its type as the Archive gave it");
});

await t("the resumeKey chain is walked to its end, each request from the last checkpoint", async () => {
  const asked = [];
  const pages = {
    "": wbAnswer([["https://thebanner.com/a?utm_source=x", "20240105000000", "200", "text/html"], ["https://thebanner.com/i.png", "20240105000000", "200", "image/png"]], "K1"),
    K1: wbAnswer([["http://www.thebanner.com:80/b", "20230301000000", "200", "text/html"]], null),
  };
  const get = async (url) => {
    asked.push(url);
    return okRes(pages[new URL(url).searchParams.get("resumeKey") ?? ""]);
  };
  const s1 = await waybackStep("thebanner.com", freshWayback(), 1000, get);
  // S14: the answer's last URL may continue in the next answer, so it is held in the checkpoint, not listed yet.
  assert.deepEqual([s1.ck.state, s1.ck.resume, s1.ck.requests, s1.ck.rows, s1.ck.kept], ["running", "K1", 1, 2, 1], "two captures read, one URL listed, the last held open");
  assert.equal(s1.ck.open.row[1], "https://thebanner.com/i.png", "the image is held (every type is listed, from 2026-11-25)");
  assert.deepEqual(s1.rows.map((r) => r.slice(0, 3)), [["thebanner.com/a", "https://thebanner.com/a", "2024-01"]], "canonical URL, tracking dropped");
  assert.deepEqual(s1.rows[0].slice(3), ["20240105000000", "https://thebanner.com/a?utm_source=x", "text/html", null, ""], "the capture as replay needs it: timestamp, original URL as captured; no digest asked for here is empty");
  // A new batch (a new process) resumes from the saved checkpoint alone.
  const saved = JSON.parse(JSON.stringify(s1.ck));
  const s2 = await waybackStep("thebanner.com", saved, 1000, get);
  assert.equal(new URL(asked[1]).searchParams.get("resumeKey"), "K1");
  assert.deepEqual([s2.ck.state, s2.ck.resume, s2.ck.requests, s2.ck.kept, s2.ck.open], ["complete", null, 2, 3, undefined]);
  assert.deepEqual(s2.rows.map((r) => r.slice(0, 3)), [["thebanner.com/i.png", "https://thebanner.com/i.png", "2024-01"], ["thebanner.com/b", "http://www.thebanner.com/b", "2023-03"]], "the held run, then the new answer's");
  assert.equal(pageIdentity("http://www.thebanner.com/b"), pageIdentity("https://thebanner.com/b"), "www. and scheme fold to one page");
});

await t("a 429 is waited out (Retry-After, else 60 s) a bounded number of times, then the stage is rate-limited; a 403 is refused; neither throws", async () => {
  const ck = { ...freshWayback(), state: "running", resume: "K7", requests: 3, rows: 70000, kept: 50000 };
  const t429 = (after = null) => async () => {
    throw new ArchiveError("web.archive.org answered 429", 429, after);
  };
  // Never at once: the first 429 waits EDGI's 60 s, and the Archive's own Retry-After when it gives one.
  const w1 = await waybackStep("x.org", ck, 1e6, t429());
  assert.deepEqual([w1.ck.state, w1.ck.resume, w1.ck.limited, w1.waitSeconds], ["running", "K7", 1, 60]);
  const w2 = await waybackStep("x.org", w1.ck, 1e6, t429(120));
  assert.deepEqual([w2.ck.limited, w2.waitSeconds], [2, 120]);
  let c = w2.ck;
  for (let i = 3; i <= WAYBACK_MAX_429; i++) c = (await waybackStep("x.org", c, 1e6, t429())).ck;
  const r429 = await waybackStep("x.org", c, 1e6, t429());
  assert.deepEqual([r429.ck.state, r429.ck.resume, r429.ck.kept, r429.waitSeconds], ["rate-limited", "K7", 50000, 0], `after ${WAYBACK_MAX_429} waits, stopped, resumable from the same point`);
  assert.match(r429.ck.note, /429/);
  // The control: an answer between 429s resets the count, so only 429s in a row stop the stage.
  const ok = await waybackStep("x.org", c, 1e6, async () => okRes(wbAnswer([["https://x.org/a", "20240101000000", "200", "text/html"]], "K8")));
  assert.deepEqual([ok.ck.limited, ok.ck.state], [0, "running"]);
  const again = await waybackStep("x.org", ok.ck, 1e6, t429());
  assert.deepEqual([again.ck.state, again.waitSeconds], ["running", 60]);
  // Every request waits as long as wwwtopdf's one timeout.
  let opts;
  await waybackStep("x.org", freshWayback(), 1e6, async (_u, o) => ((opts = o), okRes(wbAnswer([], null))));
  assert.equal(opts.timeoutMs, WAYBACK_TIMEOUT_MS);
  assert.equal(WAYBACK_TIMEOUT_MS, 600_000);
  const r403 = await waybackStep("nytimes.com", freshWayback(), 1e6, async () => {
    throw new ArchiveError("web.archive.org answered 403", 403);
  });
  assert.equal(r403.ck.state, "refused");
  assert.match(r403.ck.note, /authorisation/);
  // And the listing completes with Common Crawl alone, saying so.
  const st = memStore();
  const meta = await writeArchive(st, { domain: "nytimes.com", runId: "r1", listedAt: "2026-11-18T00:00:00Z", crawls: ["CC-1"], cap: 10, ccCapped: false, wayback: { state: r403.ck.state, rows: 0, kept: 0, requests: 0, note: r403.ck.note, resume: null } }, [["nytimes.com/a", "https://nytimes.com/a", "2026-10", "CC-1"]], []);
  assert.deepEqual([meta.source, meta.wayback.state, meta.bySource.distinct, meta.bySource.inCc], ["cc", "refused", 1, 1]);
});

await t("the Temporarily Offline page, a 503 or a network failure: retried later with growing waits, then failed and resumable", async () => {
  const ck = { ...freshWayback(), state: "running", resume: "K7", requests: 3, rows: 70000, kept: 50000 };
  const failures = [
    async () => okRes("<html><title>Internet Archive: Temporarily Offline</title></html>"),
    async () => { throw new ArchiveError("web.archive.org answered 503", 503); },
    async () => { throw new ArchiveError("web.archive.org: fetch failed (ECONNRESET)", null); },
  ];
  let c = { ...ck };
  const waits = [];
  for (let i = 1; i <= WAYBACK_MAX_ERRORS; i++) {
    const r = await waybackStep("x.org", c, 1e6, failures[i % 3]);
    c = r.ck;
    waits.push(r.waitSeconds);
    assert.equal(c.state, i < WAYBACK_MAX_ERRORS ? "running" : "failed");
    assert.equal(c.resume, "K7", "the checkpoint never moves on a failure");
  }
  assert.deepEqual(waits, [30, 60, 120, 240, 480, 0], "growing waits, then the stage gives up");
  assert.match(c.note, /resuming/);
  // A success resets the count.
  const ok = await waybackStep("x.org", { ...ck, errors: 4 }, 1e6, async () => okRes(wbAnswer([["https://x.org/a", "20240101000000", "200", "text/html"]], null)));
  assert.deepEqual([ok.ck.errors, ok.ck.state], [0, "complete"]);
  // A 4xx other than 401/403/429 is not retried.
  const bad = await waybackStep("x.org", ck, 1e6, async () => { throw new ArchiveError("web.archive.org answered 400", 400); });
  assert.deepEqual([bad.ck.state, bad.waitSeconds], ["failed", 0]);
});

await t("an empty answer right after a failure is one more failure of the shard, never its end (danluu.com, 2026-11-30)", async () => {
  const empty = async () => okRes("[]");
  const blank = async () => okRes("");
  const headerOnly = async () => okRes(JSON.stringify([["original", "timestamp", "statuscode", "mimetype", "length", "digest"]]));
  const fail = async () => { throw new ArchiveError("web.archive.org answered 504", 504); };
  // The control: an empty first answer with no failure before it is believed, as before.
  const fresh = await waybackStep("danluu.com", freshWayback(), 1e6, empty, true);
  assert.deepEqual([fresh.ck.state, fresh.ck.requests, fresh.ck.kept], ["complete", 1, 0], "an empty index stays an answer");
  // A failure, then an empty answer: asked again, not complete. Every empty shape.
  const f1 = await waybackStep("danluu.com", freshWayback(), 1e6, fail, true);
  assert.deepEqual([f1.ck.state, f1.ck.errors, f1.waitSeconds], ["running", 1, 30]);
  for (const answer of [empty, blank, headerOnly]) {
    const e2 = await waybackStep("danluu.com", f1.ck, 1e6, answer, true);
    assert.deepEqual([e2.ck.state, e2.ck.requests, e2.ck.errors, e2.ck.stalled, e2.waitSeconds], ["running", 0, 2, 2, 60], "a failure, not a request answered");
    assert.match(e2.ck.note, /empty right after a failure/);
  }
  // Repeated, it splits the whole domain into years, whose scans are smaller, rather than ending complete.
  let c = f1.ck;
  let r;
  for (let i = 2; i <= WAYBACK_MAX_ERRORS; i++) c = (r = await waybackStep("danluu.com", c, 1e6, empty, true, 2026)).ck;
  assert.equal(r.ck.state, "running");
  assert.equal(r.ck.shard?.split, "year", "split, not complete");
  // A year shard that then answers rows is believed: the rule applies before a shard's first answer only.
  const y = await waybackStep("danluu.com", r.ck, 1e6, async () => okRes(wbAnswer([["https://danluu.com/a", "19960101000000", "200", "text/html"]], null)), true, 2026);
  assert.equal(y.ck.kept, 1);
  // Rows after a failure are believed at once.
  const rows = await waybackStep("danluu.com", f1.ck, 1e6, async () => okRes(wbAnswer([["https://danluu.com/a", "20240101000000", "200", "text/html"]], null)), true);
  assert.deepEqual([rows.ck.state, rows.ck.errors, rows.ck.kept], ["complete", 0, 1]);
});

await t("resuming a listing reruns only the stages that did not complete, carrying the rest without a new Common Crawl walk", async () => {
  const wb = (state) => ({ state, rows: 1, kept: 1, requests: 1, note: null, resume: state === "complete" ? null : "K9" });
  const sm = (state) => ({ state, files: 1, urls: 1, skipped: 0, errors: 0, missing: 0, robots: "read", note: null });
  assert.deepEqual(stagesToResume({ wayback: wb("failed"), sitemap: sm("complete") }), ["wayback"]);
  assert.deepEqual(stagesToResume({ wayback: wb("rate-limited"), sitemap: sm("failed") }), ["wayback", "sitemap"]);
  assert.deepEqual(stagesToResume({ wayback: wb("complete"), sitemap: sm("complete") }), []);
  assert.deepEqual(stagesToResume({ wayback: wb("refused"), sitemap: sm("refused") }), [], "a refusal is an answer, not a failure");
  assert.deepEqual(stagesToResume({ wayback: wb("complete") }), ["sitemap"], "a listing from before sitemaps gets that stage alone");
  // The phase machine: from the seed straight to the first stage to rerun; Common Crawl never.
  assert.equal(nextPhase({ wb: { state: "pending" }, sm: { state: "complete" } }, "cc"), "wayback");
  assert.equal(nextPhase({ wb: { state: "complete" }, sm: { state: "pending" } }, "cc"), "sitemap");
  assert.equal(nextPhase({ wb: { state: "failed" }, sm: { state: "refused" } }, "seed"), "finishing");
  assert.equal(nextPhase({ wb: { state: "pending" }, sm: { state: "pending" } }, "seed"), "wayback");
  // The carried rows: the raw rows when the listing has them, else re-derived from its URL list,
  // through canonicalUrl again (an old list's credential is dropped on the way).
  const st = memStore();
  await writeArchive(st, { domain: "e.org", runId: "new", listedAt: "x", crawls: [], cap: 10, ccCapped: false, wayback: wb("failed") }, [["e.org/a", "https://e.org/a", "2026-10", "CC"]], [["e.org/b", "https://e.org/b", "2020-01"]], [["e.org/c", "https://e.org/c", "2026-01"]]);
  const raw = await readSourceRows(st, "e.org", "new");
  assert.deepEqual([raw.cc.length, raw.wb.length, raw.sm.length], [1, 1, 1]);
  await st.write("corpora/e.org/archive/old/urls.jsonl.gz", gzipSync([
    JSON.stringify({ url: "https://e.org/a", cc: "2026-10", crawl: "CC", wb: "2024-01" }),
    JSON.stringify({ url: `https://e.org/addiction.html?accessToken=${JWT}`, cc: null, crawl: null, wb: "2025-01" }),
  ].join("\n")));
  const old = await readSourceRows(st, "e.org", "old");
  assert.deepEqual(old.cc.map((r) => r[1]), ["https://e.org/a"]);
  assert.deepEqual(old.wb.map((r) => r[1]), ["https://e.org/a", "https://e.org/addiction.html"]);
  assert.deepEqual(old.sm, []);
});

await t("a cap stops the Wayback stage and says so", async () => {
  const get = async () => okRes(wbAnswer([["https://e.org/a", "20240101000000", "200", "text/html"], ["https://e.org/b", "20240101000000", "200", "text/html"], ["https://e.org/c", "20240101000000", "200", "text/html"]], "K2"));
  const r = await waybackStep("e.org", freshWayback(), 2, get);
  assert.equal(r.ck.state, "capped");
  assert.match(r.ck.note, /bound of 2 distinct pages from the Wayback index/, "a bound in pages (distinct URLs), which kept counts");
  assert.deepEqual([r.ck.rows, r.ck.kept], [3, 2], "three captures read, two URLs listed; the third is held open");
});


// ---------- wwwtopdf's lessons: truncation, shards, what replay needs ----------

const wbAnswer5 = (rows, resume) => JSON.stringify([["original", "timestamp", "statuscode", "mimetype", "length"], ...rows, ...(resume ? [[], [resume]] : [])]);
const manyRows = (k, host = "e.org") => Array.from({ length: k }, (_, i) => [`https://${host}/p${i}.html`, "20240101000000", "200", "text/html", "1000"]);

await t("an answer of exactly the limit with no resume key is flagged as possibly truncated; one short of it, or with a key, is not", async () => {
  const at = await waybackStep("e.org", freshWayback(), 1e9, async () => okRes(wbAnswer5(manyRows(WAYBACK_LIMIT), null)));
  assert.deepEqual([at.ck.state, at.ck.truncated], ["complete", 1]);
  assert.match(at.ck.note, /exactly 25,000 captures with no resume key/);
  // The controls.
  const short = await waybackStep("e.org", freshWayback(), 1e9, async () => okRes(wbAnswer5(manyRows(WAYBACK_LIMIT - 1), null)));
  assert.deepEqual([short.ck.state, short.ck.truncated, short.ck.note], ["complete", 0, undefined]);
  const keyed = await waybackStep("e.org", freshWayback(), 1e9, async () => okRes(wbAnswer5(manyRows(WAYBACK_LIMIT), "K1")));
  assert.deepEqual([keyed.ck.state, keyed.ck.truncated], ["running", 0]);
  // On the record: the summary carries the count and the note.
  const st = memStore();
  const meta = await writeArchive(st, { domain: "e.org", runId: "t1", listedAt: "x", crawls: [], cap: 1e6, ccCapped: false, wayback: { state: "complete", rows: 1, kept: 1, requests: 1, note: at.ck.note, resume: null, truncated: 1, shards: null } }, [], []);
  assert.deepEqual([meta.wayback.truncated, meta.wayback.shards], [1, null]);
});

await t("the shard queries: the whole domain, a year, a month (from/to); an old path shard still reads", () => {
  const q = (s) => new URL(waybackQuery("fda.gov", null, WAYBACK_LIMIT, s)).searchParams;
  const apex = q(null);
  assert.deepEqual([apex.get("url"), apex.get("matchType"), apex.get("fl")], ["fda.gov", "domain", "urlkey,original,timestamp,statuscode,mimetype,length,digest"]);
  const [y2007] = childrenOf(apexShard("fda.gov"), 2026).filter((s) => s.from.startsWith("2007"));
  assert.deepEqual([q(y2007).get("url"), q(y2007).get("matchType"), q(y2007).get("from"), q(y2007).get("to")], ["fda.gov", "domain", "20070101", "20071231"]);
  const feb = childrenOf(y2007, 2026)[1];
  assert.deepEqual([feb.split, q(feb).get("from"), q(feb).get("to")], ["month", "200702", "200702"]);
  assert.deepEqual(childrenOf(feb, 2026), [], "a month is not split further");
  assert.equal(childrenOf(apexShard("fda.gov"), 2026).length, 2026 - 1996 + 1);
  for (const sh of [null, y2007, feb]) assert.deepEqual([q(sh).has("collapse"), q(sh).has("sort")], [false, false], "a split shard asks the same plain stream plus from/to: a collapsed year shard 504'd too");
  const path = q({ id: "apex:fda.gov:path:drugs", split: "path", host: "fda.gov", prefix: "drugs" });
  assert.deepEqual([path.get("url"), path.get("matchType")], ["fda.gov/drugs/*", "prefix"]);
});

const unreachable = (code = "UND_ERR_CONNECT_TIMEOUT") => async () => {
  throw new ArchiveError(`web.archive.org: fetch failed (${code})`, null, null, true);
};

await t("a connection that cannot be made never splits: retried, then the stage fails with its checkpoint kept (must-not), and a structural failure still splits (control)", async () => {
  // The run of 2026-11-24 from the cloud: the whole domain, never connecting.
  let c = { ...freshWayback(), state: "running", resume: "K3", requests: 2, rows: 50000, kept: 40000, shardRequests: 2, shardRows: 50000 };
  for (let i = 1; i <= 2 * WAYBACK_MAX_ERRORS; i++) {
    const r = await waybackStep("paulgraham.com", c, 1e9, unreachable(["UND_ERR_CONNECT_TIMEOUT", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET"][i % 4]), true);
    c = r.ck;
    assert.equal(c.shard ?? null, null, "never a shard");
    assert.deepEqual(c.queue ?? [], [], "never a queue");
    assert.equal(c.shards, undefined, "never a split");
    if (c.state === "failed") break;
    assert.ok(r.waitSeconds > 0);
  }
  assert.deepEqual([c.state, c.resume, c.kept, c.unreachable, c.unreached], ["failed", "K3", 40000, true, WAYBACK_MAX_ERRORS]);
  assert.match(c.note, /could not be reached 6 times in a row .* nothing was split/);
  // Mid-walk too: a shard that cannot connect stops the stage in that shard, its queue untouched.
  const shard = { id: "apex:e.org:year:2007", split: "year", host: "e.org", from: "20070101", to: "20071231" };
  const queued = [{ id: "apex:e.org:year:2008", split: "year", host: "e.org", from: "20080101", to: "20081231" }];
  let m = { ...freshWayback(), state: "running", resume: "Y7", shard, queue: queued, shards: { walked: 1, complete: 0, failed: 0, split: 1, dropped: 0 } };
  for (let i = 0; i < WAYBACK_MAX_ERRORS; i++) m = (await waybackStep("e.org", m, 1e9, unreachable(), true)).ck;
  assert.deepEqual([m.state, m.shard.id, m.resume, m.queue.length, m.failed ?? [], m.shards.split], ["failed", shard.id, "Y7", 1, [], 1]);
  const back = reopenWayback(m);
  assert.deepEqual([back.state, back.shard.id, back.resume, back.queue.length, back.errors, back.unreachable], ["pending", shard.id, "Y7", 1, 0, undefined], "a resume carries on in the same shard");
  // The control: the same count of structural failures (the Archive answered 504) splits the whole domain into
  // years, **when the chain has never had an answer**. (Until 2026-12-03 this control held a chain with a resume
  // key, and so held the fault that cost fda.gov's walk its place: test/cdxRead.test.mjs has the chain that has begun.)
  let s = { ...freshWayback(), state: "running", kept: 40000 };
  for (let i = 0; i < WAYBACK_MAX_ERRORS; i++) s = (await waybackStep("paulgraham.com", s, 1e9, async () => { throw new ArchiveError("web.archive.org answered 504", 504); }, true, 2026)).ck;
  assert.deepEqual([s.state, s.shard.id, s.queue.length, s.shards.split, s.kept], ["running", "apex:paulgraham.com:year:1996", 2026 - 1996, 1, 40000]);
  let begun = { ...freshWayback(), state: "running", resume: "K3", kept: 40000 };
  for (let i = 0; i < 3 * WAYBACK_MAX_ERRORS; i++) begun = (await waybackStep("paulgraham.com", begun, 1e9, async () => { throw new ArchiveError("web.archive.org answered 504", 504); }, true, 2026)).ck;
  assert.deepEqual([begun.state, begun.shard ?? null, begun.resume, begun.shards ?? null], ["running", null, "K3", null], "a chain with a resume key is never split for 504s");
  // A wait that ran out after connecting (headers stalled: our timer) is structural too.
  let h = { ...freshWayback() };
  for (let i = 0; i < WAYBACK_MAX_ERRORS; i++) h = (await waybackStep("e.org", h, 1e9, async () => { throw new ArchiveError("web.archive.org: timed out", null, null, false); }, true, 2026)).ck;
  assert.equal(h.shard.split, "year");
  // Mixed kinds in a row are bounded and never split.
  let x = { ...freshWayback() };
  const mixed = [unreachable(), async () => { throw new ArchiveError("web.archive.org answered 502", 502); }];
  for (let i = 0; i < 2 * WAYBACK_MAX_ERRORS && x.state !== "failed"; i++) x = (await waybackStep("e.org", x, 1e9, mixed[i % 2], true)).ck;
  assert.deepEqual([x.state, x.shard ?? null, x.shards], ["failed", null, undefined]);
});

await t("a structural failure (a 400) splits at once; a year splits into months; a month that fails is failed and kept for a resume", async () => {
  const bad = async () => {
    throw new ArchiveError("web.archive.org answered 400", 400);
  };
  const s1 = await waybackStep("fda.gov", freshWayback(), 1e9, bad, true, 1997);
  assert.deepEqual([s1.ck.shard.id, s1.ck.queue.map((x) => x.id)], ["apex:fda.gov:year:1996", ["apex:fda.gov:year:1997"]], "no waiting on a structural failure");
  const s2 = await waybackStep("fda.gov", s1.ck, 1e9, async () => okRes(wbAnswer5(manyRows(2, "fda.gov"), null)), true, 1997);
  assert.equal(s2.ck.shard.id, "apex:fda.gov:year:1997");
  const s3 = await waybackStep("fda.gov", s2.ck, 1e9, bad, true, 1997);
  assert.deepEqual([s3.ck.shard.id, s3.ck.queue.length], ["apex:fda.gov:year:1997:month:199701", 11]);
  let c = s3.ck;
  c = (await waybackStep("fda.gov", c, 1e9, bad, true, 1997)).ck; // January fails: a month is not split
  for (let i = 0; i < 11; i++) c = (await waybackStep("fda.gov", c, 1e9, async () => okRes(wbAnswer5([], null)), true, 1997)).ck;
  assert.equal(c.state, "failed", "a shard failed: the stage cannot say complete");
  assert.deepEqual(c.failed.map((x) => x.id), ["apex:fda.gov:year:1997:month:199701"]);
  assert.deepEqual([c.shards.walked, c.shards.complete, c.shards.split, c.shards.failed], [15, 12, 2, 1]);
  assert.match(c.note, /walked in 15 shards \(years, then months\) after the whole-domain query answered web\.archive\.org answered 400/);
  assert.match(c.note, /resuming the listing walks the failed shards again/);
  // The resume: the failed month from its start; the rows already listed are carried.
  const st = memStore();
  await writeArchive(st, { domain: "fda.gov", runId: "r", listedAt: "x", crawls: [], cap: 1e9, ccCapped: false, wayback: { state: "failed", rows: 2, kept: 2, requests: 13, note: c.note, resume: null, truncated: 0, shards: c.shards } }, [], [], [], c);
  const back = await restoreWayback(st, "fda.gov", "r", { ...freshWayback(), kept: 2 });
  assert.deepEqual([back.shard.id, back.resume, back.queue.length, back.failed.length, back.kept, back.shards.failed], ["apex:fda.gov:year:1997:month:199701", null, 0, 0, 2, 0]);
  // The control: a listing whose stage was never split has no wayback.json and resumes from its key alone.
  await writeArchive(st, { domain: "fda.gov", runId: "plain", listedAt: "x", crawls: [], cap: 1e9, ccCapped: false, wayback: { state: "failed", rows: 5, kept: 5, requests: 4, note: null, resume: "K9", truncated: 0, shards: null } }, [], [], [], { ...freshWayback(), state: "failed", resume: "K9" });
  assert.equal(st.m.has("corpora/fda.gov/archive/plain/wayback.json"), false);
  const plain = await restoreWayback(st, "fda.gov", "plain", { ...freshWayback(), resume: "K9" });
  assert.deepEqual([plain.resume, plain.shard], ["K9", undefined]);
});

/**
 * A fake CDX server over a fixture, answering as the Archive does for the plain index stream (S14):
 * every capture of the window (`from`/`to` padded, 6 digits to the month's end) that passes the 2xx
 * filter, in urlkey order and then timestamp ascending, with the `urlkey` column; paged by `page`
 * rows when given, the resumeKey the index of the next row. A query that collapses or sorts, as the
 * stage used to, is answered with the gateway's 504, as the real one did (paulgraham.com, 60 s).
 * Standing in for a query too heavy to answer: a 504 for any window holding more than `heavy`
 * captures, or for a window named in `broken`. A capture is `[url, ts, status?]` (default 200).
 */
const urlkeyOf = (u) => {
  const x = new URL(u);
  return `${x.hostname.replace(/^www\./, "").split(".").reverse().join(",")})${x.pathname}${x.search}`.toLowerCase();
};
function fakeCdx(captures, heavy, broken = new Set(), page = 0) {
  const pad = (v, end) => (v ? (end ? `${v}99999999999999` : `${v}00000000000000`).slice(0, 14) : end ? "99999999999999" : "00000000000000");
  return async (u) => {
    const q = new URL(u).searchParams;
    if (q.has("collapse") || q.has("sort")) throw new ArchiveError("web.archive.org answered 504", 504);
    const from = pad(q.get("from"), false);
    const to = pad(q.get("to"), true);
    const win = captures.filter(([, ts]) => ts >= from && ts <= to);
    if (win.length > (heavy ?? Infinity) || broken.has(`${q.get("from")}-${q.get("to")}`)) throw new ArchiveError("web.archive.org answered 504", 504);
    const rows = win
      .filter(([, , status]) => /^2\d\d$/.test(status ?? "200"))
      .map(([url, ts, status]) => [urlkeyOf(url), url, ts, status ?? "200", "text/html", "100"])
      .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0));
    const at = Number(q.get("resumeKey") ?? 0);
    const end = page ? Math.min(rows.length, at + page) : rows.length;
    const answer = [["urlkey", "original", "timestamp", "statuscode", "mimetype", "length"], ...rows.slice(at, end), ...(end < rows.length ? [[], [String(end)]] : [])];
    return okRes(JSON.stringify(answer));
  };
}

async function walkAll(domain, get, thisYear) {
  let ck = freshWayback();
  const rows = [];
  for (let i = 0; i < 5_000 && !["complete", "failed", "rate-limited", "refused", "capped"].includes(ck.state); i++) {
    const r = await waybackStep(domain, ck, 1e9, get, true, thisYear);
    rows.push(...r.rows);
    ck = r.ck;
  }
  return { ck, ids: new Set(rows.map((r) => r[0])), rows };
}

await t("a flat site split in full loses no page: years and months partition the index (and the instrument sees a loss when a month cannot be read)", async () => {
  // paulgraham.com's shape: every essay its own file at the root, captured across years; 2006 is the heavy year.
  const captures = [];
  for (let i = 0; i < 300; i++) {
    const url = `http://paulgraham.com/essay${i}.html`;
    captures.push([url, `${2001 + (i % 6)}${String(1 + (i % 12)).padStart(2, "0")}15120000`]);
    if (i % 3 === 0) captures.push([url, `2006${String(1 + (i % 12)).padStart(2, "0")}20120000`]);
    if (i % 5 === 0) captures.push([`http://blog.paulgraham.com/p${i}.html`, `2006${String(1 + (i % 12)).padStart(2, "0")}02000000`]);
  }
  const all = new Set(captures.map(([url]) => pageIdentity(url)));
  // The whole domain and the year 2006 are too heavy; every month is light.
  const full = await walkAll("paulgraham.com", fakeCdx(captures, 120), 2007);
  assert.equal(full.ck.state, "complete");
  assert.ok(full.ck.shards.split >= 2, "the whole domain and 2006 were split");
  assert.deepEqual([...all].filter((id) => !full.ids.has(id)), [], "every page of the fixture listed");
  assert.equal(full.ids.size, all.size);
  // The control: a month that always fails is lost — and seen as lost, named, and resumable.
  const broken = await walkAll("paulgraham.com", fakeCdx(captures, 120, new Set(["200603-200603"])), 2007);
  const missing = [...all].filter((id) => !broken.ids.has(id));
  const onlyThere = new Set(captures.filter(([, ts]) => ts.startsWith("200603")).map(([u]) => pageIdentity(u)));
  const elsewhere = new Set(captures.filter(([, ts]) => !ts.startsWith("200603")).map(([u]) => pageIdentity(u)));
  assert.ok(missing.length > 0, "the comparison can see a loss");
  assert.deepEqual(missing.sort(), [...onlyThere].filter((id) => !elsewhere.has(id)).sort(), "exactly the pages captured only in that month");
  assert.equal(broken.ck.state, "failed");
  assert.deepEqual(broken.ck.failed.map((s) => s.id), ["apex:paulgraham.com:year:2006:month:200603"]);
});

// ---------- S14: the plain index stream, folded to one row a URL by the stage ----------

/** The newest 2xx capture of each URL of a fixture: what `sort=reverse` over a collapsed query used to give. */
const newest2xx = (captures) => {
  const m = new Map();
  for (const [url, ts, status] of captures) if (/^2\d\d$/.test(status ?? "200") && (!m.has(url) || ts > m.get(url))) m.set(url, ts);
  return m;
};
// A site of a few URLs, each captured several times; a, c and e end in a run that a small page splits; b's newest capture is a 404 and d's a 301.
const CAPTURES = [
  ["http://x.org/a", "20100101000000"], ["http://x.org/a", "20150101000000"], ["http://x.org/a", "20200101000000"], ["http://x.org/a", "20240101000000"],
  ["http://x.org/b", "20110101000000"], ["http://x.org/b", "20190101000000"], ["http://x.org/b", "20250101000000", "404"],
  ["http://x.org/c", "20120101000000"],
  ["http://x.org/d", "20130101000000"], ["http://x.org/d", "20230101000000", "301"], ["http://x.org/d", "20231111000000", "503"],
  ["http://x.org/e", "20140101000000"], ["http://x.org/e", "20160101000000"], ["http://x.org/e", "20180101000000"], ["http://x.org/e", "20220101000000"], ["http://x.org/e", "20260101000000"],
  ["http://x.org/f/1", "20170101000000"], ["http://x.org/f/1", "20171201000000"],
];

await t("the stage keeps one row a URL, the newest 2xx capture, at every page size: a run split across answers is still one row, and the newest of both", async () => {
  const want = newest2xx(CAPTURES);
  assert.equal(want.size, 6);
  const rawRows = CAPTURES.filter(([, , st]) => /^2/.test(st ?? "200")).length;
  for (let page = 1; page <= rawRows + 1; page++) {
    const w = await walkAll("x.org", fakeCdx(CAPTURES, undefined, new Set(), page), 2026);
    assert.equal(w.ck.state, "complete", `page ${page}`);
    assert.equal(w.rows.length, want.size, `page ${page}: one row a URL`);
    assert.deepEqual(new Map(w.rows.map((r) => [r[1], r[3]])), want, `page ${page}: the newest 2xx capture of each URL (b is 2019, not its 2025 404; d is 2013; e is 2026)`);
    assert.deepEqual([w.ck.rows, w.ck.kept, w.ck.open, w.ck.requests], [rawRows, want.size, undefined, Math.ceil(rawRows / page)], `page ${page}: captures read, URLs listed, nothing left open`);
    // What the cloner replays: the merged line's capture time (plan.ts reads it as WbItem.ts) is that newest capture.
    const lines = mergeSources([], w.rows, 1000).lines;
    assert.deepEqual(new Map(lines.map((l) => [l.url, l.wbAt])), want, `page ${page}: wbAt, which is WbItem.ts`);
  }
  // The boundary itself, by hand: the first answer ends inside a's run, with a's 2015 capture last; the second carries a's 2020 and 2024.
  const two = fakeCdx(CAPTURES, undefined, new Set(), 2);
  const first = await waybackStep("x.org", freshWayback(), 1e9, two, true, 2026);
  assert.deepEqual(first.rows, [], "the first answer's only URL may continue: nothing listed yet");
  assert.deepEqual([first.ck.open.key, first.ck.open.row[3]], ["org,x)/a", "20150101000000"]);
  const second = await waybackStep("x.org", JSON.parse(JSON.stringify(first.ck)), 1e9, two, true, 2026);
  assert.deepEqual(second.rows.map((r) => [r[1], r[3]]), [], "still a's run: 2020 and 2024 arrive; b's run starts after them in the third answer");
  assert.equal(second.ck.open.row[3], "20240101000000", "a's open run is now its newest, 2024");
  const third = await waybackStep("x.org", JSON.parse(JSON.stringify(second.ck)), 1e9, two, true, 2026);
  assert.deepEqual(third.rows.map((r) => [r[1], r[3]]), [["http://x.org/a", "20240101000000"]], "a, once, with its newest capture, when b's run begins");
});

await t("the filter is the server's: a URL whose newest captures are 404, 301 and 503 is listed at its newest 2xx, and a URL with no 2xx is not listed at all", async () => {
  const captures = [...CAPTURES, ["http://x.org/gone", "20200101000000", "404"], ["http://x.org/gone", "20210101000000", "500"]];
  const w = await walkAll("x.org", fakeCdx(captures, undefined, new Set(), 4), 2026);
  assert.equal(w.ck.state, "complete");
  assert.deepEqual(new Map(w.rows.map((r) => [r[1], r[3]])), newest2xx(captures));
  assert.equal(w.rows.some((r) => /gone/.test(r[1])), false, "no 2xx capture, no row (as the collapsed 2xx query gave)");
  // The request carries the filter; the stage never lets a non-2xx row in by itself (control: it would take what it is given).
  let asked = "";
  await waybackStep("x.org", freshWayback(), 1e9, async (u) => ((asked = u), okRes(wbAnswer5([], null))));
  assert.equal(new URL(asked).searchParams.get("filter"), "statuscode:2[0-9][0-9]");
});

await t("the cap bounds distinct URLs, not captures read; a capped listing resumes from the same point and lists no URL twice", async () => {
  const captures = [];
  for (let i = 0; i < 10; i++) for (let k = 0; k < 5; k++) captures.push([`http://c.org/p${String(i).padStart(2, "0")}`, `20${10 + k}0101000000`]);
  const get = fakeCdx(captures, undefined, new Set(), 7);
  let ck = freshWayback();
  const listed = [];
  for (let i = 0; i < 100 && ck.state !== "capped" && ck.state !== "complete"; i++) {
    const r = await waybackStep("c.org", ck, 4, get, true, 2026);
    listed.push(...r.rows);
    ck = r.ck;
  }
  assert.equal(ck.state, "capped");
  assert.ok(ck.kept >= 4 && ck.kept < 10, `${ck.kept} URLs listed`);
  assert.ok(ck.rows > ck.kept, `${ck.rows} captures read for ${ck.kept} URLs: the bound is not on captures`);
  assert.match(ck.note, /bound of 4 distinct pages/);
  assert.ok(ck.open, "the run the cap cut stays in the checkpoint, unlisted");
  // Control: the same site under a larger bound is complete with all ten URLs.
  const full = await walkAll("c.org", get, 2026);
  assert.deepEqual([full.ck.state, full.ck.kept, full.ck.rows], ["complete", 10, 50]);
  // Resumed with room: carries on from the same point; every URL once, at its newest capture.
  for (let i = 0; i < 100 && ck.state !== "complete"; i++) {
    const r = await waybackStep("c.org", ck, 1e9, get, true, 2026);
    listed.push(...r.rows);
    ck = r.ck;
  }
  assert.equal(ck.state, "complete");
  assert.deepEqual(listed.map((r) => r[1]).sort(), [...new Set(captures.map(([u]) => u))].sort(), "each URL exactly once");
  assert.ok(listed.every((r) => r[3] === "20140101000000"), "at its newest capture");
});

await t("the fold does not trust the order: the greatest timestamp of a run wins whatever its place, and a urlkey out of order is counted and said", async () => {
  const hdr = ["urlkey", "original", "timestamp", "statuscode", "mimetype", "length"];
  const row = (k, u, ts) => [k, u, ts, "200", "text/html", "10"];
  // Descending inside a run: the newest is still taken.
  const desc = await waybackStep("x.org", freshWayback(), 1e9, async () => okRes(JSON.stringify([hdr, row("org,x)/a", "http://x.org/a", "20240101000000"), row("org,x)/a", "http://x.org/a", "20100101000000"), row("org,x)/a", "http://x.org/a", "20200101000000")])));
  assert.deepEqual(desc.rows.map((r) => r[3]), ["20240101000000"]);
  assert.deepEqual([desc.ck.state, desc.ck.unordered, desc.ck.note], ["complete", undefined, undefined], "control: in order, nothing said");
  // A urlkey that sorts before the run before it: the order the fold needs did not hold there.
  const bad = await waybackStep("x.org", freshWayback(), 1e9, async () => okRes(JSON.stringify([hdr, row("org,x)/b", "http://x.org/b", "20200101000000"), row("org,x)/a", "http://x.org/a", "20200101000000"), row("org,x)/b", "http://x.org/b", "20210101000000")])));
  assert.equal(bad.ck.unordered, 1);
  assert.match(bad.ck.note, /1 times a row came with a urlkey sorting before the one before it/);
  assert.equal(bad.rows.length, 3, "b is listed twice, which the note says may happen");
});

await t("a shard given up mid-chain leaves no run open: its children list it again from the start", async () => {
  const get = fakeCdx(CAPTURES, undefined, new Set(), 2);
  const first = await waybackStep("x.org", freshWayback(), 1e9, get, true, 2026);
  assert.ok(first.ck.open);
  const boom = async () => {
    throw new ArchiveError("web.archive.org answered 504", 504);
  };
  // With the split on, a chain that has begun is never given up (2026-12-03: test/cdxRead.test.mjs). Without
  // it, a shard read from a saved checkpoint is still given up after six failures, and its run goes with it.
  const sliced = { ...first.ck, shard: { id: "apex:x.org:year:2020", split: "year", host: "x.org", from: "20200101", to: "20201231" }, queue: [], shards: { walked: 1, complete: 0, failed: 0, split: 1, dropped: 0 } };
  let c = sliced;
  for (let i = 0; i < WAYBACK_MAX_ERRORS; i++) c = (await waybackStep("x.org", c, 1e9, boom, false, 2026)).ck;
  assert.equal(c.shards.failed, 1, "the slice is failed and kept for a resume");
  assert.equal(c.open, undefined, "the open run is dropped with the shard it belonged to");
  // Control: failures that do not give the shard up keep the run for the same chain.
  let kept = first.ck;
  kept = (await waybackStep("x.org", kept, 1e9, boom, true, 2026)).ck;
  assert.deepEqual([kept.open.key, kept.resume], [first.ck.open.key, first.ck.resume]);
});

await t("a single answer at the limit is split into years (wwwtopdf's complete_at_limit_single_batch); its rows are kept", async () => {
  const r = await waybackStep("e.org", freshWayback(), 1e9, async () => okRes(wbAnswer5(manyRows(WAYBACK_LIMIT), null)), true, 2026);
  assert.equal(r.rows.length, WAYBACK_LIMIT);
  assert.deepEqual([r.ck.state, r.ck.shard.id, r.ck.truncated], ["running", "apex:e.org:year:1996", 1]);
  // The control: the same answer as the last of a chain is flagged, not split.
  const last = await waybackStep("e.org", { ...freshWayback(), state: "running", resume: "K", shardRequests: 3 }, 1e9, async () => okRes(wbAnswer5(manyRows(WAYBACK_LIMIT), null)), true);
  assert.deepEqual([last.ck.state, last.ck.truncated, last.ck.shard ?? null], ["complete", 1, null]);
});

await t("a rate-limited stage mid-shard resumes in that shard from its key, then the queue", async () => {
  const st = memStore();
  const shard = { id: "apex:e.org:year:2007", split: "year", host: "e.org", from: "20070101", to: "20071231" };
  const queued = { id: "apex:e.org:year:2008", split: "year", host: "e.org", from: "20080101", to: "20081231" };
  const ck = { ...freshWayback(), state: "rate-limited", resume: "PK", shard, queue: [queued], failed: [], shards: { walked: 1, complete: 0, failed: 0, split: 1, dropped: 0 }, shardRequests: 3, shardRows: 70000 };
  await writeArchive(st, { domain: "e.org", runId: "r", listedAt: "x", crawls: [], cap: 1e9, ccCapped: false, wayback: { state: "rate-limited", rows: 1, kept: 1, requests: 1, note: "429", resume: "PK", truncated: 0, shards: ck.shards } }, [], [], [], ck);
  const back = await restoreWayback(st, "e.org", "r", { ...freshWayback(), resume: "PK" });
  assert.deepEqual([back.shard.id, back.resume, back.queue.map((s) => s.id), back.shardRequests], ["apex:e.org:year:2007", "PK", ["apex:e.org:year:2008"], 3]);
});

// ---------- a re-listing never replaces a better listing ----------

await t("a listing worse than the current one in a stage the current one completed is held; a first listing, or one no worse, is published", () => {
  const prev = { listedAt: "2026-11-24T06:00:00Z", wayback: { state: "complete" }, sitemap: { state: "complete" } };
  const wbFailed = { ...freshWayback(), state: "failed", unreachable: true, note: "could not be reached" };
  const smDone = { ...freshSitemap(), state: "complete" };
  const why = holdReason(prev, wbFailed, smDone);
  assert.match(why, /^kept the earlier listing of 2026-11-24: the Wayback Machine could not be reached; resume to try again$/);
  assert.match(holdReason(prev, { ...freshWayback(), state: "rate-limited" }, smDone), /Wayback Machine's listing ended rate-limited/);
  assert.match(holdReason(prev, { ...freshWayback(), state: "complete" }, { ...freshSitemap(), state: "failed", note: "robots.txt could not be read" }), /sitemaps ended failed \(robots\.txt could not be read\)/);
  // The controls: no current listing (a first listing publishes what it has), one that is no worse, a cap (a choice), and a current one that had not completed either.
  assert.equal(holdReason(null, wbFailed, smDone), null);
  assert.equal(holdReason(prev, { ...freshWayback(), state: "complete" }, smDone), null);
  assert.equal(holdReason(prev, { ...freshWayback(), state: "capped" }, smDone), null);
  assert.equal(holdReason({ ...prev, wayback: { state: "failed" } }, wbFailed, smDone), null, "the current one failed too: the newer is published, as before");
  assert.equal(holdReason({ listedAt: "x", wayback: { state: "complete" } }, { ...freshWayback(), state: "complete" }, { ...freshSitemap(), state: "failed" }), null, "a current listing from before sitemaps has no sitemap stage to be worse than");
});

await t("a held listing resumes itself: its own failed stage from its own checkpoint, its own rows, no new walk; the stage that held is the only one rerun", () => {
  const prev = { listedAt: "2026-11-24T06:00:00Z", wayback: { state: "complete" }, sitemap: { state: "complete" } };
  const run = {
    runId: "new", domain: "paulgraham.com", cap: 500000, phase: "held", held: "kept the earlier listing", crawls: ["CC-1"], crawlCursor: 1, blockCursor: 0,
    ccParts: 3, ccListed: 698, ccCapped: false, wbParts: 0, smParts: 1, cancel: false, leaseId: null, leaseUntil: 0, startedAt: 1, updatedAt: 2, by: "u",
    wb: { ...freshWayback(), state: "failed", unreachable: true, unreached: 6, errors: 6, resume: null, note: "could not be reached" },
    sm: { ...freshSitemap(), state: "complete", files: 0 },
  };
  const next = reopenHeld(run, prev);
  assert.deepEqual([next.phase, next.held, next.ccParts, next.ccListed, next.crawlCursor, next.smParts, next.sm.state], ["wayback", undefined, 3, 698, 1, 1, "complete"], "Common Crawl's rows and the completed sitemap stage are kept");
  assert.deepEqual([next.wb.state, next.wb.errors, next.wb.unreached, next.wb.unreachable], ["pending", 0, 0, undefined]);
  assert.equal(listingField(next).state, "running");
  assert.equal(listingField(run).state, "held");
  assert.equal(listingField(run).held, "kept the earlier listing");
  // The control: a held run whose sitemaps got worse reruns those from the start, its Wayback rows kept.
  const sm = reopenHeld({ ...run, wb: { ...freshWayback(), state: "complete" }, wbParts: 2, sm: { ...freshSitemap(), state: "failed" } }, prev);
  assert.deepEqual([sm.phase, sm.wbParts, sm.smParts, sm.sm.state], ["sitemap", 2, 0, "pending"]);
});

await t("rows keep what replay needs, a credential in the original URL redacted; old three-field rows still merge", async () => {
  const JWTQ = `accessToken=${JWT}`;
  const rows = waybackRows(parseWaybackJson(JSON.parse(wbAnswer5([
    [`https://e.org/addiction.html?${JWTQ}`, "20250101120000", "200", "text/html", "3456"],
    ["https://e.org/a?id=7", "20070611000000", "200", "text/html", "-"],
  ], null))).rows);
  assert.equal(rows[0][1], "https://e.org/addiction.html");
  assert.equal(rows[0][4].includes(JWT), false, "the token is never stored");
  assert.match(rows[0][4], /^https:\/\/e\.org\/addiction\.html\?accessToken=/, "the parameter is kept, its value redacted");
  assert.deepEqual(rows[0].slice(5), ["text/html", 3456, ""]);
  assert.deepEqual(rows[1].slice(3), ["20070611000000", "https://e.org/a?id=7", "text/html", null, ""], "the control: an ordinary parameter is kept as captured; no length is null");
  // The merge carries the page's newest capture; a variant's only when the bare page has none.
  const P = "https://e.org/";
  const r7 = (url, ts) => [pageIdentity(url), canonicalUrlOf(url), `${ts.slice(0, 4)}-${ts.slice(4, 6)}`, ts, url, "text/html", 100];
  const { lines } = mergeSources([], [
    r7(`${P}x.html`, "20060101000000"), r7(`${P}x.html`, "20080101000000"), r7(`${P}x.html?ref=a`, "20200101000000"),
    r7(`${P}y.html?viewfullsite=1`, "20210101000000"), [pageIdentity(`${P}y.html`), `${P}y.html`, "2019-01"],
    [pageIdentity(`${P}old.html`), `${P}old.html`, "2010-05"],
  ], 100);
  const by = Object.fromEntries(lines.map((l) => [l.url, l]));
  assert.deepEqual([by[`${P}x.html`].wbAt, by[`${P}x.html`].wbUrl, by[`${P}x.html`].wbLen], ["20200101000000", `${P}x.html?ref=a`, 100], "the tracking variant is the same page (pageIdentity): its capture is the newest of the page");
  assert.deepEqual([by[`${P}y.html`].wb, by[`${P}y.html`].wbAt, by[`${P}y.html`].wbUrl], ["2021-01", "20210101000000", `${P}y.html?viewfullsite=1`], "an old bare row has no capture: the folded variant's is used");
  assert.deepEqual([by[`${P}old.html`].wb, by[`${P}old.html`].wbAt], ["2010-05", undefined], "an old row merges without a capture, and nothing crashes");
  const st = memStore();
  const meta = await writeArchive(st, { domain: "e.org", runId: "c", listedAt: "x", crawls: [], cap: 100, ccCapped: false, wayback: { state: "complete", rows: 1, kept: 1, requests: 1, note: null, resume: null } }, [], [
    r7(`${P}x.html`, "20080101000000"), [pageIdentity(`${P}old.html`), `${P}old.html`, "2010-05"],
  ]);
  assert.equal(meta.waybackReplay, 1, "pages the cloner can replay");
  // A listing written before the raw files gives its capture back from its URL list.
  const st2 = memStore();
  await st2.write("corpora/e.org/archive/u/urls.jsonl.gz", gzipSync([JSON.stringify({ url: `${P}x.html`, cc: null, crawl: null, wb: "2008-01", wbAt: "20080101000000", wbUrl: `${P}x.html?${JWTQ}` })].join("\n")));
  const back = await readSourceRows(st2, "e.org", "u");
  assert.equal(back.wb[0][3], "20080101000000");
  assert.equal(back.wb[0][4].includes(JWT), false);
});

// ---------- merging ----------

await t("the sources merge on one identity: a page in several sources is one line, counted unambiguously", async () => {
  const cc = [
    ["e.org/a", "https://e.org/a", "2026-10", "CC-2"],
    ["e.org/b", "https://www.e.org/b", "2026-09", "CC-2"],
  ];
  const wb = [
    [pageIdentity("https://e.org/a"), "https://e.org/a", "2024-01"],
    [pageIdentity("http://e.org/b?fbclid=1"), "http://e.org/b", "2026-11"],
    [pageIdentity("https://e.org/c"), "https://e.org/c", "2019-05"],
    [pageIdentity("https://e.org/c"), "https://e.org/c", "2020-05"],
  ];
  const sm = [[pageIdentity("https://e.org/a"), "https://e.org/a", "2026-11"], [pageIdentity("https://e.org/d"), "https://e.org/d", ""]];
  const { lines, bySource, capped } = mergeSources(cc, wb, 100, sm);
  assert.deepEqual(bySource, { cc: 0, wayback: 1, both: 2, sitemapOnly: 1, inCc: 2, inWayback: 3, inSitemap: 2, distinct: 4, pages: 4 });
  assert.equal(bySource.cc + bySource.wayback + bySource.both + bySource.sitemapOnly, bySource.distinct);
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.find((l) => l.url.endsWith("/b")), { url: "https://e.org/b", cc: "2026-09", crawl: "CC-2", wb: "2026-11", sm: null, mime: "text/html" }, "rows from before every type was kept were HTML pages; each source keeps its own newest month; the URL is the newest host variant, on https");
  assert.equal(lines.find((l) => l.url === "https://e.org/c").wb, "2020-05");
  assert.equal(lines.find((l) => l.url === "https://e.org/a").sm, "2026-11");
  assert.equal(lines.find((l) => l.url === "https://e.org/d").sm, true, "a sitemap URL with no lastmod");
  assert.equal(capped, false);
  const small = mergeSources(cc, wb, 2, sm);
  assert.equal(small.capped, true);
  assert.deepEqual(small.lines.map((l) => l.cc !== null), [true, true], "past the cap, the pages cloneable now are kept first");
  const st = memStore();
  const meta = await writeArchive(st, { domain: "e.org", runId: "r2", listedAt: "2026-11-18T00:00:00Z", crawls: ["CC-2"], cap: 100, ccCapped: false, wayback: { state: "complete", rows: 4, kept: 4, requests: 1, note: null, resume: null }, sitemap: { state: "complete", files: 1, urls: 2, skipped: 0, errors: 0, missing: 0, robots: "read", note: null } }, cc, wb, sm);
  assert.equal(meta.source, "cc+wayback+sitemap");
  assert.equal(meta.urls, 4);
  assert.deepEqual((await readArchive(st, "e.org", "r2")).map((l) => l.url), ["https://e.org/a", "https://e.org/b", "https://e.org/c", "https://e.org/d"]);
  for (const f of ["meta.json", "urls.jsonl.gz", "cc.jsonl.gz", "wb.jsonl.gz", "sm.jsonl.gz"]) assert.ok(st.m.has(`corpora/e.org/archive/r2/${f}`), f);
});

await t("query variants fold into a listed bare page; a query page with no bare page stays its own", () => {
  const P = "https://paulgraham.com/";
  const row = (url, month) => [pageIdentity(url), url, month];
  const wb = [
    row(`${P}makersschedule.html`, "2020-01"),
    row(`${P}makersschedule.html?123`, "2024-05"),
    row(`${P}distraction.html?arc`, "2023-01"),
    row(`${P}distraction.html`, "2019-01"),
    row(`${P}distraction.html?viewfullsite=1`, "2018-01"),
    row(`${P}item.php?id=7`, "2022-01"),
    row(`${P}item.php?id=8`, "2022-02"),
    row(`${P}search`, "2021-01"),
    row(`${P}search?q=startups`, "2022-01"),
    row(`${P}search?q=essays`, "2025-01"),
  ];
  const { lines, bySource } = mergeSources([], wb, 100);
  const by = Object.fromEntries(lines.map((l) => [l.url, l]));
  assert.deepEqual(Object.keys(by).sort(), [`${P}distraction.html`, `${P}item.php?id=7`, `${P}item.php?id=8`, `${P}makersschedule.html`, `${P}search`]);
  assert.deepEqual([by[`${P}makersschedule.html`].v, by[`${P}makersschedule.html`].wb], [1, "2024-05"], "the bare page keeps the family's newest capture");
  assert.deepEqual([by[`${P}distraction.html`].v, by[`${P}distraction.html`].wb], [2, "2023-01"]);
  assert.equal(by[`${P}item.php?id=7`].v, undefined, "no bare page listed: the query names the page");
  assert.equal(by[`${P}search`].v, 2, "the heuristic's known cost: a search family is one page");
  assert.equal(bySource.distinct, 5);
});

await t("the page URL published is a real one: https when any source had it, the newest host variant", () => {
  const { lines } = mergeSources(
    [["e.org/a", "http://www.e.org/a", "2025-01", "CC"]],
    [[pageIdentity("https://e.org/a"), "https://e.org/a", "2020-01"], [pageIdentity("http://e.org:80/a"), "http://e.org/a", "2026-06"]],
    10
  );
  assert.deepEqual(lines.map((l) => l.url), ["https://e.org/a"], "e.org is the newest variant (2026-06), and https was listed");
  const only = mergeSources([["e.org/b", "http://www.e.org/b", "2025-01", "CC"]], [], 10);
  assert.equal(only.lines[0].url, "http://www.e.org/b", "never upgraded to https when no source listed it");
});

// ---------- versions that accumulate ----------

const doc = (url, text, capturedAt, words = 30) => ({ url, title: url, text, capturedAt, crawl: `CC-${capturedAt.slice(0, 7)}`, words });
const body = (s) => `${s} `.repeat(40);
const gzLines = (buf) => gunzipSync(buf).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

await t("versions accumulate: a second run adds, a newer capture replaces, an unchanged page is not duplicated", async () => {
  const st = memStore();
  const v1 = await publishVersion(st, {
    domain: "e.org", previous: null, capped: false, scope: [],
    docs: [doc("https://e.org/a", body("alpha"), "2026-01-01T00:00:00Z"), doc("https://e.org/b?ref=x", body("beta"), "2026-01-01T00:00:00Z"), doc("https://e.org/same", body("alpha"), "2026-01-01T00:00:00Z")],
  });
  assert.equal(v1.docs, 2, "identical texts dropped, as before");
  const v1Files = new Map([...st.m].filter(([k]) => k.startsWith("corpora/e.org/v1/")));
  const v2 = await publishVersion(st, {
    domain: "e.org", previous: 1, capped: true, scope: ["/news/"],
    docs: [
      doc("https://e.org/a", body("alpha"), "2026-01-01T00:00:00Z"), // refetched, unchanged
      doc("https://www.e.org/b", body("beta two"), "2026-06-01T00:00:00Z"), // newer capture of b
      doc("https://e.org/news/c", body("gamma"), "2026-06-01T00:00:00Z"), // new
    ],
  });
  const manifest = gzLines(st.m.get("corpora/e.org/v2/manifest.jsonl.gz"));
  assert.deepEqual(manifest.map((m) => m.url), ["https://e.org/a", "https://www.e.org/b", "https://e.org/news/c"]);
  assert.equal(new Set(manifest.map((m) => m.id)).size, 3);
  assert.equal(manifest[1].id, docId(body("beta two")), "the newer capture replaced the older");
  assert.equal(manifest.filter((m) => m.url.includes("/a")).length, 1, "the unchanged page once");
  assert.deepEqual([v2.previous, v2.added, v2.replaced, v2.carried, v2.docs], [1, 1, 2, 0, 3]);
  // The layout as agreed: meta's agreed keys first and in order, manifest keys in order, pointers right.
  const meta = JSON.parse(st.m.get("corpora/e.org/v2/meta.json").toString());
  assert.deepEqual(Object.keys(meta).slice(0, 10), ["layout", "domain", "version", "builtAt", "docs", "words", "tokensEst", "sources", "crawls", "capped"]);
  assert.deepEqual(Object.keys(meta).slice(10), ["previous", "carried", "added", "replaced", "scopes", "latestCapture", "earliestCapture"]);
  assert.equal(meta.layout, 1);
  assert.deepEqual(meta.scopes, [[], ["/news/"]], "the whole-domain first run and this scope");
  assert.equal(meta.latestCapture, "2026-06");
  for (const m of manifest) {
    assert.deepEqual(Object.keys(m), ["id", "url", "title", "capturedAt", "source", "crawl", "words", "tokensEst", "shard", "line", "capturedUrl"]);
    const t = gzLines(st.m.get(`corpora/e.org/v2/text/${String(m.shard).padStart(5, "0")}.jsonl.gz`))[m.line];
    assert.deepEqual(Object.keys(t), ["id", "url", "title", "text"]);
    assert.equal(t.id, m.id);
    assert.equal(createHash("sha256").update(t.text).digest("hex").slice(0, 16), m.id);
  }
  for (const [k, v] of v1Files) assert.ok(st.m.get(k).equals(v), `${k} untouched`);
  // A third run that carries everything: old documents come forward, a tracking URL canonicalised.
  const v3 = await publishVersion(st, { domain: "e.org", previous: 2, capped: false, scope: ["/news/"], docs: [doc("https://e.org/d", body("delta"), "2026-07-01T00:00:00Z")], shardBytes: 400 });
  const m3 = gzLines(st.m.get("corpora/e.org/v3/manifest.jsonl.gz"));
  assert.deepEqual(m3.map((m) => m.url), ["https://e.org/a", "https://www.e.org/b", "https://e.org/news/c", "https://e.org/d"]);
  assert.deepEqual([v3.carried, v3.added, v3.replaced], [3, 1, 0]);
  assert.ok(Math.max(...m3.map((m) => m.shard)) >= 2, "shards cut while carrying");
  assert.deepEqual(JSON.parse(st.m.get("corpora/e.org/v3/meta.json").toString()).scopes, [[], ["/news/"]]);
  // What the next listing skips: every page held, at its capture.
  const held = await heldCaptures(st, "e.org", 3);
  assert.equal(held.get(pageIdentity("https://e.org/b?utm_source=z")), "2026-06-01T00:00:00Z");
});

await t("a failed run changes nothing: no meta.json for the new version, the old one byte for byte", async () => {
  const st = memStore();
  await publishVersion(st, { domain: "e.org", previous: null, capped: false, scope: [], docs: [doc("https://e.org/a", body("alpha"), "2026-01-01T00:00:00Z")] });
  const before = new Map(st.m);
  const failing = { ...st, write: async (p, d) => { if (p.endsWith("meta.json")) throw new Error("the store failed"); return st.write(p, d); } };
  await assert.rejects(publishVersion(failing, { domain: "e.org", previous: 1, capped: false, scope: [], docs: [doc("https://e.org/b", body("beta"), "2026-02-01T00:00:00Z")] }), /the store failed/);
  assert.equal(st.m.has("corpora/e.org/v2/meta.json"), false, "readers never see the half-written version");
  for (const [k, v] of before) assert.ok(st.m.get(k).equals(v));
  // Building on a version that is not whole is refused, not guessed.
  await assert.rejects(publishVersion(st, { domain: "e.org", previous: 2, capped: false, scope: [], docs: [doc("https://e.org/c", body("c"), "2026-02-01T00:00:00Z")] }), /not whole/);
});

// ---------- rules in code ----------

await t("source guards: one honest User-Agent, Wayback through archiveGet, allowlist first, one queue", () => {
  // Every file that talks to the archives. (text.ts, the search's page-text fetcher, sends a browser
  // User-Agent to live sites; it never reads the archives and is outside this rule.)
  const SRC_DIR = new URL("../src/", import.meta.url);
  const files = ["domains.ts", "clone.ts", "listing.ts", "domainMap.ts", "objectStore.ts"];
  assert.ok(readdirSync(SRC_DIR).includes("listing.ts"));
  for (const f of files) {
    const s = readFileSync(new URL(String(f), SRC_DIR), "utf8");
    assert.equal(/Mozilla\/|AppleWebKit|Chrome\/\d|Safari\/\d|Gecko\//.test(s), false, `no browser User-Agent string in ${f}`);
  }
  const LIST = readFileSync(new URL("../src/listing.ts", import.meta.url), "utf8");
  assert.equal(/\bfetch\(/.test(LIST), false, "every request through archiveGet");
  assert.deepEqual([...new Set([...LIST.matchAll(/https:\/\/[a-z0-9.-]+/g)].map((m) => m[0]))], ["https://web.archive.org"]);
  const MAP = readFileSync(new URL("../src/domainMap.ts", import.meta.url), "utf8");
  assert.equal(/\bfetch\(|archiveGet|https:\/\//.test(MAP), false, "the map reads only the bucket");
  const INDEX = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  for (const name of ["domainList", "domainFacets"]) {
    const c = INDEX.slice(INDEX.indexOf(`export const ${name} = onCall`));
    assert.match(c.slice(c.indexOf("async (request) => {") + 20).trim().split("\n")[0], /^requireAllowed\(/, name);
  }
  assert.match(INDEX, /const list = req\.data\?\.kind === "list";/, "the listing runs on the cloner's worker");
  assert.equal(/export const domainList\w*Worker/.test(INDEX), false, "no second task worker for the listing");
  // The cap is a count of files at the merge; the walkers have their own bounds in rows.
  assert.equal(/LIST_CAP_MAX/.test(LIST), false, "the 500,000 walk cap is gone");
  assert.match(LIST, /LIST_CAP_DEFAULT = 10_000_000/);
  // A listing is compared with the current one before the merge is asked for.
  const dec = LIST.slice(LIST.indexOf("export async function finishDecision"));
  assert.ok(dec.indexOf("holdReason(prev, run.wb, run.sm)") > 0 && dec.indexOf("holdReason(prev, run.wb, run.sm)") < dec.indexOf("await ask("), "held before the merge is asked for");
  const fin = LIST.slice(LIST.indexOf('if (run.phase === "finishing") {'), LIST.indexOf('if (run.phase === "merging") {'));
  assert.equal(/removePrefix\(|writeArchive\(|mergeSources\(/.test(fin), false, "the finishing stage writes nothing and merges nothing in process");
  // Only giveUp splits, and the check for a failure to connect comes before it.
  const step = LIST.slice(LIST.indexOf("export async function waybackStep"), LIST.indexOf("async function giveUp"));
  assert.ok(step.indexOf("e.unreachable") > 0 && step.indexOf("e.unreachable") < step.indexOf("return giveUp("), "the connection check comes first");
});

// Step 2a's cases (every file type) live in their own file and run here, since package.json is left
// alone in this change; that file exits non-zero on any failure.
await import("./filetypes.cases.mjs");
// Step 2c's cases (the listing uses corpusMerge), likewise.
await import("./mergewire.cases.mjs");

await leaseCases(t);
await wbJobCases(t);

await hangupCases(t);

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall listing tests pass");
