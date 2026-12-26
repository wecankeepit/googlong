// Reading a large corpus, the working slice (PLAN, "Step 6a"): an index built a part at a time, as a
// clone publishes, answering googlong's grammar exactly. The control is a brute-force scan of the
// same text through the same gate (query.ts `matchesQuery`): for every query, every version, every
// selection, the index's answer is the scan's, page for page.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import { dirStore } from "../lib/merge/store.js";
import { objectStoreOf } from "../lib/clone/store.js";
import { writePart, publishParts, heldTexts } from "../lib/vendor/publish.js";
import { docId } from "../lib/vendor/clone-parts.js";
import { indexPart } from "../lib/read/build.js";
import { searchSelection, scanSelection, selectionRows } from "../lib/read/search.js";
import { docKeys, planOf, SF } from "../lib/read/keys.js";
import { parseQuery } from "../lib/vendor/query.js";
import { genDocs, rng, FUNCTION_WORDS, PHRASES } from "../scripts/read-corpus-gen.mjs";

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
const doc = (path, text, title = "t", capturedAt = "2025-01-01T00:00:00Z") => ({ url: `https://www.e.gov${path}`, title, text, capturedAt, crawl: "CC-MAIN-2025-05", words: text.split(/\s+/).length, source: "cc" });

// Every rule of the gate, by hand.
const HAND1 = [
  doc("/a/boxes", "We packed the boxes and the pages. The university library."),
  doc("/a/universe", "The universe is large. A box of pages."),
  doc("/a/phrase", "Food safety rules are strict; xfood safety is not a word."),
  doc("/a/sep", "food, safety apart: not a phrase here"),
  doc("/a/gpt", "The GPT-4 model and covid-19 data."),
  doc("/a/gpt4o", "The GPT-4o model is another."),
  doc("/a/cafe", "Un café à Zürich, naïve résumé."),
  doc("/b/zh", "我们研究记忆的形成和学习的过程。"),
  doc("/b/ja", "ひらがなとカタカナの記憶について"),
  doc("/b/th", "ภาษาไทยเป็นภาษาที่สวยงาม"),
  doc("/b/old", "This page will be replaced by a newer capture about rockets."),
  doc("/b/dup", "The same text twice."),
  doc("/b/dup2", "The same text twice."),
  // Layout 3: one text, stored once; this address's title is its own (the segment has the line's).
  doc("/b/dup3", "The same text twice.", "zebra stripes"),
];
const HAND2 = [
  doc("/b/old", "The newer capture is about submarines, not the earlier subject.", "t", "2025-06-01T00:00:00Z"),
  doc("/c/new", "A new section on food safety and machine learning, with GPT-4 notes."),
  doc("/c/boxing", "Boxing and boxed lunches; the box."),
  // A text part 1 stores: this row points there, with its own URL and title.
  doc("/c/lent", "The same text twice.", "okapi"),
];
const QUERIES = [
  "boxes", "box", "pages", "universe", "university", "\"food safety\"", "\"ood safe\"", "\"safety rules\"", "food safety", "gpt-4", "covid-19", "gpt-4o",
  "cafe", "zurich", "naive resume", "记忆", "记", "学习 过程", "記憶", "ภาษาไทย", "rockets", "submarines", "box -boxes", "box OR rockets", "\"food safety\" -xfood",
  "pages -\"box of\"", "same text", "zebra", "okapi", "lent", "dup2", "zebra -okapi", "same -zebra", "twice -lent", "\"same text\" okapi", "nothing-like-this", "site:e.gov box", "site:other.gov box", "-box", "\"s\"", "\"model\"", "e.gov", "www", "https",
];

const db = await DuckDBInstance.create(":memory:");
const c = await db.connect();

async function corpus(parts) {
  const root = mkdtempSync(join(tmpdir(), "read-"));
  const st = objectStoreOf(dirStore(root));
  const versions = [];
  let prev = null;
  for (const [k, docs] of parts.entries()) {
    await writePart(st, { domain: D, part: `p${k}`, docs, shardBytes: 4_000, held: await heldTexts(st, D, prev, docs.map((d) => docId(d.text))) });
    prev = (await publishParts(st, { domain: D, previous: prev, part: `p${k}`, capped: false, scope: [], chunkRows: 7 })).version;
    versions.push(prev);
  }
  return { root, st, versions, indexDir: (p) => join(root, `corpora/${D}/index/${p}`) };
}

const same = async (f, version, query, selection = {}, at = "") => {
  const got = await searchSelection({ c, reader: f.st, indexDir: f.indexDir, domain: D, version, selection, query });
  const want = await scanSelection({ reader: f.st, domain: D, version, selection, query });
  assert.deepEqual(got.rows.map((r) => r.url), want.rows.map((r) => r.url), `${at} v${version} ${JSON.stringify(selection)} [${query}]`);
  return got;
};

await t("the index is built a part at a time; the first part's segment is untouched by the second; every version answers as the scan does", async () => {
  const f = await corpus([HAND1, HAND2]);
  await indexPart(c, f.st, D, "p0", f.indexDir("p0"));
  // Version 1 is answerable before part 2 exists.
  for (const q of QUERIES) await same(f, 1, q, {}, "before part 2:");
  const hash = (p) => createHash("sha1").update(readFileSync(join(f.indexDir("p0"), p))).digest("hex");
  const before = ["postings.parquet", "dict.parquet", "rdict.parquet"].map(hash);
  await indexPart(c, f.st, D, "p1", f.indexDir("p1"));
  assert.deepEqual(["postings.parquet", "dict.parquet", "rdict.parquet"].map(hash), before, "the first segment is never rewritten");
  for (const v of f.versions) for (const q of QUERIES) await same(f, v, q, {}, "after:");
  // Keep every version: v1 still sees the old capture of /b/old, v2 the new one.
  assert.deepEqual((await same(f, 1, "rockets")).rows.map((r) => r.url), ["https://www.e.gov/b/old"]);
  assert.deepEqual((await same(f, 2, "rockets")).rows.length, 0);
  assert.deepEqual((await same(f, 2, "submarines")).rows.map((r) => r.url), ["https://www.e.gov/b/old"]);
  // Selections by identity prefix.
  for (const q of QUERIES) await same(f, 2, q, { prefixes: ["e.gov/a/"] }, "in /a/:");
  for (const q of QUERIES) await same(f, 2, q, { prefixes: ["e.gov/b/", "e.gov/c/"] }, "in /b/ and /c/:");
});

await t("exactness by hand: light stems only, no Porter; a phrase is a substring of the text; bounded punctuation; diacritics folded; space-free scripts", async () => {
  const f = await corpus([HAND1, HAND2]);
  for (const p of ["p0", "p1"]) await indexPart(c, f.st, D, p, f.indexDir(p));
  const urls = async (q) => (await same(f, 2, q)).rows.map((r) => r.url.replace("https://www.e.gov", ""));
  assert.deepEqual(await urls("university"), ["/a/boxes"], "university is not universe");
  assert.deepEqual(await urls("box"), ["/a/boxes", "/a/universe", "/c/boxing"], "box: boxes (variant), box; not boxing");
  assert.deepEqual(await urls("\"ood safe\""), ["/a/phrase", "/c/new"], "a phrase is a substring, as the gate tests it");
  assert.deepEqual(await urls("\"food safety\""), ["/a/phrase", "/c/new"], "xfood safety and food safety; not 'food, safety'");
  assert.deepEqual(await urls("gpt-4"), ["/a/gpt", "/c/new"], "not GPT-4o");
  assert.deepEqual(await urls("cafe zurich"), ["/a/cafe"]);
  assert.deepEqual(await urls("记忆"), ["/b/zh"]);
  assert.deepEqual(await urls("記憶"), ["/b/ja"]);
  assert.deepEqual(await urls("ภาษาไทย"), ["/b/th"]);
  assert.deepEqual(await urls("nothing-like-this"), [], "zero means zero");
  // The plan: bare terms are answered from the postings alone; a phrase reads text.
  assert.equal(planOf(parseQuery("box OR rockets -university")).verify, false);
  assert.equal((await same(f, 2, "box OR rockets -university", { prefixes: ["e.gov/a/"] })).cost.text.bytes, 0, "no text read");
  // Over the whole version, only the rows whose stored line is another address's are read.
  const lent = (await selectionRows(f.st, D, 2, {})).rows.filter((r) => r.borrowed).map((r) => r.key).sort();
  assert.deepEqual(lent, ["e.gov/b/dup2", "e.gov/b/dup3", "e.gov/c/lent"]);
  assert.equal((await same(f, 2, "box OR rockets -university")).cost.textByDocument.requests, lent.length);
  assert.deepEqual(await urls("zebra"), ["/b/dup3"], "a borrowed row's own title");
  assert.deepEqual(await urls("okapi"), ["/c/lent"]);
  assert.deepEqual(await urls("lent"), ["/c/lent"], "a borrowed row's own URL");
  assert.deepEqual(await urls("\"same text\""), ["/b/dup", "/b/dup2", "/b/dup3", "/c/lent"], "every address of the text");
  assert.equal(planOf(parseQuery("\"food safety\"")).verify, true);
  // A space-free document's keys are its characters and bigrams.
  assert.ok(docKeys({ text: "记忆" }).has(`${SF}记忆`));
});

await t("random corpora: hundreds of documents over two parts, a thousand generated queries, every answer equal to the scan", async () => {
  const vocab = [...FUNCTION_WORDS, ...Array.from({ length: 3_000 }, (_, i) => `w${i.toString(36)}`), "boxes", "box", "pages"];
  const docs = [...genDocs({ n: 400, seed: 11, vocab, meanWords: 120, sigma: 0.8, cjk: 0.05, sections: 12 })].map((d) => ({ ...d, crawl: "CC-MAIN-2025-05", source: "cc" }));
  // Part 2 re-captures a fifth of part 1's pages with new text, and adds its own.
  const again = docs.slice(0, 40).map((d, i) => ({ ...d, text: `${d.text} recaptured ${i}`, capturedAt: "2026-01-01T00:00:00Z" }));
  const f = await corpus([docs.slice(0, 250), [...docs.slice(250), ...again]]);
  for (const p of ["p0", "p1"]) await indexPart(c, f.st, D, p, f.indexDir(p));
  const r = rng(5);
  const words = (d) => d.text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const any = () => docs[Math.floor(r() * docs.length)];
  const qs = [];
  for (let i = 0; i < 250; i++) {
    const w = words(any());
    const a = w[Math.floor(r() * w.length)] ?? "x";
    const b = w[Math.floor(r() * w.length)] ?? "y";
    const k = Math.floor(r() * w.length);
    const phrase = w.slice(k, k + 2 + Math.floor(r() * 2)).join(" ");
    const cut = phrase.slice(1, -1);
    qs.push(a, `${a} ${b}`, `"${phrase}"`, `"${cut}"`, `${a} OR ${b} -${vocab[Math.floor(r() * 40)]}`, `"${PHRASES[i % PHRASES.length]}" ${a}`);
  }
  const sels = [{}, { prefixes: ["synth.gov/s0/"] }, { prefixes: ["synth.gov/s1/", "synth.gov/s3/t1"] }];
  let n = 0;
  for (const q of qs.slice(0, 1_000)) {
    for (const v of f.versions) await same(f, v, q, sels[n % sels.length], `#${n}`);
    n++;
  }
  assert.ok(n >= 1_000);
});

await t("the existing agent answers over the index read by range: search, read, a verified quote; the whole answer exact, no cap, no ranking", async () => {
  const { runDomainAgent } = await import("../../functions/lib/domainAgent.js");
  const { lineTerms, linesOf } = await import("../../functions/lib/domainCorpus.js");
  const { rangedIndex } = await import("../lib/read/agentIndex.js");
  const f = await corpus([HAND1, HAND2]);
  for (const p of ["p0", "p1"]) await indexPart(c, f.st, D, p, f.indexDir(p));
  const index = await rangedIndex({ c, reader: f.st, indexDir: f.indexDir, domain: D, version: 2, selection: {}, lineTerms, linesOf });
  // A model that reads the tools' answers: search, read the first hit, quote its first line.
  const last = (h) => h[h.length - 1].parts.map((p) => p.functionResponse?.response).filter(Boolean)[0];
  let n = 0;
  const driver = {
    model: "fake",
    price: { input: 0, output: 0 },
    async turn(history) {
      n++;
      let calls;
      if (n === 1) calls = [{ name: "search", args: { query: "\"food safety\"" } }];
      else if (n === 2) calls = [{ name: "read", args: { id: last(history).results[0].id } }];
      else {
        const r = last(history);
        calls = [{ name: "submit_results", args: { results: [{ id: r.id, quotes: [{ line: 1, text: r.lines[0].text }] }], statement: "One page." } }];
      }
      return { content: { role: "model", parts: calls.map((x) => ({ functionCall: x })) }, calls, text: "", costDollars: 0, tokensIn: 0, tokensOut: 0, ms: 1 };
    },
  };
  const r = await runDomainAgent({ question: "food safety", domain: D, index, driver });
  assert.equal(r.stoppedBy, "submitted");
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].status, "read");
  assert.equal(r.hits[0].evidence.length, 1, "the quote was verified against the lines shown");
  const search = r.steps.find((s) => s.kind === "tool" && s.name === "search");
  assert.match(search.summary, /→ 2 \(segments\)/, "the total is the scan's, exact");
  assert.ok(index.cost.index.bytes > 0 && index.cost.text.bytes > 0);
});

await t("segments at publish, merged in tiers: each version answers as the scan through its own v{n}.json; every index file is written once and an old version's stay valid", async () => {
  const { indexVersion, coverOf, sourcesOf, readVersionIndex } = await import("../lib/read/tiers.js");
  const { indexDomain } = await import("../lib/corpusIndex.js");
  const TIERS = [2, 4];
  const vocab = [...FUNCTION_WORDS, ...Array.from({ length: 800 }, (_, i) => `w${i.toString(36)}`), "boxes", "box"];
  const docs = [...genDocs({ n: 270, seed: 3, vocab, meanWords: 60, sigma: 0.6, cjk: 0.05, sections: 9 })].map((d) => ({ ...d, crawl: "CC-MAIN-2025-05", source: "cc" }));
  // Nine parts of 30; parts 5 and 8 re-capture earlier pages with new text, and one repeats a text.
  const runs = Array.from({ length: 9 }, (_, k) => docs.slice(k * 30, (k + 1) * 30));
  runs[4] = [...runs[4], ...docs.slice(0, 10).map((d, i) => ({ ...d, text: `${d.text} again ${i}`, capturedAt: "2026-01-01T00:00:00Z" }))];
  runs[7] = [...runs[7], { ...docs[40], url: "https://www.e.gov/s1/t1/elsewhere", title: "okapi" }];
  const root = mkdtempSync(join(tmpdir(), "tiers-"));
  const st = objectStoreOf(dirStore(root));
  const indexDir = (name) => join(root, `corpora/${D}/index/${name}`);
  const files = () => new Map(readdirSync(join(root, `corpora/${D}/index`), { recursive: true }).filter((f) => /\.(parquet|json)$/.test(f)).map((f) => [f, createHash("sha1").update(readFileSync(join(root, `corpora/${D}/index`, f))).digest("hex")]));
  const r = rng(9);
  const qs = [];
  for (let i = 0; i < 40; i++) {
    const w = docs[Math.floor(r() * docs.length)].text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const a = w[Math.floor(r() * w.length)] ?? "x";
    const b = w[Math.floor(r() * w.length)] ?? "y";
    qs.push(i % 4 === 0 ? `${a} -${b}` : i % 4 === 1 ? `${a} OR ${b}` : i % 4 === 2 ? `"${a} ${b}"` : `${a} ${b}`);
  }
  qs.push("okapi", "again", "box");
  let prev = null;
  const seen = new Map();
  const answers = new Map();
  const ask = async (v) => {
    const out = [];
    for (const q of qs) {
      const got = await searchSelection({ c, reader: st, indexDir, domain: D, version: v, selection: {}, query: q });
      const want = await scanSelection({ reader: st, domain: D, version: v, selection: {}, query: q });
      assert.deepEqual(got.rows.map((x) => x.url), want.rows.map((x) => x.url), `v${v} [${q}]`);
      assert.equal(got.fromVersionIndex, true);
      out.push(got.rows.map((x) => x.url));
    }
    return out;
  };
  for (const [k, part] of runs.entries()) {
    await writePart(st, { domain: D, part: `p${k}`, docs: part, shardBytes: 3_000, held: await heldTexts(st, D, prev, part.map((d) => docId(d.text))) });
    prev = (await publishParts(st, { domain: D, previous: prev, part: `p${k}`, capped: false, scope: [], chunkRows: 9 })).version;
    const rep = await indexVersion({ c, st, domain: D, version: prev, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")), tiers: TIERS });
    assert.deepEqual(rep.built, [`p${k}`], "the new part's segment, built at its publish");
    // Groups complete at the 2nd, 4th, 6th, 8th part: a merge then and only then.
    assert.deepEqual(rep.merged.length, { 1: 1, 3: 2, 5: 1, 7: 2 }[k] ?? 0, `merges at part ${k + 1}`);
    assert.deepEqual(rep.index.segments, coverOf(runs.slice(0, k + 1).map((_, j) => `p${j}`), TIERS));
    answers.set(prev, await ask(prev));
    // Nothing written before is written again.
    const now = files();
    for (const [f, h] of seen) assert.equal(now.get(f), h, `${f} rewritten`);
    for (const [f, h] of now) seen.set(f, h);
  }
  const v9 = await readVersionIndex(st, D, prev);
  assert.deepEqual(v9.segments.map((x) => [x.tier, x.parts.length]), [[2, 4], [2, 4], [0, 1]]);
  assert.deepEqual(sourcesOf(v9.segments[0], TIERS).map((x) => x.tier), [1, 1], "a tier-2 segment is merged from its tier-1 segments");
  // Every old version, after every later merge: the same answers, through the segments its file names.
  for (const [v, a] of answers) assert.deepEqual(await ask(v), a, `v${v} after all publishes`);
  // Fewer segments read than parts.
  const g = await searchSelection({ c, reader: st, indexDir, domain: D, version: prev, selection: {}, query: "box" });
  assert.equal(g.segments, 3);
  // Asked again: the version's file is returned as it is, nothing built.
  const again = await indexVersion({ c, st, domain: D, version: prev, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")), tiers: TIERS });
  assert.deepEqual([again.built, again.merged], [[], []]);
  assert.deepEqual(again.index, v9);
  // Backfill: a corpus published without indexing gets every version's file from one task, newest first.
  const root2 = mkdtempSync(join(tmpdir(), "tiers2-"));
  const st2 = objectStoreOf(dirStore(root2));
  let p2 = null;
  for (const [k, part] of runs.slice(0, 5).entries()) {
    await writePart(st2, { domain: D, part: `p${k}`, docs: part, shardBytes: 3_000 });
    p2 = (await publishParts(st2, { domain: D, previous: p2, part: `p${k}`, capped: false, scope: [], chunkRows: 9 })).version;
  }
  const reps = await indexDomain({ c, st: st2, domain: D, version: p2, tiers: TIERS });
  assert.deepEqual(reps.map((x) => x.version), [5, 4, 3, 2, 1]);
  assert.deepEqual(reps[0].built.length, 5, "the newest builds every part's segment; the older reuse them");
  assert.ok(reps.slice(1).every((x) => x.built.length === 0));
  for (let v = 1; v <= 5; v++) assert.ok(await readVersionIndex(st2, D, v), `v${v}.json`);
  // `asIs`: where a top-tier merge is due and not there, its tier-1 segments stand in; the answers are the same, and a later version makes it.
  const root3 = mkdtempSync(join(tmpdir(), "tiers3-"));
  const st3 = objectStoreOf(dirStore(root3));
  const index3 = (v, asIs) => indexVersion({ c, st: st3, domain: D, version: v, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")), tiers: TIERS, asIs });
  let p3 = null;
  for (const [k, part] of runs.slice(0, 5).entries()) {
    await writePart(st3, { domain: D, part: `p${k}`, docs: part, shardBytes: 3_000 });
    p3 = (await publishParts(st3, { domain: D, previous: p3, part: `p${k}`, capped: false, scope: [], chunkRows: 9 })).version;
  }
  const held = await index3(4, true);
  assert.deepEqual(held.index.segments.map((x) => [x.tier, x.parts.length]), [[1, 2], [1, 2]]);
  assert.deepEqual(held.index.segments, sourcesOf(coverOf(["p0", "p1", "p2", "p3"], TIERS)[0], TIERS));
  for (const q of qs) {
    const got = await searchSelection({ c, reader: st3, indexDir: (name) => join(root3, `corpora/${D}/index/${name}`), domain: D, version: 4, selection: {}, query: q });
    const want = await scanSelection({ reader: st3, domain: D, version: 4, selection: {}, query: q });
    assert.deepEqual(got.rows.map((x) => x.url), want.rows.map((x) => x.url), `asIs [${q}]`);
  }
  const later = await index3(5, false);
  assert.deepEqual([later.merged.length, later.index.segments.map((x) => x.tier)], [1, [2, 0]], "made by the next version");
  // A merge sorted in slices of the alphabet writes the same rows in the same order as one sorted at once.
  const { mergeSegments, mergedName } = await import("../lib/read/tiers.js");
  const srcs = ["p0", "p1", "p2", "p3"].map((p) => ({ dir: join(root3, `corpora/${D}/index/${p}`), parts: [p] }));
  const ref = { name: mergedName(1, ["p0", "p1", "p2", "p3"]), tier: 1, parts: ["p0", "p1", "p2", "p3"] };
  const rowsOf = async (sliceRows) => {
    const out = mkdtempSync(join(tmpdir(), "slices-"));
    const info = await mergeSegments(c, srcs, out, ref, sliceRows);
    assert.deepEqual(readdirSync(out).filter((f) => f.startsWith("slice-")), []);
    const all = {};
    for (const f of ["postings", "dict", "rdict", "lines"]) all[f] = (await c.runAndReadAll(`SELECT * FROM read_parquet('${out}/${f}.parquet')`)).getRows().map((x) => x.map(String).join("\u0001"));
    return { all, n: info.postings };
  };
  const once = await rowsOf(1e9);
  assert.ok(once.n > 1_000);
  for (const k of [97, 1_000, Math.ceil(once.n / 2)]) assert.deepEqual((await rowsOf(k)).all, once.all, `slices of ${k}`);
  // The task is asked once a domain a window: a second publish in it is the same task.
  const { indexTaskId, INDEX_WINDOW_S } = await import("../lib/corpusIndex.js");
  const w = INDEX_WINDOW_S * 1000;
  assert.equal(indexTaskId("e.gov", 10 * w + 1), indexTaskId("e.gov", 11 * w - 1));
  assert.notEqual(indexTaskId("e.gov", 10 * w + 1), indexTaskId("e.gov", 11 * w + 1));
});

await t("a layout-1 start: its carried text has no segment; its rows are read and decided by the gate, the rest by the segments", async () => {
  const { publishVersion } = await import("../../functions/lib/clone.js");
  const { indexVersion } = await import("../lib/read/tiers.js");
  const root = mkdtempSync(join(tmpdir(), "tiers-l1-"));
  const st = objectStoreOf(dirStore(root));
  const v1 = await publishVersion(st, { domain: D, previous: null, docs: HAND1.map((d) => ({ ...d, text: `${d.text} first` })), capped: false, scope: [], shardBytes: 4_000 });
  await writePart(st, { domain: D, part: "p1", docs: HAND2, shardBytes: 4_000 });
  const v2 = (await publishParts(st, { domain: D, previous: v1.version, part: "p1", capped: false, scope: [], chunkRows: 7 })).version;
  const rep = await indexVersion({ c, st, domain: D, version: v2, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")) });
  assert.deepEqual(rep.index.unindexed, ["@v1"]);
  assert.deepEqual(rep.built, ["p1"]);
  const indexDir = (name) => join(root, `corpora/${D}/index/${name}`);
  for (const q of QUERIES) {
    const got = await searchSelection({ c, reader: st, indexDir, domain: D, version: v2, selection: {}, query: q });
    const want = await scanSelection({ reader: st, domain: D, version: v2, selection: {}, query: q });
    assert.deepEqual(got.rows.map((x) => x.url), want.rows.map((x) => x.url), q);
  }
  assert.equal((await indexVersion({ c, st, domain: D, version: v1.version, tmp: mkdtempSync(join(tmpdir(), "tiers-tmp-")) })).index, null, "a layout-1 version has no index");
});

await t("index-verify: a live index equals the brute-force scan on every fixed and generated query; seen to fail on a segment missing one posting and on an index file naming a wrong segment", async () => {
  const { indexVersion } = await import("../lib/read/tiers.js");
  const { verifyIndex } = await import("../lib/read/verifyIndex.js");
  const { cpSync, writeFileSync: wf } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const TIERS = [2, 4];
  const vocab = [...FUNCTION_WORDS, ...Array.from({ length: 600 }, (_, i) => `w${i.toString(36)}`)];
  const docs = [...genDocs({ n: 150, seed: 21, vocab, meanWords: 60, sigma: 0.5, cjk: 0.08, sections: 5 })].map((d) => ({ ...d, crawl: "CC-MAIN-2025-05", source: "cc" }));
  const root = mkdtempSync(join(tmpdir(), "iv-"));
  const st = objectStoreOf(dirStore(root));
  let v = null;
  for (let k = 0; k < 5; k++) {
    const part = docs.slice(k * 30, (k + 1) * 30);
    await writePart(st, { domain: D, part: `p${k}`, docs: part, shardBytes: 3_000, held: await heldTexts(st, D, v, part.map((d) => docId(d.text))) });
    v = (await publishParts(st, { domain: D, previous: v, part: `p${k}`, capped: false, scope: [], chunkRows: 9 })).version;
    await indexVersion({ c, st, domain: D, version: v, tmp: mkdtempSync(join(tmpdir(), "iv-tmp-")), tiers: TIERS });
  }
  const run = async (r) => verifyIndex({ c, reader: objectStoreOf(dirStore(r)), indexDir: (n) => join(r, `corpora/${D}/index/${n}`), domain: D, version: v, seed: 3 });
  const clean = await run(root);
  assert.deepEqual(clean.differences, []);
  assert.equal(clean.fromVersionIndex, true);
  const kinds = new Set(clean.queries.map((q) => q.kind));
  for (const k of ["fixed", "term", "and", "phrase", "exclude", "or", "site", "punctuated", "space-free"]) assert.ok(kinds.has(k), k);
  assert.ok(clean.matched.some((m) => m > 0) && clean.matched.some((m) => m === 0), "some answers have matches, some are empty");
  // The script: at most ten lines, exit 0.
  const script = fileURLToPath(new URL("../scripts/index-verify.mjs", import.meta.url));
  const out = execFileSync("node", [script, D, String(v), "--root", root, "--seed", "3"], { encoding: "utf8" }).trim().split("\n");
  assert.ok(out.length <= 10 && /^OK: all \d+ answers equal/.test(out.at(-1)), out.join("\n"));
  const fails = (r) => {
    try {
      execFileSync("node", [script, D, String(v), "--root", r, "--seed", "3"], { encoding: "utf8" });
      return null;
    } catch (e) {
      return { code: e.status, out: e.stdout };
    }
  };
  // Break 1: one posting of a generated term removed from the segment that holds it.
  const term = clean.queries.find((q, i) => q.kind === "term" && clean.matched[i] > 0).q;
  const b1 = mkdtempSync(join(tmpdir(), "iv-b1-"));
  cpSync(root, b1, { recursive: true });
  const vi = JSON.parse(readFileSync(join(b1, `corpora/${D}/index/v${v}.json`), "utf8"));
  let removed = false;
  for (const s of vi.segments) {
    const f = join(b1, `corpora/${D}/index/${s.name}/postings.parquet`);
    const [hit] = (await c.runAndReadAll(`SELECT doc FROM read_parquet('${f}') WHERE key = '${term}' LIMIT 1`)).getRows();
    if (!hit) continue;
    await c.run(`COPY (SELECT key, doc FROM read_parquet('${f}') WHERE NOT (key = '${term}' AND doc = ${hit[0]}) ORDER BY key, doc) TO '${f}.new' (FORMAT PARQUET)`);
    cpSync(`${f}.new`, f);
    removed = true;
    break;
  }
  assert.ok(removed);
  const r1 = await run(b1);
  assert.ok(r1.differences.some((d) => d.q === term && d.onlyScan.length === 1), `the term ${term}`);
  const f1 = fails(b1);
  assert.equal(f1?.code, 1);
  assert.match(f1.out, new RegExp(`DIFFERENT \\[${term}\\]`));
  // Break 2: the version's index file names another part's segment for a part.
  const b2 = mkdtempSync(join(tmpdir(), "iv-b2-"));
  cpSync(root, b2, { recursive: true });
  const p2 = join(b2, `corpora/${D}/index/v${v}.json`);
  const vi2 = JSON.parse(readFileSync(p2, "utf8"));
  const last = vi2.segments.at(-1);
  assert.equal(last.tier, 0);
  last.name = "p0";
  wf(p2, JSON.stringify(vi2));
  const r2 = await run(b2);
  assert.ok(r2.differences.length > 0);
  assert.equal(fails(b2)?.code, 1);
});

await t("the description for outside agents names every object class, the listing's every column, and the four reads from a prefix to text", async () => {
  const { describeCorpus } = await import("../lib/read/describe.js");
  const { SCHEMA } = await import("../lib/merge/merge.js");
  const md = describeCorpus({ domain: "fda.gov", bucket: "domain-corpora-000000000000", version: 7, docs: 1_370_000, parts: Array(137).fill("p"), chunks: 69, listing: { runId: "r1", files: 10, rows: 4_707_604, schema: SCHEMA }, indexed: true });
  for (const k of ["archive/r1/", "files/NNNNN.parquet", "cube*.parquet", "v{n}/meta.json", "manifest/", "parts/{part}/text/NNNNN.jsonl.gz", "index/{part}/", "postings.parquet", "dict.parquet", "rdict.parquet", "segment.json", "shard × 65536 + line", "private today"]) assert.ok(md.includes(k), k);
  for (const col of SCHEMA) assert.ok(md.includes(`\`${col.name}\` ${col.type}`), col.name);
  assert.match(md, /## From a URL prefix to text, in four reads/);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
