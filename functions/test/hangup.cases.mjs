// The listing's walk of Common Crawl against a real server that hangs up (PLAN, 2026-12-27): the live
// reader (archiveGet, clusterSlice, the block's range read), with only data.commoncrawl.org's address changed.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { ccStep, ccRetryStep, ccResume, retryPlan, brokeOff, cutShortAt, stagesToResume, commonCrawlSummary, CC_AGAIN_MS } from "../lib/listing.js";
import { ArchiveError } from "../lib/domains.js";
import { deadLeaseWait } from "../lib/clone.js";

const row = (path) => `gov,fda)${path} 20261010000000 ${JSON.stringify({ url: `https://www.fda.gov${path}`, status: "200", mime: "text/html", "mime-detected": "text/html", filename: "crawl-data/x.warc.gz", offset: "100", length: "2000", digest: "D" })}`;
const BLOCKS = [["/a", "/b"], ["/c", "/d"], ["/e", "/f"]].map((ps) => gzipSync(ps.map(row).join("\n")));
const PATHS = ["/a", "/b", "/c", "/d", "/e", "/f"];

/** `hang(what, n)`: what to do with the n-th request for `what` ("idx" or a block's number): "mid" (half the body), "before" (no answer), or nothing. */
async function withServer(hang, fn) {
  let at = 0;
  const blocks = BLOCKS.map((b, i) => ({ b, i, offset: (at += b.length) - b.length }));
  const cdxFile = Buffer.concat(BLOCKS);
  const idx = Buffer.from(blocks.map(({ b, i, offset }) => `gov,fda)${PATHS[i * 2]} 20261010000000\tcdx-00000.gz\t${offset}\t${b.length}\t${i + 1}`).join("\n") + `\ngov,zzz)/ 20261010000000\tcdx-00000.gz\t${at}\t10\t4\n`);
  const asked = [];
  const seen = {};
  const srv = http.createServer((q, r) => {
    const [from, to] = q.headers.range.match(/\d+/g).map(Number);
    const file = q.url.endsWith("cluster.idx") ? idx : cdxFile;
    const what = file === idx ? "idx" : String(blocks.find((x) => x.offset === from).i);
    const crawl = q.url.match(/collections\/([^/]+)/)[1];
    const n = (seen[`${crawl}/${what}`] = (seen[`${crawl}/${what}`] ?? 0) + 1);
    asked.push(`${crawl}/${what}`);
    const how = hang(`${crawl}/${what}`, n);
    if (how === "before") return q.socket.destroy();
    const body = file.subarray(from, to + 1);
    r.writeHead(206, { "content-length": body.length, "content-range": `bytes ${from}-${from + body.length - 1}/${file.length}` });
    if (how === "mid") {
      r.write(body.subarray(0, body.length >> 1));
      return setTimeout(() => q.socket.destroy(), 20);
    }
    r.end(body);
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => real(String(url).replace("https://data.commoncrawl.org", `http://127.0.0.1:${srv.address().port}`), init);
  const waits = [];
  try {
    return await fn({ asked, waits, pause: async (ms) => void waits.push(ms) });
  } finally {
    globalThis.fetch = real;
    srv.closeAllConnections();
    srv.close();
  }
}
const step = (x, o = {}) => ccStep({ domain: "fda.gov", crawls: ["CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, bound: 1000, budgetMs: 60_000, pause: x.pause, ...o });
const paths = (rows, crawl) => rows.filter((r) => r[3] === crawl).map((r) => r[1].replace("https://www.fda.gov", ""));

export async function hangupCases(t) {
  await t("the server hangs up mid-block, between blocks, and in the list of blocks: each is asked again, and every row is listed once", async () => {
    const hang = (what, n) => (what === "CC-2/idx" && n === 2 ? "mid" : what === "CC-2/1" && n <= 2 ? "mid" : what === "CC-2/2" && n === 1 ? "before" : null);
    await withServer(hang, async (x) => {
      const s = await step(x);
      assert.deepEqual([s.walked, s.skipped], [true, []]);
      assert.deepEqual(paths(s.rows, "CC-2"), PATHS, "every row of the crawl, once, in order");
      assert.deepEqual(paths(s.rows, "CC-1"), PATHS, "control: the crawl after it");
      assert.deepEqual(x.asked.filter((a) => /CC-2\/\d/.test(a)), ["CC-2/0", "CC-2/1", "CC-2/1", "CC-2/1", "CC-2/2", "CC-2/2"], "only the broken block is asked for again");
      assert.deepEqual(x.waits, [CC_AGAIN_MS[0], CC_AGAIN_MS[0], CC_AGAIN_MS[1], CC_AGAIN_MS[0]]);
    });
  });

  await t("a block that breaks off every time: bounded tries, the crawl cut short at that block, and a later run lists the rest once", async () => {
    let broken = true;
    await withServer((what) => (broken && what === "CC-2/1" ? "mid" : null), async (x) => {
      const s = await step(x);
      assert.equal(x.asked.filter((a) => a === "CC-2/1").length, 6, "six tries, no more");
      assert.deepEqual(s.skipped.map((k) => [k.crawl, k.transient, k.from]), [["CC-2", true, 1]]);
      assert.match(s.skipped[0].reason, /broke off \(terminated.*\) \(after 1 of 3 index blocks\)/);
      assert.deepEqual([paths(s.rows, "CC-2"), paths(s.rows, "CC-1")], [["/a", "/b"], PATHS], "what was read stays; the next crawl is read");
      // The second walk fails too: the place is kept in the record for a resume, and the run asks no third time by itself.
      const r = await ccRetryStep({ domain: "fda.gov", retry: retryPlan(s.skipped).retry, rowsBefore: s.read, bound: 1000, budgetMs: 60_000, pause: x.pause });
      assert.deepEqual([r.rows.length, r.retry, r.recovered], [0, [], []]);
      assert.deepEqual(r.failed.map((k) => [k.crawl, k.transient, k.from]), [["CC-2", true, 1]]);
      const published = { wayback: { state: "complete" }, sitemap: { state: "complete" }, commonCrawl: commonCrawlSummary(2, 2, r.failed) };
      assert.deepEqual(stagesToResume(published), ["cc"], "a published listing cut short can be resumed");
      broken = false;
      const before = x.asked.length;
      const again = await ccRetryStep({ domain: "fda.gov", retry: ccResume(published.commonCrawl.skipped), rowsBefore: s.read, bound: 1000, budgetMs: 60_000, pause: x.pause });
      assert.deepEqual([again.recovered, again.failed, again.retry], [["CC-2"], [], []]);
      assert.deepEqual(paths([...s.rows, ...again.rows], "CC-2"), PATHS, "first run and resume together: every row, once");
      assert.deepEqual(x.asked.slice(before).filter((a) => /\/\d$/.test(a)), ["CC-2/1", "CC-2/2"], "the block before the break is not read again");
    });
  });

  await t("must-not: a crawl begun in an earlier batch, its list of blocks unreadable now, is not marked to be read from its start", async () => {
    let broken = false;
    await withServer((what) => (broken && what === "CC-2/idx" ? "before" : null), async (x) => {
      const one = await step(x, { crawls: ["CC-2"], bound: 2 });
      assert.deepEqual(one.cursor, { crawlCursor: 0, blockCursor: 1 });
      broken = true;
      const two = await step(x, { crawls: ["CC-2"], cursor: one.cursor, rowsBefore: one.read });
      assert.deepEqual(two.skipped.map((k) => k.from), [1]);
      const failed = await ccRetryStep({ domain: "fda.gov", retry: retryPlan(two.skipped).retry, rowsBefore: two.read, bound: 1000, budgetMs: 60_000, pause: x.pause });
      assert.deepEqual(failed.failed.map((k) => k.from), [1], "nor by the second walk");
      broken = false;
      const r = await ccRetryStep({ domain: "fda.gov", retry: ccResume(failed.failed), rowsBefore: two.read, bound: 1000, budgetMs: 60_000, pause: x.pause });
      assert.deepEqual(paths([...one.rows, ...two.rows, ...r.rows], "CC-2"), PATHS);
    });
  });

  await t("which failures may pass, by Node's own errors; a listing from before gives its place by its reason", () => {
    const err = (message, cause) => Object.assign(new TypeError(message), cause ? { cause } : {});
    for (const e of [err("terminated", { code: "UND_ERR_SOCKET", message: "other side closed" }), err("terminated"), err("x", { code: "ECONNRESET" }), err("x", err("y", { code: "EPIPE" })), Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }), Object.assign(new Error("unexpected end of file"), { code: "Z_BUF_ERROR" }), Object.assign(new Error("t"), { name: "TimeoutError" }), new ArchiveError("fetch failed", null)]) assert.equal(brokeOff(e), true, e.message);
    for (const e of [Object.assign(new Error("incorrect header check"), { code: "Z_DATA_ERROR" }), new SyntaxError("Unexpected token"), new ArchiveError("answered 404", 404), new ArchiveError("answered 403", 403), new ArchiveError("answered 429", 429), null, "terminated"]) assert.equal(brokeOff(e), false, String(e));
    const at = (reason, o = {}) => cutShortAt({ crawl: "C", reason, ...o });
    assert.equal(at("terminated (after 5 of 20 index blocks)"), 5);
    assert.equal(at("data.commoncrawl.org answered 503 (after 0 of 9 index blocks); read again after a wait, it failed again: terminated (after 4 of 9 index blocks)"), 4, "the second walk went further");
    assert.equal(at("terminated"), 0, "its list of blocks never read");
    assert.equal(at("its index gives no status or mime type for any of the domain's 8 lines, so none could be listed"), null);
    assert.equal(at("incorrect header check (after 1 of 2 index blocks)"), null);
    assert.equal(at("data.commoncrawl.org answered 404"), null);
    assert.equal(at("anything", { transient: true, from: 7 }), 7);
    assert.equal(at("terminated (after 23 of 82 index blocks); read again after a wait, it failed again: its index gives no status or mime type for any of the domain's 144983 lines, so none could be listed"), null, "cut short, then found of no use");
  });

  await t("a retried task that finds a killed worker's lease waits for its end; a first delivery, or a run that is over, does not", () => {
    const now = 1_000_000;
    // fda.gov's resume, 2026-12-27: killed at 06:16:12Z, tried again at 06:16:44Z, its lease good until 06:21:08Z.
    assert.deepEqual(deadLeaseWait({ leaseUntil: now + 264_000 }, true, 1, now), { waitSeconds: 269 });
    assert.equal(deadLeaseWait({ leaseUntil: now + 264_000 }, true, 0, now), null, "a second chain ends");
    assert.equal(deadLeaseWait({ leaseUntil: now + 264_000 }, false, 1, now), null, "the run is over");
    assert.equal(deadLeaseWait({ leaseUntil: 0 }, true, 1, now), null, "a free lease is taken, not waited for");
    assert.equal(deadLeaseWait(undefined, false, 1, now), null, "no such run");
    const INDEX = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    assert.ok(INDEX.includes("await runListBatch(domain, runId, req.retryCount) : await runBatch(domain, runId, req.retryCount)"), "the worker passes the retry count to both");
  });

  await t("a resume goes from the carried rows to the crawls cut short, and leaves the Wayback stage as it was set", () => {
    const LIST = readFileSync(new URL("../src/listing.ts", import.meta.url), "utf8");
    assert.match(LIST, /phase: run\.ccRetry\?\.length \? "cc" : nextPhase\(\{ \.\.\.run, wb \}, "cc"\)/);
    assert.match(LIST, /rerun\.includes\("cc"\) \? \{ ccRetry: ccResume\(skipped\), ccRetried: true \}/);
    // A large listing's publish asks for the clone to be joined into its map, after the record points at it.
    const pub = LIST.slice(LIST.indexOf("const meta = await publishFromIndex(st, run, w.index)"));
    assert.ok(pub.indexOf("{ archive: meta }") < pub.indexOf("if (ok && meta.urlsFile === false) await enqueueCubeJoin(run.domain, Date.now(), run.runId);"));
    assert.match(LIST, /!doneRetry \? null : run\.seedFrom \? \{ ck: run\.wb, parts: run\.wbParts \} : await seedWayback/);
  });
}
