// The corpus cloner's plan and estimate (PLAN, "Step 5c", item 2), offline: a hand listing merged by
// the real merge, a corpus version published by the real publish, and the generated fda.gov-shaped
// listing for a real-shaped estimate.
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { runMerge } from "../lib/merge/merge.js";
import { dirStore } from "../lib/merge/store.js";
import { _forget } from "../lib/facets/answer.js";
import * as F from "../lib/vendor/facets.js";
import { LINE_COLUMNS, rowsOfFiles } from "../lib/facets/rows.js";
import { writePart as cWritePart, publishParts } from "../lib/vendor/publish.js";
import { planSelection, ASK_FILES, REFUSE_FILES, CC_PER_SECOND } from "../lib/clone/plan.js";
import { checkSelection, estimateClone, readPlan } from "../lib/clone/estimate.js";
import { genListing } from "../scripts/listing-gen.mjs";
import { writePart } from "./fixtures.mjs";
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

const W = (x) => `crawl-data/CC-MAIN-2024-10/segments/1/warc/${x}.warc.gz`;
const D = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
/** A listing of e.gov with one file of every kind the plan decides. */
function handListing(dir) {
  writePart(dir, "cc", 0, [
    ["e.gov/a/p1", "https://e.gov/a/p1", "2024-03", "CC-MAIN-2024-10", "text/html", "200", 5000, D, W("a"), 100],
    ["e.gov/a/big.pdf", "https://e.gov/a/big.pdf", "2024-03", "CC-MAIN-2024-10", "application/pdf", "200", 6_000_000, D, W("a"), 200],
    ["e.gov/a/img.png", "https://e.gov/a/img.png", "2024-03", "CC-MAIN-2024-10", "image/png", "200", 900, D, W("a"), 300],
    ["e.gov/a/old", "http://e.gov/a/old", "2019-01", "CC-MAIN-2019-04"],
    ["e.gov/b/p3", "https://e.gov/b/p3", "2024-03", "CC-MAIN-2024-10", "text/html", "200", 4000, D, W("b"), 400],
    ["e.gov/b/notes.txt", "https://e.gov/b/notes.txt", "2024-03", "CC-MAIN-2024-10", "text/plain", "200", 1200, D, W("b"), 500],
    ["e.gov/b/r.pdf", "https://e.gov/b/r.pdf", "2024-03", "CC-MAIN-2024-10", "application/pdf", "200", 30000, D, W("b"), 600],
  ]);
  writePart(dir, "wb", 0, [["e.gov/a/wb1", "https://e.gov/a/wb1", "2016-05", "20160501000000", "https://e.gov/a/wb1", "text/html", 3000]]);
  writePart(dir, "sm", 0, [["e.gov/a/sm1", "https://e.gov/a/sm1", "2024-09"]]);
}

async function listed(make, name) {
  const dir = mkdtempSync(join(tmpdir(), `plan-${name}-`));
  await make(join(dir, "corpora", "e.gov", "archive", "r1", "parts"));
  const st = dirStore(dir);
  await runMerge(st, { input: "corpora/e.gov/archive/r1/parts/", output: "corpora/e.gov/archive/r1/", domain: "e.gov", runId: "r1", threads: 2, memoryGb: 2 });
  return st;
}

const doc = (url, capturedAt) => ({ url, title: "t", text: `${url} ${"word ".repeat(30)}`, capturedAt, crawl: "CC-MAIN-2024-20", words: 31 });
async function corpusHolding(docs) {
  const st = memStore();
  await cWritePart(st, { domain: "e.gov", part: "h1", docs });
  const m = await publishParts(st, { domain: "e.gov", previous: null, part: "h1", capped: false, scope: [] });
  return { st, version: m.version };
}

const hand = await listed(handListing, "hand");

await t("the plan: every file is fetched from one tier or skipped for one stated reason, and the counts add up", async () => {
  _forget();
  const { st, version } = await corpusHolding([doc("https://e.gov/b/p3", "2024-05-02T00:00:00Z")]);
  const r = await estimateClone({ listingStore: hand, corpus: st, domain: "e.gov", listing: "r1", version, selection: {}, id: "e1" });
  assert.ok(!("refused" in r), r.refused);
  const e = r.estimate;
  assert.deepEqual(r.cc.map((x) => x.key).sort(), ["e.gov/a/p1", "e.gov/b/notes.txt", "e.gov/b/r.pdf"]);
  assert.deepEqual(r.cc.find((x) => x.key === "e.gov/a/p1"), { key: "e.gov/a/p1", file: W("a"), offset: 100, length: 5000, crawl: "CC-MAIN-2024-10", month: "2024-03", cls: "page" });
  assert.deepEqual(r.wb.map((x) => [x.key, x.ts, x.original]), [["e.gov/a/wb1", "20160501000000", "https://e.gov/a/wb1"]]);
  assert.deepEqual(e.skipped, { notText: 1, tooLarge: 1, held: 1, noLocator: 1, noCapture: 1 });
  assert.equal(e.files, 3 + 1 + 5);
  assert.deepEqual(e.fetch.cc.byClass, { page: 1, text: 1, document: 1 });
  assert.equal(e.fetch.cc.bytes, 5000 + 1200 + 30000);
  assert.equal(e.verdict, "ok");
  assert.equal(e.mode, "files");
  assert.match(e.sentence, /^4 documents to read: 3 from Common Crawl .*, 1 from the Wayback Machine on the mini/);
  // The written plan is the plan returned.
  const back = await readPlan(st, "e.gov", "e1");
  assert.deepEqual([back.cc, back.wb], [r.cc, r.wb]);
  assert.equal(back.estimate.version, version);
});

await t("the plan: a capture older than the held one's month is fetched; held at the same or a newer month is skipped", async () => {
  _forget();
  const { st, version } = await corpusHolding([doc("https://e.gov/b/p3", "2024-03-01T00:00:00Z"), doc("https://e.gov/a/p1", "2024-02-28T00:00:00Z")]);
  const r = await estimateClone({ listingStore: hand, corpus: st, domain: "e.gov", listing: "r1", version, selection: {}, id: "e2" });
  assert.ok(!r.cc.some((x) => x.key === "e.gov/b/p3"), "held in the same month");
  assert.ok(r.cc.some((x) => x.key === "e.gov/a/p1"), "held from an older month: fetched again");
});

await t("control: a selection all held plans nothing", async () => {
  _forget();
  const all = ["https://e.gov/a/p1", "https://e.gov/b/p3", "https://e.gov/b/notes.txt", "https://e.gov/b/r.pdf", "https://e.gov/a/wb1"];
  const { st, version } = await corpusHolding(all.map((u) => doc(u, "2025-01-01T00:00:00Z")));
  const r = await estimateClone({ listingStore: hand, corpus: st, domain: "e.gov", listing: "r1", version, selection: {}, id: "e3" });
  assert.deepEqual([r.cc.length, r.wb.length, r.estimate.skipped.held, r.estimate.mode], [0, 0, 5, "files"]);
  assert.match(r.estimate.sentence, /^0 documents to read/);
});

await t("the selection: a scope reads its paths on every host; the map's within reads its tiles exactly", async () => {
  _forget();
  const st = memStore();
  const r = await estimateClone({ listingStore: hand, corpus: st, domain: "e.gov", listing: "r1", version: null, selection: { scope: ["/b/"] }, id: "e4" });
  assert.deepEqual(r.cc.map((x) => x.key).sort(), ["e.gov/b/notes.txt", "e.gov/b/p3", "e.gov/b/r.pdf"]);
  assert.equal(r.estimate.files, 3);
  const w = await estimateClone({ listingStore: hand, corpus: st, domain: "e.gov", listing: "r1", version: null, selection: { within: [[[{ k: "url", d: 2, v: "e.gov/a/p1" }]]] }, id: "e5" });
  assert.ok(!("refused" in w), w.refused);
  assert.deepEqual([w.estimate.files, w.cc.map((x) => x.key)], [1, ["e.gov/a/p1"]]);
  assert.deepEqual(checkSelection({ scope: ["b/"] }), { refused: "a scope is up to 50 paths, each starting with /" });
  assert.ok("refused" in checkSelection({ scope: ["/b/"], within: [] }));
  assert.deepEqual(checkSelection({}), {});
});

await t("Common Crawl only: a Wayback-only file is left for later, not planned and not skipped; the rest is the plan of both archives", async () => {
  _forget();
  const st = memStore();
  const both = await estimateClone({ listingStore: hand, corpus: st, domain: "e.gov", listing: "r1", version: null, selection: { scope: ["/a/"] }, id: "both1" });
  const cco = await estimateClone({ listingStore: hand, corpus: st, domain: "e.gov", listing: "r1", version: null, selection: { scope: ["/a/"], sources: "cc" }, id: "cco1" });
  assert.ok(!("refused" in both) && !("refused" in cco));
  // Positive control: the scope does hold a Wayback-only file to leave out.
  assert.deepEqual(both.wb.map((x) => x.key), ["e.gov/a/wb1"]);
  assert.deepEqual(cco.wb, []);
  assert.deepEqual(cco.cc, both.cc);
  assert.equal(cco.estimate.fetch.wayback.docs, 0);
  assert.equal(cco.estimate.fetch.wayback.later, 1);
  assert.equal(both.estimate.fetch.wayback.later, undefined);
  assert.deepEqual(cco.estimate.skipped, both.estimate.skipped);
  assert.equal(cco.estimate.files, both.estimate.files);
  assert.deepEqual(cco.estimate.selection, { scope: ["/a/"], sources: "cc" });
  assert.match(cco.estimate.sentence, /^1 documents to read, all from Common Crawl \(about [\d.]+ hours, [\d.]+ if it refuses a quarter of them as it did on 2026-11-25\); 1 only the Wayback Machine holds are left for a later run; \d+ of the \d+ files skipped$/);
  assert.doesNotMatch(cco.estimate.sentence, /on the mini/);
  // The check: "cc" kept with a scope, a zoom or alone; anything else refused, never widened to both archives.
  assert.deepEqual(checkSelection({ scope: ["/a/"], sources: "cc" }), { scope: ["/a/"], sources: "cc" });
  assert.deepEqual(checkSelection({ sources: "cc" }), { sources: "cc" });
  assert.deepEqual(checkSelection({ scope: [], sources: "cc" }), { sources: "cc" });
  for (const bad of ["wb", "both", "", 1, ["cc"]]) assert.ok("refused" in checkSelection({ scope: ["/a/"], sources: bad }), String(bad));
  // A start must name the estimate's own sources.
  const { checkStart } = await import("../lib/clone/start.js");
  const read = async () => ({ ...cco.estimate, id: "cco1" });
  assert.ok("ok" in (await checkStart({ domain: "e.gov", selection: { scope: ["/a/"], sources: "cc" }, estimate: "cco1" }, read)));
  const r = await checkStart({ domain: "e.gov", selection: { scope: ["/a/"] }, estimate: "cco1" }, read);
  assert.match(r.refused, /is for another selection/);
});

await t("no drift: the plan's \"not text\" is the map's nottext, file for file", async () => {
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const st = await listed((d) => genListing(d, { scale: 0.002 }), "gen-nt");
  _forget();
  const r = await estimateClone({ listingStore: st, corpus: memStore(), domain: "e.gov", listing: "r1", version: null, selection: {}, id: "nt" });
  const { readdirSync } = await import("node:fs");
  const base = join(st.describe.slice(4), "corpora/e.gov/archive/r1/files");
  const files = readdirSync(base).map((f) => `'${join(base, f)}'`).join(", ");
  const rows = rowsOfFiles((await c.runAndReadAll(`SELECT ${LINE_COLUMNS.join(", ")} FROM read_parquet([${files}])`)).getRows().map((x) => Object.fromEntries(LINE_COLUMNS.map((k, i) => [k, x[i]]))));
  const mapNotText = rows.filter((row) => F.valuesOf(row, { k: "text", d: 1 }, null)[0] === F.NOT_TEXT).length;
  assert.ok(mapNotText > 0);
  assert.equal(r.estimate.skipped.notText, mapNotText);
  assert.equal(r.estimate.files, rows.length);
});

await t("the verdict: ask above ASK_FILES, refuse above REFUSE_FILES, each a sentence; the tunables' hours", async () => {
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const base = join(hand.describe.slice(4), "corpora/e.gov/archive/r1/files");
  const { readdirSync } = await import("node:fs");
  const files = readdirSync(base).map((f) => join(base, f));
  const run = (askFiles, refuseFiles) => planSelection({ c, files, domain: "e.gov", listing: "r1", artifact: 3, selection: {}, held: new Map(), askFiles, refuseFiles });
  assert.equal((await run(10, 20)).estimate.verdict, "ok");
  const ask = (await run(3, 20)).estimate;
  assert.deepEqual([ask.verdict, /more than 3: confirm to start$/.test(ask.sentence)], ["ask", true]);
  const no = (await run(1, 3)).estimate;
  assert.equal(no.verdict, "refuse");
  assert.match(no.sentence, /^this selection has 5 documents to read, more than one request may ask for \(3,/);
  // The tunables, in hours at our pace: about 4 and 40.
  assert.deepEqual([Math.round(ASK_FILES / CC_PER_SECOND / 3600), Math.round(REFUSE_FILES / CC_PER_SECOND / 3600)], [4, 41]);
});

await t("a listing without locators (before artifact version 3): a small selection walks the index and says so; a large one is refused", async () => {
  const st = await listed((d) => genListing(d, { scale: 0.0005, locator: false }), "noloc");
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const { readdirSync } = await import("node:fs");
  const base = join(st.describe.slice(4), "corpora/e.gov/archive/r1/files");
  const files = readdirSync(base).map((f) => join(base, f));
  const r = await planSelection({ c, files, domain: "e.gov", listing: "r1", artifact: 2, selection: {}, held: new Map() });
  assert.equal(r.estimate.fetch.cc.docs, 0);
  assert.ok(r.estimate.skipped.noLocator > 0 && r.estimate.skipped.noLocator <= 2_000);
  assert.deepEqual([r.estimate.mode, r.estimate.verdict], ["index-walk", "ok"]);
  assert.match(r.estimate.sentence, /found by walking Common Crawl's index/);
  // The same files in a version-3 listing: rows carried without a locator are skipped, not walked.
  const v3 = await planSelection({ c, files, domain: "e.gov", listing: "r1", artifact: 3, selection: {}, held: new Map() });
  assert.equal(v3.estimate.mode, "files");
  const big = await import("../lib/clone/plan.js");
  assert.equal(big.FALLBACK_MAX, 2_000);
});

await t("a real-shaped estimate: the generated fda.gov listing, whole and by scope", async () => {
  const st = await listed((d) => genListing(d, { scale: 0.01 }), "fda");
  _forget();
  const r = await estimateClone({ listingStore: st, corpus: memStore(), domain: "e.gov", listing: "r1", version: null, selection: {}, id: "fda" });
  const e = r.estimate;
  console.log(`     estimate (fda.gov shape at 1%): ${JSON.stringify({ files: e.files, cc: e.fetch.cc, wayback: e.fetch.wayback, skipped: e.skipped, verdict: e.verdict })}`);
  console.log(`     ${e.sentence}`);
  assert.equal(e.files, e.fetch.cc.docs + e.fetch.wayback.docs + Object.values(e.skipped).reduce((a, b) => a + b, 0));
  assert.ok(e.fetch.cc.refused.retried > e.fetch.cc.hours && e.fetch.cc.refused.slowest > e.fetch.cc.refused.retried);
});

await t("an estimate's overlay: held-elsewhere keys dropped from both sources, publisher addresses on Wayback items, the counts and sentence follow", async () => {
  const { applyOverlay } = await import("../lib/clone/estimate.js");
  const wb = (k) => ({ key: k, url: `https://e.gov/${k}`, ts: "20060101000000", original: `https://e.gov/${k}`, month: "2006-01", cls: "document" });
  const cc = (k) => ({ key: k, file: "f", offset: 0, length: 1, crawl: "CC-MAIN-2012", month: "2012-01", cls: "document" });
  const out = { estimate: { fetch: { cc: { docs: 2 }, wayback: { docs: 3 } }, sentence: "plan" }, cc: [cc("c1"), cc("held2")], wb: [wb("w1"), wb("held1"), wb("w3")] };
  applyOverlay(out, { name: "device-wayback", rows: new Map([["held1", { skip: "held as x" }], ["held2", { skip: "held as y" }], ["w1", { primary: ["https://www.pub.gov/W1.pdf", "ftp://no", "https://e.gov/w1"] }], ["w3", {}]]) });
  assert.deepEqual(out.wb.map((x) => x.key), ["w1", "w3"]);
  assert.deepEqual(out.cc.map((x) => x.key), ["c1"]);
  assert.deepEqual(out.wb[0].primary, ["https://www.pub.gov/W1.pdf", "https://e.gov/w1"], "only web addresses, in order");
  assert.equal(out.wb[1].primary, undefined);
  assert.deepEqual([out.estimate.fetch.cc.docs, out.estimate.fetch.wayback.docs], [1, 2]);
  assert.deepEqual(out.estimate.overlay, { name: "device-wayback", skipped: 2, primary: 1 });
  assert.match(out.estimate.sentence, /overlay device-wayback: 2 dropped as held under another address, 1 with the publisher's own addresses/);
  // Another reason is said as it is, never as "held", and each reason has its own count.
  const two = { estimate: { fetch: { cc: { docs: 0 }, wayback: { docs: 4 } }, sentence: "plan" }, cc: [], wb: [wb("a"), wb("b"), wb("c"), wb("d")] };
  const again = "asked for on 2026-12-05 at the same capture and not kept";
  applyOverlay(two, { name: "o", rows: new Map([["a", { skip: "held as x" }], ["b", { skip: again }], ["c", { skip: again }]]) });
  assert.deepEqual([two.wb.map((x) => x.key), two.estimate.overlay.skipped], [["d"], 3]);
  assert.match(two.estimate.sentence, /overlay o: 2 dropped as asked for on 2026-12-05 at the same capture and not kept, 1 dropped as held under another address, 0 with/);
  const total = two.cc.length + two.wb.length;
  assert.ok(two.estimate.sentence.includes(`; ${total} left to read`), two.estimate.sentence);
  const sum = (o) => Object.values(o).reduce((a, n) => a + n, 0);
  assert.deepEqual([sum(two.estimate.fetch.cc.byClass), sum(two.estimate.fetch.wayback.byClass)], [two.cc.length, two.wb.length], "the classes are counted after the drops");
});

await t("a version's counts by source: origin counted apart, never as Common Crawl's; absent while none; the text page says where it came from", async () => {
  const { sourceCounts, sourcesAfter } = await import("../lib/vendor/clone-parts.js");
  assert.deepEqual(sourceCounts([{ source: "cc" }, {}, { source: "wayback" }]), { cc: 2, wayback: 1 });
  assert.deepEqual(sourceCounts([{ source: "origin" }, { source: "cc" }]), { cc: 1, wayback: 0, origin: 1 });
  assert.deepEqual(sourcesAfter({ cc: 5, wayback: 2 }, [{ source: "cc" }], [{ source: "origin" }, { source: "origin" }, { source: "wayback" }]), { cc: 4, wayback: 3, origin: 2 });
  assert.deepEqual(sourcesAfter({ cc: 5, wayback: 2, origin: 1 }, [{ source: "origin" }], []), { cc: 5, wayback: 2 });
  const { archiveAddress } = await import("../lib/text/pages.js");
  const a = archiveAddress({ source: "origin", capturedAt: "2026-12-22T12:00:00Z", url: "https://www.accessdata.fda.gov/cdrh_docs/pdf/K990693.pdf", crawl: "" });
  assert.equal(a.href, "https://www.accessdata.fda.gov/cdrh_docs/pdf/K990693.pdf");
  assert.match(a.label, /publisher's own site/);
});

await t("an overlay's item: a Wayback document moves to the item plan (no replay job), checked; a bad item is refused; the estimate says so", async () => {
  const { applyOverlay, itemOf } = await import("../lib/clone/estimate.js");
  const wb = (k) => ({ key: k, url: `https://e.gov/${k}`, ts: "20060101000000", original: `https://e.gov/${k}`, month: "2006-01", cls: "document" });
  const it = (f) => ({ id: "K000019.pdf", file: `${f}.pdf`, text: `${f}_djvu.txt`, at: "2024-05-18T21:35:04Z" });
  const out = { estimate: { fetch: { cc: { docs: 0 }, wayback: { docs: 4 } }, sentence: "plan" }, cc: [], wb: [wb("a"), wb("b"), wb("c"), wb("d")] };
  applyOverlay(out, { name: "items", rows: new Map([["a", { item: it("K1") }], ["b", { item: it("K2"), primary: ["https://p.gov/b"] }], ["c", { primary: ["https://p.gov/c"] }], ["d", { item: { ...it("K4"), file: "../x" } }]]) });
  assert.deepEqual(out.wb.map((x) => x.key), ["c", "d"], "an item wins over primary; a bad item leaves the document where it was");
  assert.deepEqual(out.items.map((x) => [x.key, x.url, x.item, x.file, x.text, x.at, x.month, x.cls]), [
    ["a", "https://e.gov/a", "K000019.pdf", "K1.pdf", "K1_djvu.txt", "2024-05-18T21:35:04.000Z", "2024-05", "document"],
    ["b", "https://e.gov/b", "K000019.pdf", "K2.pdf", "K2_djvu.txt", "2024-05-18T21:35:04.000Z", "2024-05", "document"],
  ]);
  assert.deepEqual(out.estimate.fetch.item, { docs: 2, items: ["K000019.pdf"] });
  assert.equal(out.estimate.fetch.wayback.docs, 2);
  assert.deepEqual(out.estimate.overlay, { name: "items", skipped: 0, primary: 1, item: 2 });
  assert.match(out.estimate.sentence, /2 read instead from the text files of the Internet Archive item K000019\.pdf, in the cloud \(no replay job\)/);
  for (const bad of [null, {}, { ...it("K"), id: "a/b" }, { ...it("K"), id: "https://x" }, { ...it("K"), text: "/etc/x" }, { ...it("K"), file: "a/../b" }, { ...it("K"), text: "x?y" }, { ...it("K"), at: "soon" }]) assert.equal(itemOf(bad), null, JSON.stringify(bad));
  assert.deepEqual(itemOf({ ...it("K9"), file: "sub dir/K9.pdf" }), { id: "K000019.pdf", file: "sub dir/K9.pdf", text: "K9_djvu.txt", at: "2024-05-18T21:35:04.000Z" });
});

await t("an item's text: the cloud's answers by status; the document labelled item, its file the provenance; a stub not kept", async () => {
  const { fetchItemText, docFromItem, itemFileUrl, ITEM_UA } = await import("../lib/clone/item.js");
  assert.equal(itemFileUrl("K000019.pdf", "sub dir/K1_djvu.txt"), "https://archive.org/download/K000019.pdf/sub%20dir/K1_djvu.txt");
  const seen = [];
  const get = (status, body = "", headers = {}) => async (url, init) => {
    seen.push([url, init.headers["User-Agent"]]);
    if (status === "throw") throw Object.assign(new Error("t"), { name: "TimeoutError" });
    return { status, headers: { get: (k) => headers[k] ?? null }, arrayBuffer: async () => Buffer.from(body) };
  };
  const x = { item: "K000019.pdf", text: "K1_djvu.txt" };
  assert.deepEqual(await fetchItemText(x, get(200, "hello")), { text: "hello" });
  assert.deepEqual(seen[0], ["https://archive.org/download/K000019.pdf/K1_djvu.txt", ITEM_UA]);
  assert.match(ITEM_UA, /^googlong-corpus\/1 \(\+https:\/\/your-project-id\.web\.app\)$/);
  assert.ok("refused" in (await fetchItemText(x, get(429))));
  assert.ok("refused" in (await fetchItemText(x, get(503))));
  assert.match((await fetchItemText(x, get("throw"))).refused, /no answer in 60 s/);
  const drop = async () => ({ status: 200, headers: { get: () => null }, arrayBuffer: async () => { throw new TypeError("terminated"); } });
  assert.match((await fetchItemText(x, drop)).refused, /broke off \(terminated\)/, "a body that breaks off is asked again, not thrown");
  assert.match((await fetchItemText(x, get(403))).failed, /not openly downloadable/);
  assert.match((await fetchItemText(x, get(404))).failed, /status 404/);
  assert.match((await fetchItemText(x, get(200, "x", { "content-length": String(30 * 1024 * 1024) }))).failed, /over 20 MiB/);
  const it = { key: "e.gov/k1.pdf", url: "https://e.gov/k1.pdf", item: "K000019.pdf", file: "K1.pdf", text: "K1_djvu.txt", at: "2024-05-18T21:35:04.000Z", month: "2024-05", cls: "document" };
  const body = `510(k) Summary\r\n\fpage two ${Array.from({ length: 30 }, (_, i) => `w${i}`).join(" ")}   \n\n\n\nend`;
  const got = docFromItem(it, body);
  assert.equal(got.doc.source, "item");
  assert.equal(got.doc.url, "https://e.gov/k1.pdf");
  assert.equal(got.doc.capturedUrl, "https://archive.org/download/K000019.pdf/K1.pdf");
  assert.equal(got.doc.capturedAt, "2024-05-18T21:35:04.000Z");
  assert.equal(got.doc.title, "510(k) Summary");
  assert.equal(got.doc.engine, "ocr");
  assert.equal(got.doc.crawl, "");
  assert.ok(!/\r|\f|\n{3}/.test(got.doc.text));
  assert.equal(docFromItem({ ...it, text: "K1.txt" }, body).doc.engine, "text");
  assert.deepEqual(docFromItem(it, "K030303 has been converted to P020045/S5, approved on June 10, 2004."), { failed: "12 words of text" });
  const { sourceCounts, sourcesAfter } = await import("../lib/vendor/clone-parts.js");
  assert.deepEqual(sourceCounts([{ source: "item" }, { source: "origin" }, {}]), { cc: 1, wayback: 0, origin: 1, item: 1 });
  assert.deepEqual(sourcesAfter({ cc: 5, wayback: 2, item: 1 }, [{ source: "item" }], [{ source: "item" }, { source: "item" }]), { cc: 5, wayback: 2, item: 2 });
  assert.deepEqual(sourcesAfter({ cc: 5, wayback: 2, item: 1 }, [{ source: "item" }], []), { cc: 5, wayback: 2 });
  const { archiveAddress } = await import("../lib/text/pages.js");
  const a = archiveAddress({ source: "item", capturedAt: it.at, url: it.url, capturedUrl: got.doc.capturedUrl, crawl: "" });
  assert.equal(a.href, "https://archive.org/download/K000019.pdf/K1.pdf");
  assert.match(a.label, /Internet Archive item's file/);
});

await t("a plan's lines written in slices read back as the lines, whatever the slice", async () => {
  const { gzLines } = await import("../lib/clone/estimate.js");
  const { gunzipSync } = await import("node:zlib");
  const rows = Array.from({ length: 7 }, (_, i) => ({ key: `e.gov/${i}`, note: "é\n" }));
  const plain = rows.map((r) => JSON.stringify(r)).join("\n");
  for (const n of [1, 3, 7, 100]) assert.equal(gunzipSync(gzLines(rows, n)).toString("utf8"), plain, `slices of ${n}`);
  assert.equal(gunzipSync(gzLines([])).length, 0);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
