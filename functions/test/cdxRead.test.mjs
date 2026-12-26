// `readCdxAnswer` (functions/src/listing.ts): a CDX answer read from its stream must come to exactly
// what the whole text came to (`parseWaybackJson`, then `foldRuns`), wherever the stream is cut.
import { strict as assert } from "node:assert";
import { ArchiveError } from "../lib/domains.js";
import { foldRuns, parseWaybackJson, readCdxAnswer, waybackStep, freshWayback, apexShard, WAYBACK_LIMIT, WAYBACK_SMALL_MIN } from "../lib/listing.js";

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

// A generator that does not repeat early (Math.imul: no overflow into floats).
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** A response whose body arrives in the given pieces of bytes. */
function streamed(bytes, cuts, failAt = -1) {
  let at = 0;
  let k = 0;
  const body = new ReadableStream({
    pull(ctl) {
      // A pull must hand something over or end the stream: a cut that adds no byte is passed over.
      for (;;) {
        if (k === failAt) return ctl.error(new Error("socket hang up"));
        if (at >= bytes.length) return ctl.close();
        const to = k < cuts.length ? Math.min(bytes.length, cuts[k]) : bytes.length;
        k++;
        if (to > at) {
          ctl.enqueue(bytes.subarray(at, to));
          at = to;
          return;
        }
      }
    },
  });
  return new Response(body, { status: 200 });
}

/** What the whole text comes to: the reading this one replaces. */
function whole(text, open) {
  if (text.trimStart().startsWith("<")) throw new ArchiveError(/temporarily offline/i.test(text) ? 'web.archive.org answered its "Temporarily Offline" page' : "web.archive.org answered HTML, not JSON", null);
  const p = parseWaybackJson(text.trim() ? JSON.parse(text) : []);
  const f = foldRuns(p.rows, open, !p.resume);
  return { count: p.rows.length, resume: p.resume, out: f.out, open: f.open, unordered: f.unordered, firstKey: p.rows.length ? p.rows[0].urlkey ?? null : null };
}

const H = ["urlkey", "original", "timestamp", "statuscode", "mimetype", "length", "digest"];
const NASTY = ['a"b', "a\\b", "x]y", "[z", "{q}", "a,b", "é漢字🙂", "\\\"]", "tab\there", "line\nbreak", ""];

function answer(r) {
  const rows = [];
  const urls = 1 + Math.floor(r() * 40);
  for (let u = 0; u < urls; u++) {
    const odd = r() < 0.3 ? NASTY[Math.floor(r() * NASTY.length)] : "";
    const key = `gov,e)/p${String(Math.floor(r() * 30)).padStart(2, "0")}${odd}`;
    const caps = 1 + Math.floor(r() * 4);
    for (let c = 0; c < caps; c++) {
      const ts = `20${10 + Math.floor(r() * 15)}0${1 + Math.floor(r() * 9)}01000000`;
      const scheme = r() < 0.05 ? "ftp" : "https";
      rows.push([key, `${scheme}://e.gov/p${key.slice(7)}?q=${encodeURIComponent(odd)}`, ts, "200", r() < 0.2 ? "application/pdf" : "text/html", String(Math.floor(r() * 9999)), `D${u}${c}`]);
    }
  }
  if (r() < 0.5) rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  // Rows the parser must pass over: the wrong number of fields, an empty row in the middle, a value that is not an array.
  const body = [];
  for (const row of rows) {
    body.push(row);
    const x = r();
    if (x < 0.03) body.push(row.slice(0, 3));
    else if (x < 0.05) body.push([]);
    else if (x < 0.06) body.push("stray");
    else if (x < 0.07) body.push(7);
    else if (x < 0.08) body.push({ a: [1, "]"] });
  }
  const shape = r();
  const tail = shape < 0.35 ? [[], ["RESUME+key/=="]] : shape < 0.5 ? [["RESUMEbare"]] : shape < 0.55 ? [["urlkey"]] : shape < 0.6 ? [[]] : [];
  const all = r() < 0.05 ? [...tail] : r() < 0.05 ? [H, ...tail] : [H, ...body, ...tail];
  const style = r();
  if (style < 0.4) return `[${all.map((x) => JSON.stringify(x)).join(",\n")}]${r() < 0.5 ? "\n" : ""}`;
  if (style < 0.7) return JSON.stringify(all);
  return `${r() < 0.5 ? "  \n" : ""}${JSON.stringify(all, null, r() < 0.5 ? 1 : "\t")}  \n`;
}

const cutsOf = (r, len) => {
  const kind = r();
  if (kind < 0.15) return [];
  if (kind < 0.3) return Array.from({ length: len }, (_, i) => i + 1); // a byte at a time
  const n = 1 + Math.floor(r() * 12);
  return Array.from({ length: n }, () => Math.floor(r() * (len + 1))).sort((a, b) => a - b);
};

await t("a streamed answer comes to what its whole text comes to: 3,000 random answers, cut anywhere", async () => {
  const r = rng(20261203);
  let withResume = 0;
  let rowsSeen = 0;
  let opened = 0;
  for (let k = 0; k < 3_000; k++) {
    const text = answer(r);
    const bytes = Buffer.from(text, "utf8");
    const open = r() < 0.3 ? { key: "gov,e)/p00", row: ["e.gov/p00", "https://e.gov/p00", "2012-01", "20120101000000", "https://e.gov/p00", "text/html", 5, "D"] } : null;
    const want = whole(text, open ? { key: open.key, row: [...open.row] } : null);
    const got = await readCdxAnswer(streamed(bytes, cutsOf(r, bytes.length)), open);
    assert.deepEqual(got, want, `answer ${k}: ${text.slice(0, 300)}`);
    if (want.resume) withResume++;
    if (want.open) opened++;
    rowsSeen += want.count;
  }
  // The control: the answers were not all empty or all of one shape.
  assert.ok(withResume > 800 && withResume < 2_200, `${withResume} with a resume key`);
  assert.ok(rowsSeen > 100_000 && opened > 500, `${rowsSeen} rows, ${opened} left open`);
  console.log(`     ${rowsSeen} rows in 3,000 answers; ${withResume} with a resume key, ${opened} ending in an open run`);
});

await t("the shapes that are not rows: empty, a bare number, HTML, text that is not JSON, an answer cut short", async () => {
  const read = (text, cuts = [3, 9]) => readCdxAnswer(streamed(Buffer.from(text, "utf8"), cuts), null);
  for (const text of ["", "   \n", "[]", " [ ] \n", "3", '"x"', "null", "[[]]", '[["k"]]', "[7]", "[7,8]", '["a","b"]']) {
    assert.deepEqual(await read(text), whole(text, null), JSON.stringify(text));
  }
  // An open run with an empty answer is the chain's end: the run is listed, as before.
  const open = { key: "gov,e)/a", row: ["e.gov/a", "https://e.gov/a", "2015-01", "20150101000000", "https://e.gov/a", "text/html", 1, "D"] };
  assert.deepEqual(await readCdxAnswer(streamed(Buffer.from(""), []), open), whole("", open));
  assert.deepEqual((await readCdxAnswer(new Response(null, { status: 200 }), open)).out, [open.row], "a response with no body at all");
  await assert.rejects(read("<html><body>Temporarily Offline</body></html>"), (e) => e instanceof ArchiveError && /Temporarily Offline/.test(e.message));
  await assert.rejects(read("\n <!DOCTYPE html><p>busy"), (e) => e instanceof ArchiveError && /HTML, not JSON/.test(e.message));
  await assert.rejects(read(`<html>${"x".repeat(3_000_000)}`, [1_500_000]), (e) => e instanceof ArchiveError && /HTML, not JSON/.test(e.message), "a long page is not read to its end");
  for (const bad of ["oops", "[[1,2]", '[["a","b"],', '[["a","b"]] x', '[["a" "b"]]', '[["a","b]]', "[[1,2],,nope]", "{"]) {
    await assert.rejects(read(bad), SyntaxError, JSON.stringify(bad));
    assert.throws(() => JSON.parse(bad), SyntaxError, `the control: ${JSON.stringify(bad)} is not JSON`);
  }
});

await t("a body that breaks part-way is an ArchiveError and gives no rows; the stage counts it and keeps its place", async () => {
  const text = `[${[H, ["gov,e)/a", "https://e.gov/a", "20150101000000", "200", "text/html", "1", "D"], [], ["R1"]].map((x) => JSON.stringify(x)).join(",\n")}]`;
  const bytes = Buffer.from(text, "utf8");
  await assert.rejects(readCdxAnswer(streamed(bytes, [40, 80], 2), null), (e) => e instanceof ArchiveError && e.status === null && /stopped part-way \(socket hang up\)/.test(e.message));
  const ck0 = { ...freshWayback(), resume: "R0", open: { key: "gov,e)/a", row: ["e.gov/a", "https://e.gov/a", "2014-01", "20140101000000", "https://e.gov/a", "text/html", 1, "D0"] } };
  const broken = await waybackStep("e.gov", ck0, 1_000, async () => streamed(bytes, [40, 80], 2));
  assert.deepEqual([broken.rows.length, broken.ck.errors, broken.ck.resume, broken.ck.requests, broken.ck.rows], [0, 1, "R0", 0, 0]);
  assert.deepEqual(broken.ck.open, ck0.open, "the open run is untouched by an answer that broke");
  // The same answer whole: the run continues into it and stays open under the new resume key.
  const ok = await waybackStep("e.gov", ck0, 1_000, async () => streamed(bytes, [40, 80]));
  assert.deepEqual([ok.rows.length, ok.ck.rows, ok.ck.kept, ok.ck.resume, ok.ck.open.row[3]], [0, 1, 0, "R1", "20150101000000"]);
});

await t("an answer of 25,000 long rows is read without holding its text: the heap grows by a fraction of its size", async () => {
  // accessdata.fda.gov's pages were about 21 MB for 25,000 rows (2026-12-03). Ten captures a URL here,
  // as the walk has folded so far (about 10 rows read for one kept).
  // Built a row at a time into bytes outside the heap: the answer as one string is what this test is about not holding.
  const pieces = [Buffer.from(`[${JSON.stringify(H)}`)];
  for (let u = 0; u < 2_500; u++) for (let c = 0; c < 10; c++) pieces.push(Buffer.from(`,\n${JSON.stringify([`gov,fda,accessdata)/scripts/x.cfm?id=${u}&${"k=v&".repeat(180)}`, `https://www.accessdata.fda.gov/scripts/x.cfm?id=${u}&${"k=v&".repeat(180)}`, `201${c}0101000000`, "200", "text/html", "1000", `D${u}`])}`));
  pieces.push(Buffer.from(',\n[],\n["R1"]]'));
  let bytes = Buffer.concat(pieces);
  pieces.length = 0;
  const size = bytes.length;
  assert.ok(size > 20_000_000, `${size} bytes`);
  // Handed over 64 KiB at a time from a copy outside the heap, as a socket would.
  const cuts = Array.from({ length: Math.ceil(size / 65_536) }, (_, i) => (i + 1) * 65_536);
  const res = streamed(bytes, cuts);
  bytes = null;
  globalThis.gc?.();
  const before = process.memoryUsage().heapUsed;
  let peak = before;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 1);
  const got = await readCdxAnswer(res, null);
  clearInterval(timer);
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  assert.deepEqual([got.count, got.out.length, got.resume, got.open !== null], [25_000, 2_499, "R1", true]);
  console.log(`     ${(size / 1e6).toFixed(1)} MB answer: heap ${(before / 1e6).toFixed(0)} MB before, ${(peak / 1e6).toFixed(0)} MB at its highest sampled`);
  assert.ok(peak - before < size, `the heap grew by ${peak - before} bytes for an answer of ${size}`);
});

// 2026-12-03: six failures in a row, 769 requests into fda.gov, split the whole domain into years and
// dropped the resumeKey. A year of a domain that size is a scan of all of it, and never answers.
const page = (rows, resume) => `[${[H, ...rows, ...(resume ? [[], [resume]] : [])].map((x) => JSON.stringify(x)).join(",\n")}]`;
const row = (path, ts = "20200101000000") => [`gov,e)${path}`, `https://e.gov${path}`, ts, "200", "text/html", "1", "D"];
const limitOf = (url) => Number(new URL(url).searchParams.get("limit"));

await t("a chain that has begun keeps its resume key through any number of transient failures, and asks for fewer rows from the second", async () => {
  let ck = { ...freshWayback(), state: "running", resume: "K769", requests: 769, rows: 19_225_000, kept: 2_991_556, shardRequests: 769, shardRows: 19_225_000, shard: apexShard("e.gov") };
  const asked = [];
  const failing = async (url) => {
    asked.push(url);
    throw new ArchiveError(asked.length % 2 ? "web.archive.org answered 504" : "web.archive.org answered 503", asked.length % 2 ? 504 : 503);
  };
  for (let k = 0; k < 15; k++) ck = (await waybackStep("e.gov", ck, 1e9, failing, true)).ck;
  assert.deepEqual([ck.state, ck.resume, ck.shard.id, ck.queue ?? null, ck.shards ?? null, ck.requests, ck.errors], ["running", "K769", "apex:e.gov", null, null, 769, 15], "no split, no slice queued, the key kept");
  assert.ok(asked.every((u) => new URL(u).searchParams.get("resumeKey") === "K769" && !new URL(u).searchParams.has("from")), "every request is the same chain's");
  assert.deepEqual(asked.map(limitOf), [25_000, 25_000, 5_000, ...Array(12).fill(1_000)], "two at the full page, then a fifth, then the floor");
  assert.equal(ck.limit, WAYBACK_SMALL_MIN);
  // The control: the same failures on a shard that never answered still split it (danluu.com's case).
  let fresh = { ...freshWayback(), state: "running" };
  for (let k = 0; k < 6; k++) fresh = (await waybackStep("e.gov", fresh, 1e9, failing, true, 2026)).ck;
  assert.ok(fresh.shards?.split === 1 && fresh.shard?.split === "year" && fresh.queue.length > 20, "a first answer that never comes is still split by year");
  // And without the split (the cloud's own listing), a begun chain still ends failed with its key, as before.
  let plain = { ...freshWayback(), state: "running", resume: "K7", requests: 3, shardRequests: 3 };
  for (let k = 0; k < 6; k++) plain = (await waybackStep("e.gov", plain, 1e9, failing, false)).ck;
  assert.deepEqual([plain.state, plain.resume], ["failed", "K7"]);

  // Answers come back: the page doubles with each, to the full limit, and the field goes.
  const limits = [];
  let n = 0;
  const answering = async (url) => (limits.push(limitOf(url)), new Response(page([row(`/p${n}`)], `R${n++}`)));
  for (let k = 0; k < 7; k++) ck = (await waybackStep("e.gov", ck, 1e9, answering, true)).ck;
  assert.deepEqual(limits, [1_000, 2_000, 4_000, 8_000, 16_000, 25_000, 25_000]);
  assert.deepEqual([ck.limit ?? null, ck.errors, ck.stalled, ck.requests, ck.resume], [null, 0, 0, 776, "R6"]);
  assert.equal(WAYBACK_LIMIT, 25_000);
  // One failure alone does not shrink the page; a small page that comes back full with no key is flagged as a full one is.
  const one = (await waybackStep("e.gov", ck, 1e9, failing, true)).ck;
  assert.equal(one.limit ?? null, null);
  const small = { ...ck, limit: 1_000 };
  const full = await waybackStep("e.gov", small, 1e9, async () => new Response(page(Array.from({ length: 1_000 }, (_, i) => row(`/q${i}`)), null)), true);
  assert.equal(full.ck.truncated, 1, "an answer of exactly the rows asked for, with no key, may have been cut");
});

await t("a repaired resume key: the first answer must begin where the key points, or nothing is kept and nothing more is asked", async () => {
  const expect = { from: "gov,e)/scripts/res.cfm?id=193365", under: "gov,e)/scripts/" };
  const ck0 = { ...freshWayback(), state: "running", resume: "MADE", requests: 769, rows: 100, kept: 50, shardRequests: 769, shard: apexShard("e.gov"), expect };
  // Taken: the answer begins at the address, the rows are kept and the check goes.
  const ok = await waybackStep("e.gov", ck0, 1e9, async () => new Response(page([row("/scripts/res.cfm?id=193365"), row("/scripts/res.cfm?id=193366")], "R1")), true);
  assert.deepEqual([ok.rows.length, ok.ck.requests, ok.ck.resume, ok.ck.expect ?? null, ok.ck.keyMissed ?? null], [1, 770, "R1", null, null]);
  // Ignored: the server began again at the domain's first address.
  for (const [what, body] of [["the start of the domain", page([row("/"), row("/about")], "R1")], ["an earlier address under the same directory", page([row("/scripts/res.cfm?id=100")], "R1")], ["another directory", page([row("/static/x")], "R1")], ["no rows", "[]"], ["an empty body", ""]]) {
    const miss = await waybackStep("e.gov", ck0, 1e9, async () => new Response(body), true);
    assert.deepEqual([miss.rows.length, miss.ck.keyMissed, miss.ck.requests, miss.ck.resume, miss.ck.rows, miss.ck.kept, miss.ck.state], [0, true, 770, "MADE", 100, 50, "running"], what);
    assert.deepEqual(miss.ck.expect, expect, "the check stays for the repair");
    assert.match(miss.ck.note, /repaired resume key .*nothing of it was kept/);
  }
  // A refusal of the made key (a 400) is a stop too, never a split; and a stopped chain asks nothing, whoever calls.
  const refused = await waybackStep("e.gov", ck0, 1e9, async () => { throw new ArchiveError("web.archive.org answered 400", 400); }, true);
  assert.deepEqual([refused.ck.keyMissed, refused.ck.resume, refused.ck.shard.id, refused.ck.queue ?? null, refused.ck.expect], [true, "MADE", "apex:e.gov", null, expect]);
  let calls = 0;
  const still = await waybackStep("e.gov", refused.ck, 1e9, async () => (calls++, new Response("[]")), true);
  assert.deepEqual([calls, still.rows.length, still.ck], [0, 0, refused.ck]);
  // A failure of the request is not a miss: the key is asked again, the check still on.
  const failed = await waybackStep("e.gov", ck0, 1e9, async () => { throw new ArchiveError("web.archive.org answered 504", 504); }, true);
  assert.deepEqual([failed.ck.keyMissed ?? null, failed.ck.resume, failed.ck.expect], [null, "MADE", expect]);
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall cdxRead tests pass");
