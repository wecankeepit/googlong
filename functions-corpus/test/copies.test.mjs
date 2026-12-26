// Search over copies: addresses whose text another address stores (src/read/copies.ts; PLAN, "Search over
// copies"). The index's answer is the scan's, whatever the copies' own titles and URLs say, and it is
// had without reading the copies' texts.
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { dirStore } from "../lib/merge/store.js";
import { rangeObjectStoreOf } from "../lib/clone/store.js";
import { writePart, publishParts, heldTexts } from "../lib/vendor/publish.js";
import { docId } from "../lib/vendor/clone-parts.js";
import { scanSelection } from "../lib/read/search.js";
import { indexVersion, ensureCopies, searchableVersion, segmentBase, versionIndexPath } from "../lib/read/tiers.js";
import { indexDomain } from "../lib/corpusIndex.js";
import { exactIndex } from "../lib/read/exactIndex.js";
import { behindOf, keywordSearch, warmIndex } from "../lib/read/keywordSearch.js";
import { localSegment } from "../lib/read/localSegments.js";
import { mountSegment } from "../lib/read/ranged.js";
import { ensureHeld, heldPath, heldRows, heldTable, packHeld, unpackHeld } from "../lib/read/heldFile.js";
import { linesAt } from "../lib/read/rowIndex.js";
import { rowsWithin, runsOfKeys, runsOfSites } from "../lib/read/branches.js";
import { siteOk } from "../lib/read/keys.js";
import { gunzipSync, gzipSync } from "node:zlib";
import { ahead, copiesName, verdictOf } from "../lib/read/copies.js";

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
const c = await (await DuckDBInstance.create(":memory:")).connect();
const tmp = () => mkdtempSync(join(tmpdir(), "copies-t-"));
const doc = (path, text, title, capturedAt = "2025-01-01T00:00:00Z") => ({ url: `https://www.e.gov${path}`, title, text, capturedAt, crawl: "CC-MAIN-2025-05", words: text.split(/\s+/).length, source: "cc" });

/** Parts published one on another, each text already held kept as an address (so copies cross parts too). */
async function corpus(parts) {
  const root = tmp();
  const st = rangeObjectStoreOf(dirStore(root));
  let v = null;
  for (let i = 0; i < parts.length; i++) {
    await writePart(st, { domain: D, part: `p${i}`, docs: parts[i], shardBytes: 3_000, held: await heldTexts(st, D, v, parts[i].map((d) => docId(d.text))) });
    v = (await publishParts(st, { domain: D, previous: v, part: `p${i}`, capped: false, scope: [], chunkRows: 40 })).version;
    await indexVersion({ c, st, domain: D, version: v, tmp: tmp() });
  }
  return { root, st, v };
}
const open = (f, extra = {}) => exactIndex({ c, reader: f.st, indexDir: (n) => join(f.root, `corpora/${D}/index/${n}`), domain: D, version: f.v, scope: { prefixes: [] }, lineTerms: () => [], linesOf: (x) => x.split("\n"), ...extra });
const scan = async (f, q, prefixes = [], hosts = ["e.gov"]) => (await scanSelection({ reader: f.st, domain: D, version: f.v, selection: { prefixes: prefixes.flatMap((p) => hosts.map((h) => `${h}${p}`)) }, query: q })).rows.map((r) => r.key);

// The words a title, a URL and a text draw from overlap, so each rule and each undecided case occurs.
let seed = 7;
const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
const W = ["stent", "valve", "pump", "recall", "device", "labels", "covid-19", "ear", "lens", "记忆"];
const some = (n) => Array.from({ length: n }, () => W[rnd(W.length)]).join(" ");
const texts = Array.from({ length: 60 }, (_, i) => `Text ${i} begins. ${some(1 + rnd(4))}. ${some(rnd(3))} end`);
const many = [0, 1, 2].map((p) => Array.from({ length: 160 }, (_, i) => doc(`/${["a", "b", "c"][rnd(3)]}/${W[rnd(7)]}-${p}-${i}`, texts[rnd(p === 2 ? 60 : 40)], some(1 + rnd(2)))));
const big = await corpus(many);
const QUERIES = [...W, "stent valve", "stent -valve", "-device", "pump OR lens", "recall pump -lens", "label", "\"stent valve\"", "\"ear lens\" pump", "-\"stent valve\" pump", "text", "end", "e.gov", "site:e.gov pump", "site:x.gov pump", "记忆 pump", "covid-19 -ear", "\"tent\"", "nothinghere"];

await t("every query's answer is the scan's, whole and scoped, with the copies' segments stored and without them", async () => {
  const names = copiesName(big.v);
  const dir = (n) => join(big.root, `corpora/${D}/index/${n}`);
  assert.ok(!existsSync(dir(names.own)), "none stored yet: the reader makes its own");
  for (const stored of [false, true]) {
    if (stored) {
      const n = await ensureCopies({ c, st: big.st, domain: D, version: big.v, tmp: tmp() });
      assert.ok(n > 200, `${n} copies`);
      assert.ok(existsSync(join(dir(names.own), "segment.json")) && existsSync(join(dir(names.line), "segment.json")));
      assert.equal(await ensureCopies({ c, st: big.st, domain: D, version: big.v, tmp: tmp() }), null, "made once");
    }
    for (const prefixes of [[], ["/a/"], ["/b/stent", "/c/"]]) {
      const ex = await open(big, { scope: { prefixes } });
      assert.equal(ex.mode, "held");
      for (const q of QUERIES) assert.deepEqual(await ex.exact(q), await scan(big, q, prefixes), `stored ${stored} ${JSON.stringify(prefixes)} [${q}]`);
    }
  }
});

await t("a copy's text is read only where its title and its owner's leave the answer open", async () => {
  const same = "One shared text about a pump and a valve.";
  const f = await corpus([[
    doc("/1/owner", same, "Stent report"), // the line's owner
    doc("/2/copy", same, "Lens notes"),
    doc("/3/stent", same, "Other"),
    ...Array.from({ length: 40 }, (_, i) => doc(`/n/${i}`, same, `Copy ${i}`)),
    doc("/9/alone", "Nothing of the kind.", "Alone"),
  ]]);
  const ask = async (q) => {
    const ex = await open(f);
    const keys = await ex.exact(q);
    assert.deepEqual(keys, await scan(f, q), q);
    return { n: keys.length, reads: ex.cost.text.requests };
  };
  assert.deepEqual(await ask("pump"), { n: 43, reads: 0 }, "in the text, in nobody's title: all, unread");
  assert.deepEqual(await ask("lens"), { n: 1, reads: 0 }, "in one copy's own title");
  assert.deepEqual(await ask("absent"), { n: 0, reads: 0 }, "nowhere");
  assert.deepEqual(await ask("pump -lens"), { n: 42, reads: 0 }, "excluded by a copy's own title");
  const open1 = await ask("stent");
  assert.equal(open1.n, 2, "the owner by its title, one copy by its URL");
  assert.ok(open1.reads > 0, "the owner's title has it: the other copies' text must say, and says no");
});

await t("the verdict of a condition: not met, open, met", () => {
  const leaf = (l) => l.exact[0];
  const L = (v) => ({ exact: [v] });
  assert.equal(verdictOf({ all: [L(2), L(1)] }, leaf), 1);
  assert.equal(verdictOf({ all: [L(1), L(0)] }, leaf), 0);
  assert.equal(verdictOf({ any: [L(0), L(1), L(2)] }, leaf), 2);
  assert.equal(verdictOf({ any: [L(0), L(1)] }, leaf), 1);
  assert.equal(verdictOf({ all: [] }, leaf), 2);
  assert.equal(verdictOf({ any: [] }, leaf), 0);
});

await t("what a version holds is read once for many queries and every scope, and a failure is not kept", async () => {
  const bases = new Map();
  let held = 0;
  let broken = true;
  const st = { ...big.st, read: async (p) => {
    if (p.includes("/held-")) {
      held++;
      if (broken) throw new Error("no connection");
    }
    return big.st.read(p);
  } };
  await assert.rejects(open({ ...big, st }, { bases }), /no connection/);
  assert.equal(bases.size, 0);
  broken = false;
  held = 0;
  const [a, b] = await Promise.all([open({ ...big, st }, { bases }), open({ ...big, st }, { bases })]);
  const once = held;
  assert.equal(once, 3, "two at once read each part's file once");
  assert.deepEqual(await a.exact("pump"), await scan(big, "pump"));
  assert.deepEqual(await b.exact("valve -pump"), await scan(big, "valve -pump"));
  const scoped = await open({ ...big, st }, { bases, scope: { prefixes: ["/a/"] } });
  assert.deepEqual(await scoped.exact("pump"), await scan(big, "pump", ["/a/"]));
  const inA = (await a.exact("-zzzz")).filter((k) => k.slice(k.indexOf("/")).startsWith("/a/"));
  assert.ok(inA.length && inA.length < a.docCount, "the scope is a part of the version");
  assert.equal(scoped.docCount, inA.length);
  assert.deepEqual(await scoped.exact("-zzzz"), inA, "nothing outside the scope, copies included");
  const none = await open({ ...big, st }, { bases, scope: { prefixes: ["/nowhere/"] } });
  assert.equal(none.docCount, 0);
  assert.deepEqual(await none.exact("pump"), []);
  assert.equal((await open({ ...big, st }, { bases })).docCount, a.docCount, "the whole is still the whole");
  assert.equal(held, once, "no scope reads the files again");
  assert.equal(bases.size, 1, "one set of addresses for all of them");
});

await t("an older version of the domain is let go before a newer one is read, never both in memory", async () => {
  const old = JSON.stringify([D, big.v - 1]);
  const other = JSON.stringify(["other.gov", big.v - 1]);
  const bases = new Map([[old, Promise.resolve({})], [other, Promise.resolve({})]]);
  let atRead;
  const st = { ...big.st, read: async (p) => {
    if (p.includes("/held-")) atRead ??= [...bases.keys()];
    return big.st.read(p);
  } };
  const x = await open({ ...big, st }, { bases });
  assert.deepEqual(await x.exact("pump"), await scan(big, "pump"));
  assert.ok(atRead && !atRead.includes(old), "gone when the first held file is read");
  assert.deepEqual([...bases.keys()], [other, JSON.stringify([D, big.v])], "another domain's stays");
});

await t("the search fetches the stored segments, one download for requests at once; the index task stores them", async () => {
  const f = await corpus([many[0], many[1]]);
  const rep = await indexDomain({ c, st: f.st, domain: D, version: f.v });
  assert.ok(rep[0].copies > 100, "made for the current version though its index was already there");
  assert.equal((await indexDomain({ c, st: f.st, domain: D, version: f.v }))[0].copies, undefined, "and once");
  const cache = tmp();
  let reads = 0;
  const st = { ...f.st, read: async (p) => (p.includes("/index/") && p.endsWith("postings.parquet") && reads++, f.st.read(p)) };
  const go = (query) => keywordSearch({ c, reader: st, indexDir: (n) => join(cache, D, n), domain: D, version: f.v, query, localize: async (ns) => { for (const n of ns) await localSegment(st, D, n, cache); } });
  const [x, y] = await Promise.all([go("pump"), go("valve")]);
  assert.equal(x.total, (await scan(f, "pump")).length);
  assert.equal(y.total, (await scan(f, "valve")).length);
  assert.equal(reads, 4, "two parts' segments and the two of the copies, each once");
  rmSync(cache, { recursive: true });
});

for (const file of [true, false]) await t(`a search that comes while the page's warming runs waits for that same load, at either step, and does the load itself only where the warming failed: ${file ? "with" : "without"} a held file`, async () => {
  const f = await corpus([many[0], many[1]]);
  await indexDomain({ c, st: f.st, domain: D, version: f.v });
  if (!file) rmSync(join(f.root, heldPath(D, f.v)));
  const right = (await scan(f, "pump")).length;
  assert.ok(right > 0);
  const MOUNT = file ? "/dict.parquet" : "/lines.parquet";
  const HELD = file ? "-held.gz" : "/held-";
  /** A new instance: its own disk and kept versions, every read of the bucket counted, and those of one kind held back until let go. */
  const instance = (hold) => {
    const cache = tmp();
    const bases = new Map();
    const helds = new Map();
    const reads = [];
    let first;
    const reached = new Promise((r) => (first = r));
    let go;
    let fail = false;
    let open = false;
    const gate = new Promise((r) => (go = r));
    const see = async (p, off) => {
      reads.push(off === undefined ? p : `${p}@${off}`);
      if (hold && p.includes(hold)) {
        first();
        const waited = !open;
        await gate;
        if (waited && fail) throw new Error("no connection"); // only what was on its way; asked again, it is there
      }
    };
    const st = { ...f.st, read: async (p) => (await see(p), f.st.read(p)), readRange: async (p, off, len) => (await see(p, off), f.st.readRange(p, off, len)) };
    const source = { c, reader: st, indexDir: (n) => join(cache, D, n), domain: D, version: f.v, bases, helds, localize: async (ns, lines) => void (await Promise.all(ns.map((n) => mountSegment(st, D, n, cache, undefined, lines)))) };
    const loads = () => reads.filter((x) => x.includes(HELD) || (x.includes("/index/") && /(lines|dict)\.parquet/.test(x))).sort();
    return { reached, letGo: (failing = false) => ((fail = failing), (open = true), go()), loads, warm: (more = {}) => warmIndex({ ...source, ...more }), search: () => keywordSearch({ ...source, query: "pump" }) };
  };
  const alone = instance();
  assert.equal((await alone.search()).total, right);
  const once = alone.loads();
  assert.equal(new Set(once).size, once.length, "control: a search alone reads each file of the load once");
  assert.ok(once.some((x) => x.includes(HELD)) && once.some((x) => x.includes(MOUNT)), "control: both steps' files are counted");
  assert.equal(once.some((x) => x.includes("/held-") || x.includes("lines.parquet")), !file, "with the file, neither the parts' held files nor the lines are read");
  for (const hold of [MOUNT, HELD]) {
    const i = instance(hold);
    const w = i.warm();
    await i.reached;
    await new Promise((r) => setTimeout(r, 60)); // all it asks for before it is held back
    const before = i.loads();
    const s = i.search();
    let answered = false;
    void s.then(() => (answered = true));
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(i.loads(), before, `${hold}: the search asked for nothing of the load again`);
    assert.equal(answered, false, `${hold}: it waits`);
    i.letGo();
    assert.equal(await w, true);
    assert.equal((await s).total, right);
    assert.deepEqual(i.loads(), once, `${hold}: the two together read what one does`);
  }
  // The held file's own failure is no failure: the version is then read as before (below).
  for (const hold of file ? [MOUNT] : [MOUNT, HELD]) {
    const i = instance(hold);
    const w = assert.rejects(i.warm(), /no connection/);
    await i.reached;
    const s = Promise.all([i.search(), i.search()]);
    await new Promise((r) => setTimeout(r, 60));
    i.letGo(true);
    await w;
    assert.deepEqual((await s).map((x) => x.total), [right, right], `${hold}: the warming's failure is not the searches'`);
  }
  const done = instance();
  const steps = [];
  assert.equal(await done.warm({ onStep: (n) => steps.push(n) }), true);
  assert.deepEqual(steps, ["mount", "held"], "it loads and looks for nothing");
  const loaded = done.loads();
  assert.deepEqual(loaded, once);
  assert.equal((await done.search()).total, right);
  assert.deepEqual(done.loads(), loaded, "a search after it loads nothing");
  assert.equal(await warmIndex({ c, reader: { ...f.st, read: async (p) => (p.includes("/index/v") ? null : f.st.read(p)) }, indexDir: () => "", domain: D, version: f.v, bases: new Map() }), false, "no index: nothing to load");
});

await t("the held file: every answer is the one made without it, page for page, and the scan's, for the whole version, branches and site:, and nothing is read that the file replaces", async () => {
  // The same pages on three hosts, one of them under another, with pages in no folder and ones that end a folder's run.
  const hosts = ["www.e.gov", "a.e.gov", "x.a.e.gov"];
  const f = await corpus(many.map((d) => d.map((x, i) => ({ ...x, url: x.url.replace("www.e.gov", hosts[i % 7 === 0 ? 1 : i % 11 === 0 ? 2 : 0]).replace(i % 13 === 0 ? /gov\/[abc]\// : /$^/, "gov/") }))));
  await indexDomain({ c, st: f.st, domain: D, version: f.v });
  assert.ok(existsSync(join(f.root, heldPath(D, f.v))), "the index task makes it");
  const helds = new Map();
  const seen = [];
  const st = { ...f.st, read: async (p) => (seen.push(p), f.st.read(p)) };
  const without = { ...f.st, read: async (p) => (p.endsWith("-held.gz") ? null : f.st.read(p)) };
  const notes = [];
  const o = { c, indexDir: (n) => join(f.root, `corpora/${D}/index/${n}`), domain: D, version: f.v, onNote: (w) => notes.push(w) };
  const plain = ({ read, ...x }) => x;
  let some = 0;
  let relaxed = 0;
  let ordered = 0;
  let within = 0;
  const SCOPES = [undefined, { prefixes: ["/a/"] }, { prefixes: ["/a/stent"] }, { prefixes: ["/b", "/c/valve-1"] }, { prefixes: ["/a/pump-0-1", "/a/pump-0-3"] }, { prefixes: ["/nowhere/"] }, { prefixes: ["/a/nowhere/x"] }];
  for (const query of [...QUERIES, "site:a.e.gov valve", "site:x.a.e.gov pump OR lens", "site:a.e.gov site:x.gov stent"]) for (const scope of SCOPES) for (const page of [1, 3]) {
    seen.length = 0;
    const a = await keywordSearch({ ...o, reader: st, helds, query, scope, page });
    const b = await keywordSearch({ ...o, reader: without, query, scope, page });
    assert.deepEqual(plain(a), plain(b), `${query} ${JSON.stringify(scope)} page ${page}`);
    if (!a.relaxed) assert.equal(a.total, (await scan(f, query, scope?.prefixes, ["e.gov", "a.e.gov", "x.a.e.gov"])).length, `${query} ${JSON.stringify(scope)}`);
    const whole = !scope && !query.includes("site:");
    assert.ok(!seen.some((p) => p.includes("/held-") || p.includes("lines.parquet")), `${query}: ${seen}`);
    if (!whole && a.total) within++;
    if (whole && a.total) some++;
    if (whole && a.relaxed) relaxed++;
    if (whole && a.order === "count" && a.total > 20) ordered++;
  }
  assert.ok(within > 100, `${within} within a branch or a site`);
  assert.ok(some > 20 && ordered > 5, `${some} with matches, ${ordered} in order of count, ${relaxed} relaxed`);
  assert.deepEqual(notes, []);
});

await t("the held file is made once, beside what is there, and one that is not whole, or not this version's, is not used: the answer is the same and the log is told", async () => {
  const f = await corpus([many[0], many[1]]);
  const files = () => readdirSync(f.root, { recursive: true, withFileTypes: true }).filter((x) => x.isFile()).map((x) => join(x.parentPath, x.name)).sort();
  assert.equal(await ensureHeld({ c, st: f.st, domain: D, version: f.v, tmp: tmp() }), null, "not before the copies are there");
  await ensureCopies({ c, st: f.st, domain: D, version: f.v, tmp: tmp() });
  const before = files();
  const was = before.map((p) => readFileSync(p));
  const file = join(f.root, heldPath(D, f.v));
  const bytes = await ensureHeld({ c, st: f.st, domain: D, version: f.v, tmp: tmp() });
  assert.equal(bytes, readFileSync(file).length);
  assert.deepEqual(files(), [...before, file].sort(), "one file more");
  before.forEach((p, i) => assert.ok(readFileSync(p).equals(was[i]), p));
  assert.equal(await ensureHeld({ c, st: f.st, domain: D, version: f.v, tmp: tmp() }), null, "and once");
  const good = readFileSync(file);
  const docs = JSON.parse(readFileSync(join(f.root, `corpora/${D}/v${f.v}/meta.json`), "utf8")).docs;
  const want = { domain: D, version: f.v, docs };
  const h = unpackHeld(good, want);
  const right = (await scan(f, "pump")).length;
  const go = async (helds = new Map()) => {
    const notes = [];
    const r = await keywordSearch({ c, reader: f.st, indexDir: (n) => join(f.root, `corpora/${D}/index/${n}`), domain: D, version: f.v, query: "pump", helds, onNote: (w) => notes.push(w) });
    return { total: r.total, notes, first: r.results.map((x) => x.url), lines: r.read.lines.requests };
  };
  const fine = await go();
  assert.deepEqual([fine.total, fine.notes, fine.lines], [right, [], 0]);
  const raw = gunzipSync(good);
  const other = { ...h, addr: h.addr.map((a) => a + 1) };
  const cases = {
    "cut short": [good.subarray(0, good.length - 40), /cannot be used/],
    "one byte changed": [Buffer.from(good.map((x, i) => (i === good.length >> 1 ? x ^ 255 : x))), /cannot be used/],
    "not gzip": [Buffer.from("no"), /cannot be used/],
    "empty": [Buffer.alloc(0), /cannot be used/],
    "another format": [gzipSync(Buffer.from(raw.toString("latin1").replace('"format":2', '"format":1'), "latin1")), /its format is 1/],
    "another version's": [packHeld(D, f.v + 1, h), /it is of e\.gov version/],
    "columns missing": [gzipSync(raw.subarray(0, raw.length - 5)), /bytes, not/],
    "folders out of order": [packHeld(D, f.v, { ...h, runs: [["e.gov/", 0], ["e.gov/a/", 0]] }), /not in order/],
    "folders that are not the manifest's": [packHeld(D, f.v, { ...h, runs: [["x.gov/", 0]] }), /is not the manifest's/],
    "whole, but other addresses": [packHeld(D, f.v, other), /is not the manifest's/],
  };
  for (const [what, [b, why]] of Object.entries(cases)) {
    writeFileSync(file, b);
    const helds = new Map();
    const x = await go(helds);
    assert.deepEqual([x.total, x.first], [right, fine.first], what);
    assert.equal(x.notes.length, 1, `${what}: ${x.notes}`);
    assert.match(x.notes[0], why, what);
    assert.ok(x.lines > 0, `${what}: read as before`);
    assert.deepEqual([(await go(helds)).total], [right], `${what}: again`);
  }
  rmSync(file);
  const gone = await go();
  assert.deepEqual([gone.total, gone.notes], [right, []], "none there: read as before, nothing to tell");
  // Not there now is not never.
  const helds = new Map();
  await go(helds);
  writeFileSync(file, good);
  assert.equal((await go(helds)).lines, 0);
  // An index whose held file cannot be made is an index.
  rmSync(file);
  const bad = { ...f.st, write: async (p, ...a) => { if (p.endsWith("-held.gz")) throw new Error("no room"); return f.st.write(p, ...a); } };
  const [rep] = await indexDomain({ c, st: bad, domain: D, version: f.v });
  assert.equal(rep.heldError, "no room");
  assert.ok(rep.index);
});

await t("the rows of a branch and of a site, from where hosts and folders begin, are those a look at every key finds", async () => {
  const hosts = ["e.gov", "a.e.gov", "e.gov.uk", "e.gov:8080", "ae.gov"];
  const bits = ["", "a", "a/", "ab/", "a/b/", "a/b/c", "a?x=1/2", "?q=/a/", "a-b/", "a/b?z", "\u{10400}/", "\uE000/x", "é/", "a/\uFFFD", "b/", "b", "Z/", "a//", "/"];
  const prefixes = ["/a", "/a/", "/a/b", "/a/b/", "/a/b/c", "/a?", "/?q=/a/", "/ab", "/zz/", "/a/zz/", "/\u{10400}/", "/\uE000/x", "/é", "//", "/Z/", "/a/b/c/d", "/A"];
  const pathOf = (k) => (k.includes("/") ? k.slice(k.indexOf("/")) : "/");
  let found = 0;
  let empty = 0;
  let reads = 0;
  for (let n = 0; n < 400; n++) {
    const keys = [...new Set([...Array.from({ length: 1 + rnd(120) }, () => `${hosts[rnd(5)]}/${bits[rnd(bits.length)]}${rnd(2) ? bits[rnd(bits.length)] : ""}${rnd(3) ? "" : rnd(9)}`), ...(rnd(3) ? [] : ["bare.gov"])])].sort();
    const size = 1 + rnd(30);
    const chunks = [];
    const starts = [];
    const files = new Map();
    for (let i = 0; i < keys.length; i += size) {
      const ks = keys.slice(i, i + size);
      starts.push(i);
      chunks.push({ path: `m${i}`, first: ks[0], last: ks.at(-1), rows: ks.length });
      files.set(`m${i}`, gzipSync(ks.map((key) => JSON.stringify({ key })).join("\n") + "\n"));
    }
    const runs = runsOfKeys(keys, rnd(4) ? undefined : 3); // sometimes hosts only
    const reader = { read: async (p) => (reads++, files.get(p)) };
    const ps = Array.from({ length: 1 + rnd(3) }, () => prefixes[rnd(prefixes.length)]);
    const mask = new Uint8Array(keys.length);
    for (const [a, b] of await rowsWithin({ runs, docs: keys.length, chunks, starts, reader }, ps)) mask.fill(1, a, b);
    assert.deepEqual(keys.filter((_, i) => mask[i]), keys.filter((k) => ps.some((p) => pathOf(k).startsWith(p))), `${JSON.stringify(ps)} of ${JSON.stringify(keys)}`);
    mask.includes(1) ? found++ : empty++;
    for (const sites of [["e.gov"], ["a.e.gov"], ["gov"], ["e.gov.uk", "ae.gov"], ["none.gov"]]) {
      const ok = runsOfSites(runs, sites);
      const run = keys.map((_, i) => runs.findLastIndex(([, r]) => r <= i));
      assert.deepEqual(keys.filter((_, i) => ok[run[i]]), keys.filter((k) => siteOk(`https://${k}`, sites)), String(sites));
    }
  }
  assert.ok(found > 100 && empty > 20 && reads > 100, `${found} found, ${empty} empty, ${reads} reads`);
  // Whole folders and branches that cannot be there read nothing.
  const keys = ["e.gov/A", "e.gov/a/1", "e.gov/a/2", "e.gov/aa", "e.gov/b/1", "e.gov/c"];
  const none = { read: async (p) => assert.fail(`read ${p}`) };
  const at = { runs: runsOfKeys(keys), docs: 6, chunks: [{ path: "m", first: keys[0] }], starts: [0], reader: none };
  assert.deepEqual(await rowsWithin(at, ["/a/", "/b/"]), [[1, 3], [4, 5]]);
  assert.deepEqual(await rowsWithin(at, ["/aa/x", "/0/", "/a-no/", "/c/", "/zz/"]), []);
});

await t("the held file's rows keep the order of answers where the manifest's differs, and say it again after packing", async () => {
  // In the manifest a surrogate pair stands before U+E000 and after; by bytes it is after both.
  const keys = ["e.gov/a", "e.gov/\u{10400}", "e.gov/\uE000", "e.gov/\uFFFD"];
  assert.deepEqual([...keys].sort(), keys);
  const base = { held: new Map([["p0", new Map([[0, keys[0]], [70_000, [keys[1], keys[3]]]])], ["p1", new Map([[5, keys[2]]])]]), copies: new Map([["p0", [{ key: keys[3], part: "p0", addr: 70_000, n: 0, owner: true }]]]), copied: new Set([keys[3]]), docCount: 4 };
  const h = heldRows(base, keys);
  assert.deepEqual([...h.rank], [0, 3, 1, 2]);
  assert.deepEqual([[...h.part], [...h.addr], [...h.copyRow], [...h.copyN], [...h.copyOwner]], [[0, 0, 1, 0], [0, 70_000, 5, 70_000], [3], [1], [1]]);
  assert.deepEqual(unpackHeld(packHeld(D, 1, h), { domain: D, version: 1, docs: 4 }), h);
  const table = await heldTable({ read: async () => packHeld(D, 1, h) }, D, 1, 4);
  assert.deepEqual([...table.rowAt].filter(Boolean), [1, 2, 3], "the copy is on another's line");
  assert.equal(heldRows({ ...base, held: new Map([["p0", new Map([[0, "a"], [1, "b"]])]]), copies: new Map(), copied: new Set(), docCount: 2 }, ["a", "b"]).rank, null, "the same order: none kept");
  assert.throws(() => heldRows(base, keys.slice(1)), /the manifest names 3 pages/);
  assert.throws(() => heldRows(base, ["x", ...keys.slice(1)]), /not in the manifest/);
  assert.throws(() => heldRows({ ...base, copies: new Map(), copied: new Set() }, keys), /written for one page, and 2 are not its copies/);
  const chunk = Buffer.from('{"a":1}\n{"a":"é"}\n{"a":3}\n');
  assert.deepEqual(linesAt(chunk, [0, 2]), [{ a: 1 }, { a: 3 }]);
  assert.deepEqual(linesAt(chunk, [1]), [{ a: "é" }]);
  assert.throws(() => linesAt(chunk, [1, 3]), /no line 3/);
});

await t("while the newest version's index is being made, a search reads the newest whole one before it, and says so", async () => {
  const f = await corpus([many[0], many[1].slice(0, 20), many[1].slice(20, 40), many[1].slice(40, 60)]);
  const at = (p) => join(f.root, p);
  const index = (v) => at(versionIndexPath(D, v));
  const own = (v) => at(`${segmentBase(D, copiesName(v).own)}/segment.json`);
  const pick = (max = 10) => searchableVersion(f.st, D, 4, max);
  for (const v of [2, 3, 4]) await ensureCopies({ c, st: f.st, domain: D, version: v, tmp: tmp() });
  assert.deepEqual(await pick(), { version: 4 }, "whole: the newest");
  rmSync(own(4));
  assert.deepEqual(await pick(), { version: 3, docs: 200, newest: { version: 4, docs: 220 } }, "indexed, its copies not there yet");
  rmSync(index(4));
  assert.equal((await pick()).version, 3, "no index");
  assert.deepEqual(await pick(1_000), { version: 4 }, "small enough to read whole: the newest");
  rmSync(index(3));
  assert.equal((await pick()).version, 2, "two behind");
  rmSync(own(2));
  assert.equal((await pick()).version, 2, "none has its copies: an indexed one, which makes them itself");
  // What it says is there answers as that version does.
  const o = { c, reader: f.st, indexDir: (n) => at(`corpora/${D}/index/${n}`), domain: D, query: "pump", scope: null, scanMax: 10 };
  const r = await keywordSearch({ ...o, version: 2 });
  assert.equal(r.path, "index");
  assert.equal(r.total, (await scan({ ...f, v: 2 }, "pump")).length);
  await assert.rejects(keywordSearch({ ...o, version: 4 }), /has no index yet/);
  assert.equal(behindOf({ version: 2, docs: 1800 }, { version: 4, docs: 2200 }), "Searched version 2 (1,800 pages). Version 4 (2,200 pages) was published since; it can be searched once its index is built.");
  for (const v of [1, 2]) rmSync(index(v));
  assert.deepEqual(await pick(), { version: 4 }, "none is indexed: the newest, and its refusal");
});

await t("ahead gives results in order, with no more than n going, and an error where it is", async () => {
  let going = 0;
  let most = 0;
  const f = async (x) => {
    most = Math.max(most, ++going);
    await new Promise((r) => setTimeout(r, 10 - x));
    going--;
    if (x === 7) throw new Error("seven");
    return x;
  };
  const out = [];
  await assert.rejects(async () => { for await (const v of ahead([1, 2, 3, 4, 5, 6, 7, 8, 9], 3, f)) out.push(v); }, /seven/);
  assert.deepEqual(out, [1, 2, 3, 4, 5, 6]);
  assert.equal(most, 3);
});

if (failures) process.exit(1);
