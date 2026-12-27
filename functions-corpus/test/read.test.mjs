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
import { dirStore } from "../lib/merge/store.js";
import { objectStoreOf } from "../lib/clone/store.js";
import { writePart, publishParts, heldTexts } from "../lib/vendor/publish.js";
import { docId } from "../lib/vendor/clone-parts.js";
import { indexPart } from "../lib/read/build.js";
import { searchSelection, scanSelection, selectionRows } from "../lib/read/search.js";
import { docKeys, planOf, SF } from "../lib/read/keys.js";
import { parseQuery } from "../lib/vendor/query.js";
import { genDocs, FUNCTION_WORDS } from "../scripts/read-corpus-gen.mjs";
import { c, corpus, D, doc, done, HAND1, HAND2, QUERIES, same, t } from "./read.shared.mjs";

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

await t("the random queries' files ask all thousand, once each, and every file is run", async () => {
  const { RANDOM_FILES, RANDOM_QUERIES, shareOf } = await import("./readRandom.cases.mjs");
  const asked = Array.from({ length: RANDOM_FILES }, (_, i) => shareOf(i + 1)).flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i));
  assert.deepEqual(asked, Array.from({ length: RANDOM_QUERIES }, (_, i) => i));
  const script = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.test;
  const files = readdirSync(fileURLToPath(new URL(".", import.meta.url))).filter((f) => /^read\w*\.test\.mjs$/.test(f));
  assert.equal(files.length, RANDOM_FILES + 2);
  for (const f of files) assert.ok(script.includes(`node test/${f}`), f);
  for (let k = 1; k <= RANDOM_FILES; k++) assert.ok(readFileSync(new URL(`readRandom${k}.test.mjs`, import.meta.url), "utf8").includes(`await randomCases(${k});`), `${k}`);
});

done();
