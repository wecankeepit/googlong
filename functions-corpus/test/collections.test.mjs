// The public collections beside Common Crawl and the Wayback Machine (PLAN, "A third source: the End of
// Term Web Archive"), offline: a made index read by the real collecting, a listing merged by the real merge.
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { runMerge } from "../lib/merge/merge.js";
import { dirStore } from "../lib/merge/store.js";
import { _forget } from "../lib/facets/answer.js";
import { writePart as cWritePart, publishParts } from "../lib/vendor/publish.js";
import { COLLECTION_PDF_MAX, collectionDir, readCollectionRecord } from "../lib/clone/captures.js";
import { collectionOfCrawl, collectionOfFile, collectionsFor, EOT } from "../lib/clone/collections.js";
import { blocksOf, capturesOf, collect } from "../lib/clone/collect.js";
import { estimateClone, readPlan } from "../lib/clone/estimate.js";
import { surtRange } from "../lib/vendor/domains.js";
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

const F = (crawl, x) => `crawl-data/${crawl}/segments/IA-000/warc/${x}~wbgrp-crawl002.us.archive.org~8443.warc.gz`;
const cdx = (key, ts, url, o = {}) => `${key} ${ts} ${JSON.stringify({ url, mime: "application/pdf", status: "200", digest: "sha1:X", length: "5000", offset: "100", filename: F("EOT-2016", "a"), "mime-detected": "application/pdf", ...o })}`;

/** A collection's bucket: each crawl's lines cut into blocks of `per`, with the summary that names them. */
function bucketOf(byCrawl, per = 2) {
  const files = new Map();
  for (const crawl of EOT.crawls) {
    const lines = byCrawl[crawl] ?? [];
    let body = Buffer.alloc(0);
    const summary = [];
    for (let i = 0; i < lines.length; i += per) {
      const b = gzipSync(lines.slice(i, i + per).join("\n") + "\n");
      summary.push([lines[i].split(" ").slice(0, 2).join(" "), "cdx-00000.cdxj.gz", body.length, b.length].join("\t"));
      body = Buffer.concat([body, b]);
    }
    files.set(`${EOT.index(crawl)}cluster.summary`, Buffer.from(summary.map((l) => `${l}\n`).join("")));
    files.set(`${EOT.index(crawl)}cdx-00000.cdxj.gz`, body);
  }
  const asked = [];
  const get = async (url, init) => {
    const r = /bytes=(\d+)-(\d+)/.exec(init.headers.Range ?? "");
    asked.push({ url, range: r ? [+r[1], +r[2]] : null, ua: init.headers["User-Agent"] });
    const b = files.get(url);
    if (!b) return new Response("no", { status: 404 });
    return r ? new Response(b.subarray(+r[1], +r[2] + 1), { status: 206 }) : new Response(b, { status: 200 });
  };
  return { get, asked };
}

const INDEX = {
  "EOT-2016": [
    cdx("gov,dot)/x.pdf", "20161201000000", "http://dot.gov/x.pdf"),
    cdx("gov,e)/a/big.pdf", "20161201000000", "http://www.e.gov/a/big.pdf", { length: String(COLLECTION_PDF_MAX + 1) }),
    cdx("gov,e)/a/gone.pdf", "20161201000000", "http://www.e.gov/a/gone.pdf", { mime: "text/html", "mime-detected": "text/html" }),
    cdx("gov,e)/a/moved.pdf", "20161201000000", "http://www.e.gov/a/moved.pdf", { mime: undefined, "mime-detected": undefined, status: "301" }),
    cdx("gov,e)/a/pic.png", "20161201000000", "http://www.e.gov/a/pic.png", { mime: "image/png", "mime-detected": "image/png" }),
    cdx("gov,e)/a/wb.pdf", "20161201000000", "http://www.e.gov/a/WB.pdf", { offset: "700" }),
    cdx("gov,e)/a/wb.pdf", "20161202000000", "http://www.e.gov/a/WB.pdf", { mime: "warc/revisit", offset: "900" }),
    cdx("gov,e,docs)/new/moved.pdf", "20161203000000", "http://docs.e.gov/new/moved.pdf", { offset: "800" }),
    cdx("gov,e,docs)/new/only.pdf?id=ab", "20161203000000", "http://docs.e.gov/new/only.pdf?id=AB"),
    cdx("gov,e-other)/a/wb.pdf", "20161201000000", "http://e-other.gov/a/WB.pdf"),
    cdx("gov,ex)/a/wb.pdf", "20161201000000", "http://ex.gov/a/WB.pdf"),
  ],
  "EOT-2008": [cdx("gov,e)/a/page", "20081001000000", "http://www.e.gov/a/page", { mime: "text/html", "mime-detected": "text/html", filename: F("EOT-2008", "p") }), cdx("gov,e)/a/wb.pdf", "20081001000000", "http://www.e.gov/a/WB.pdf", { filename: F("EOT-2008", "p") })],
};

await t("a record's file and a crawl name its collection; Common Crawl's name none; only .gov and .mil are covered", () => {
  assert.equal(collectionOfFile(F("EOT-2016", "a"))?.id, "eot");
  assert.equal(collectionOfFile("crawl-data/CC-MAIN-2024-10/segments/1/warc/a.warc.gz"), null);
  assert.equal(collectionOfFile("crawl-001/2008/08/08/0/1.arc.gz"), null);
  assert.deepEqual([collectionOfCrawl("EOT-2004")?.id, collectionOfCrawl("CC-MAIN-2016-50"), collectionOfCrawl(""), collectionOfCrawl(undefined)], ["eot", null, null, null]);
  assert.deepEqual(["fda.gov", "army.mil", "paulgraham.com", "gov.uk", "notgov"].map((d) => collectionsFor(d).length), [1, 1, 0, 0, 0]);
});

await t("the index: the block before the domain's first and every one inside its range; a broken line is refused", async () => {
  const L = (k, off) => `${k} 20160101000000\tcdx-1.gz\t${off}\t10`;
  const got = await blocksOf([L("gov,a)/", 0), L("gov,dot)/", 10), L("gov,e)/b", 20), L("gov,e,docs)/", 30), L("gov,e-other)/", 40), L("gov,ex)/", 50)], surtRange("e.gov"));
  assert.deepEqual(got.map((b) => b.offset), [10, 20, 30]);
  assert.deepEqual(await blocksOf([L("gov,a)/", 0), L("gov,z)/", 10)], surtRange("e.gov")), [{ file: "cdx-1.gz", offset: 0, length: 10 }], "the domain may stand inside the block before");
  assert.deepEqual(await blocksOf([L("gov,z)/", 10)], surtRange("e.gov")), []);
  await assert.rejects(blocksOf(["gov,e)/ 2016\t../../x\t0\t5"], surtRange("e.gov")), /not one/);
});

await t("the captures kept: a 200 with its own body that can hold text; never a revisit, a redirect, an image or a neighbour's", () => {
  const r = capturesOf(INDEX["EOT-2016"].join("\n"), surtRange("e.gov"), "EOT-2016");
  assert.equal(r.seen, 8);
  assert.deepEqual(r.rows.map((x) => [x.split("\t")[0], x.split("\t")[7]]), [["e.gov/a/big.pdf", "document"], ["e.gov/a/gone.pdf", "page"], ["e.gov/a/WB.pdf", "document"], ["docs.e.gov/new/moved.pdf", "document"], ["docs.e.gov/new/only.pdf?id=AB", "document"]]);
});

const dir = mkdtempSync(join(tmpdir(), "collections-"));
const st = dirStore(dir);
const readJson = async (p) => {
  const c = [];
  for await (const b of await st.open(p)) c.push(b);
  return JSON.parse(Buffer.concat(c).toString("utf8"));
};

await t("collecting: a refusal is asked again; a failure leaves no current index, and the retry reads only the crawls not yet written", async () => {
  const b = bucketOf(INDEX);
  let slow = 1;
  const flaky = async (url, init) => {
    if (url.includes("EOT-2008") && init.headers.Range) return new Response("SlowDown", { status: 503 });
    if (url.includes("EOT-2016") && init.headers.Range && slow-- > 0) return new Response("SlowDown", { status: 503 });
    return b.get(url, init);
  };
  await assert.rejects(collect({ store: st, collection: EOT, domain: "e.gov", run: "c1", get: flaky, pauseMs: 1 }), /answered 503, after 5 tries/);
  assert.equal(await st.size(`${collectionDir("e.gov", "eot")}current.json`), null);
  const again = bucketOf(INDEX);
  const r = await collect({ store: st, collection: EOT, domain: "e.gov", run: "c1", get: again.get, pauseMs: 1, now: () => Date.parse("2026-12-24T15:00:00Z") });
  assert.ok(!again.asked.some((x) => x.url.includes("EOT-2016")), "2016 was written before the failure");
  assert.ok(again.asked.every((x) => /^googlong-corpus\/1 /.test(x.ua)));
  assert.deepEqual(r.crawls.map((x) => [x.crawl, x.captures, x.kept]), [["EOT-2024", 0, 0], ["EOT-2020", 0, 0], ["EOT-2016", 8, 5], ["EOT-2012", 0, 0], ["EOT-2008", 2, 2], ["EOT-2004", 0, 0]]);
  assert.deepEqual([r.rows, r.addresses], [6, 6]);
  assert.deepEqual(await readJson(`${collectionDir("e.gov", "eot")}current.json`), r);
  await assert.rejects(collect({ store: st, collection: EOT, domain: "e.com", run: "c1", get: again.get }), /does not cover e\.com/);
});

await t("control: a domain the collection has nothing of is collected as nothing, not as a failure", async () => {
  const r = await collect({ store: dirStore(mkdtempSync(join(tmpdir(), "none-"))), collection: EOT, domain: "none.gov", run: "c1", get: bucketOf(INDEX).get, pauseMs: 1 });
  assert.deepEqual([r.rows, r.addresses], [0, 0]);
});

// The listing: one page in Common Crawl, and five files only the Wayback Machine holds.
writePart(join(dir, "corpora/e.gov/archive/r1/parts"), "cc", 0, [["e.gov/a/p1", "https://e.gov/a/p1", "2024-03", "CC-MAIN-2024-10", "text/html", "200", 5000, "D".repeat(32), "crawl-data/CC-MAIN-2024-10/segments/1/warc/a.warc.gz", 100]]);
const wbRow = (p, mime) => [`e.gov${p}`, `http://www.e.gov${p}`, "2010-05", "20100501000000", `http://www.e.gov${p}`, mime, 3000];
writePart(join(dir, "corpora/e.gov/archive/r1/parts"), "wb", 0, [wbRow("/a/WB.pdf", "application/pdf"), wbRow("/a/big.pdf", "application/pdf"), wbRow("/a/gone.pdf", "application/pdf"), wbRow("/a/old/moved.pdf", "application/pdf"), wbRow("/a/page", "text/html")]);
await runMerge(st, { input: "corpora/e.gov/archive/r1/parts/", output: "corpora/e.gov/archive/r1/", domain: "e.gov", runId: "r1", threads: 2, memoryGb: 2 });
const estimate = (o = {}) => {
  _forget();
  return estimateClone({ listingStore: st, corpus: o.corpus ?? memStore(), domain: "e.gov", listing: "r1", version: o.version ?? null, selection: o.selection ?? {}, id: o.id ?? "x", ...(o.overlay ? { overlay: { name: "o", rows: new Map(Object.entries(o.overlay)) } } : {}) });
};
const keys = (xs) => xs.map((x) => x.key).sort();

await t("the plan: what a collection holds of a Wayback-only file is a record to read in the cloud; a page where a PDF was, or a record over the limit, is not", async () => {
  const corpus = memStore();
  const r = await estimate({ corpus, id: "p1" });
  assert.deepEqual(keys(r.cc), ["e.gov/a/WB.pdf", "e.gov/a/p1", "e.gov/a/page"]);
  assert.deepEqual(keys(r.wb), ["e.gov/a/big.pdf", "e.gov/a/gone.pdf", "e.gov/a/old/moved.pdf"]);
  assert.deepEqual(r.cc.find((x) => x.key === "e.gov/a/WB.pdf"), { key: "e.gov/a/WB.pdf", file: F("EOT-2016", "a"), offset: 700, length: 5000, crawl: "EOT-2016", month: "2016-12", cls: "document" });
  assert.deepEqual(r.estimate.fetch.cc.collections, { eot: { name: "End of Term Web Archive", docs: 2, bytes: 10000 } });
  assert.deepEqual([r.estimate.fetch.cc.docs, r.estimate.fetch.wayback.docs, r.estimate.fetch.cc.byClass], [3, 3, { page: 2, document: 1 }]);
  assert.match(r.estimate.sentence, /^6 documents to read: 1 from Common Crawl and 2 from the End of Term Web Archive \(.*\), 3 from the Wayback Machine/);
  assert.deepEqual((await readPlan(corpus, "e.gov", "p1")).cc, r.cc);
});

await t("the plan of the cloud alone takes them too, and leaves the rest for later", async () => {
  const r = await estimate({ selection: { sources: "cc" } });
  assert.deepEqual([keys(r.cc), r.wb.length, r.estimate.fetch.wayback.later], [["e.gov/a/WB.pdf", "e.gov/a/p1", "e.gov/a/page"], 0, 3]);
  assert.match(r.estimate.sentence, /^3 documents to read, 1 from Common Crawl and 2 from the End of Term Web Archive .*; 3 only the Wayback Machine holds are left/);
});

await t("a document that moved is found where the publisher keeps it now, when an overlay names that address; one it drops is not looked for", async () => {
  const r = await estimate({ overlay: { "e.gov/a/old/moved.pdf": { primary: ["https://docs.e.gov/new/moved.pdf"] }, "e.gov/a/WB.pdf": { skip: "held as x" } } });
  assert.deepEqual([keys(r.cc), keys(r.wb)], [["e.gov/a/old/moved.pdf", "e.gov/a/p1", "e.gov/a/page"], ["e.gov/a/big.pdf", "e.gov/a/gone.pdf"]]);
  assert.equal(r.cc.find((x) => x.key === "e.gov/a/old/moved.pdf").offset, 800);
});

await t("a copy the corpus holds is not taken again: the Wayback Machine's newer one is offered instead", async () => {
  const corpus = memStore();
  await cWritePart(corpus, { domain: "e.gov", part: "h1", docs: [{ url: "http://www.e.gov/a/page", title: "t", text: "word ".repeat(30), capturedAt: "2008-10-01T00:00:00Z", crawl: "EOT-2008", words: 30 }] });
  const m = await publishParts(corpus, { domain: "e.gov", previous: null, part: "h1", capped: false, scope: [] });
  const r = await estimate({ corpus, version: m.version });
  assert.ok(!keys(r.cc).includes("e.gov/a/page"));
  assert.ok(keys(r.wb).includes("e.gov/a/page"));
});

await t("a document held where its publisher keeps it now, outside the selection, is not taken again", async () => {
  const corpus = memStore();
  await cWritePart(corpus, { domain: "e.gov", part: "h1", docs: [{ source: "origin", url: "https://docs.e.gov/new/moved.pdf", title: "t", text: "word ".repeat(30), capturedAt: "2026-12-23T00:00:00Z", crawl: "", words: 30 }] });
  const m = await publishParts(corpus, { domain: "e.gov", previous: null, part: "h1", capped: false, scope: [] });
  const overlay = { "e.gov/a/old/moved.pdf": { primary: ["https://docs.e.gov/new/moved.pdf"] } };
  const selection = { scope: ["/a/old/"], sources: "cc" };
  assert.deepEqual(keys((await estimate({ corpus, version: m.version, overlay, selection })).cc), []);
  assert.deepEqual(keys((await estimate({ overlay, selection })).cc), ["e.gov/a/old/moved.pdf"], "control: not held, it is taken");
});

await t("an address that differs only in case is the same file; one whose query differs in case is not", async () => {
  const o = (u) => ({ overlay: { "e.gov/a/old/moved.pdf": { primary: [u] } }, selection: { scope: ["/a/old/"] } });
  assert.equal((await estimate(o("https://docs.e.gov/NEW/Moved.PDF"))).cc.length, 1);
  assert.equal((await estimate(o("https://docs.e.gov/new/only.pdf?id=AB"))).cc.length, 1);
  assert.equal((await estimate(o("https://docs.e.gov/new/only.pdf?id=aB"))).cc.length, 0);
});

await t("control: a domain with nothing collected is planned as before", async () => {
  const d2 = mkdtempSync(join(tmpdir(), "collections-none-"));
  writePart(join(d2, "corpora/e.gov/archive/r1/parts"), "wb", 0, [wbRow("/a/WB.pdf", "application/pdf")]);
  const s2 = dirStore(d2);
  await runMerge(s2, { input: "corpora/e.gov/archive/r1/parts/", output: "corpora/e.gov/archive/r1/", domain: "e.gov", runId: "r1", threads: 2, memoryGb: 2 });
  _forget();
  const r = await estimateClone({ listingStore: s2, corpus: memStore(), domain: "e.gov", listing: "r1", version: null, selection: {}, id: "n" });
  assert.deepEqual([r.cc.length, keys(r.wb), "collections" in r.estimate.fetch.cc], [0, ["e.gov/a/WB.pdf"], false]);
});

await t("a record's body against the index's digest: the record's closing blank line is not part of the file; a cut or changed body differs", async () => {
  const { hasDigest, base32 } = await import("../lib/clone/whole.js");
  const { parseWarc } = await import("../lib/vendor/extract.js");
  const { createHash } = await import("node:crypto");
  // Published value: the SHA-1 of nothing, as Common Crawl's index writes it.
  assert.equal(base32(createHash("sha1").update("").digest()), "3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ");
  const file = Buffer.from("%PDF-1.4 a file\r\n%%EOF");
  const digest = base32(createHash("sha1").update(file).digest());
  const record = (body) => parseWarc(gzipSync(Buffer.concat([Buffer.from("WARC/1.0\r\nWARC-Type: response\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\n\r\n"), body, Buffer.from("\r\n\r\n")]))).body;
  assert.equal(record(file).length, file.length + 4, "the parser leaves the blank line on");
  assert.equal(hasDigest(record(file), digest), true);
  assert.equal(hasDigest(record(file), `sha1:${digest}`), true);
  assert.equal(hasDigest(file, digest), true);
  // A file that itself ends in a blank line is not cut short by the check.
  const ends = Buffer.from("text\r\n\r\n");
  assert.equal(hasDigest(record(ends), base32(createHash("sha1").update(ends).digest())), true);
  assert.equal(hasDigest(record(file.subarray(0, 15)), digest), false, "cut off");
  assert.equal(hasDigest(record(Buffer.from("%PDF-1.4 b file\r\n%%EOF")), digest), false, "another file");
});

await t("a record is read from the collection's own bucket, whole or not at all, and never through the AWS reader", async () => {
  const item = { file: F("EOT-2016", "a"), offset: 100, length: 4 };
  const ans = (status, body = "") => async () => new Response(body, { status });
  let seen;
  const ok = await readCollectionRecord(EOT, item, async (url, init) => ((seen = { url, range: init.headers.Range }), new Response("WARC", { status: 206 })));
  assert.deepEqual([ok.body.toString(), seen.range], ["WARC", "bytes=100-103"]);
  assert.equal(decodeURIComponent(seen.url), `https://eotarchive.s3.amazonaws.com/${item.file}`);
  assert.match((await readCollectionRecord(EOT, item, ans(503))).refused, /answered 503/);
  assert.match((await readCollectionRecord(EOT, item, ans(200, "everything"))).refused, /answered 200/);
  assert.match((await readCollectionRecord(EOT, item, ans(206, "WA"))).refused, /answered short/);
  assert.match((await readCollectionRecord(EOT, item, ans(404))).failed, /no such record \(404\)/);
  assert.match((await readCollectionRecord(EOT, item, async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); })).refused, /fetch failed \(ECONNRESET\)/);
  const { fetchCc } = await import("../lib/clone/cloud.js");
  const never = async () => { throw new Error("asked"); };
  const aws = { role: "arn:aws:iam::123456789012:role/r", read: never };
  const warc = gzipSync("WARC/1.0\r\nWARC-Type: response\r\nWARC-Target-URI: http://www.e.gov/a/WB.pdf\r\nWARC-Date: 2016-12-01T00:00:00Z\r\nContent-Length: 19\r\n\r\nHTTP/1.1 200 OK\r\n\r\n");
  const got = await fetchCc(item, never, aws, async () => ({ body: warc }));
  assert.equal(got.rec.warc["warc-target-uri"], "http://www.e.gov/a/WB.pdf");
  assert.match((await fetchCc(item, never, aws, async () => ({ body: Buffer.from("not gzip") }))).failed, /^a broken record/);
  assert.deepEqual(await fetchCc(item, never, aws, async () => ({ refused: "x" })), { refused: "x" });
  // Common Crawl's own record, read without the reader: a connection that breaks off is asked again later; a record that is not one is final.
  const cc = { ...item, file: "crawl-data/CC-MAIN-2024-10/segments/1/warc/a.warc.gz" };
  const direct = { role: null, read: never };
  const drop = async () => ({ status: 206, headers: new Headers(), arrayBuffer: async () => { throw new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }); } });
  assert.match((await fetchCc(cc, drop, direct)).refused, /broke off \(terminated\)/);
  assert.match((await fetchCc(cc, async () => new Response("not gzip", { status: 206 }), direct)).failed, /^a broken record/);
  // Control: a Common Crawl record still goes to the reader.
  assert.match((await fetchCc({ ...item, file: "crawl-data/CC-MAIN-2024-10/segments/1/warc/a.warc.gz" }, never, aws, never)).refused, /^the AWS reader: asked/);
});

await t("a PDF over the reader's own limits goes to the OCR function; a page over a limit does not", async () => {
  const { wantsOcr } = await import("../lib/clone/ocr.js");
  assert.ok(wantsOcr({ kind: "too-large", reason: "a PDF of 58.0 MiB, over the 5 MiB this worker reads" }));
  assert.ok(wantsOcr({ kind: "too-large", reason: "a PDF that took over 30 s to read" }));
  assert.ok(!wantsOcr({ kind: "too-large", reason: "wayback a body of 9.0 MiB, over the 5 MiB this worker reads" }));
});

await t("a document from a collection says so; a domain none covers is not asked for", async () => {
  const { archiveAddress } = await import("../lib/text/pages.js");
  const a = archiveAddress({ capturedAt: "2016-12-01T00:00:00Z", url: "http://www.e.gov/a/WB.pdf", crawl: "EOT-2016" });
  assert.match(a.label, /End of Term Web Archive .*EOT-2016/);
  assert.equal(a.href, "https://eotarchive.org/");
  assert.match(archiveAddress({ capturedAt: "", url: "http://www.e.gov/", crawl: "CC-MAIN-2024-10" }).href, /^https:\/\/index\.commoncrawl\.org\/CC-MAIN-2024-10-index/);
  const { askCollections } = await import("../lib/corpusMerge.js");
  assert.equal(await askCollections("paulgraham.com"), "not covered");
});

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
