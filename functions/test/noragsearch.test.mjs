// noragsearch, offline: the model is a fake `fetch`, the corpus a directory in the fixed layout.
//
// What is tested is what would fail silently: a document that vanishes from the result instead of
// being reported, binder membership that follows corpus order, a 429 treated as a failure instead
// of a reason to wait, and a ceiling or deadline that lets queued calls through.
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, createReadStream, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  runNorag,
  estimateCost,
  capacityRefusal,
  shardPath,
  statusOf,
  retryDelayOf,
  Limiter,
  shapeResponse,
  MAX_TOKENS_PER_INVOCATION,
  DEFAULT_CEILING_USD,
  scopeTally,
  needsConfirmation,
  domainSearchKey,
  requestScope,
  graderAccess,
} from "../lib/noragsearch.js";
import { parseScope } from "../lib/scope.js";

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

// ---- a corpus in the fixed layout ----
function makeCorpus(
  n,
  {
    perShard = 50, missing = [], extra = 0, long = [],
    urlOf = (i) => `https://example.test/p/${i}`,
    aboutOf = (i) => i % 7 === 0,
    tokensOf = null,
  } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), "norag-"));
  mkdirSync(join(dir, "text"));
  const rows = [];
  const shards = new Map();
  for (let i = 0; i < n; i++) {
    const id = `d${String(i).padStart(5, "0")}`;
    const shard = Math.floor(i / perShard);
    const text = `Document ${i}. ` + (aboutOf(i) ? "This is about descaling espresso machines in detail. " : "Unrelated prose. ").repeat(long.includes(i) ? 400 : 20);
    const words = text.split(/\s+/).filter(Boolean).length;
    const url = urlOf(i);
    rows.push({ id, url, title: `Page ${i}`, words, tokensEst: tokensOf ? tokensOf(i) : Math.ceil(text.length / 4), shard, line: i % perShard });
    if (!missing.includes(id)) {
      if (!shards.has(shard)) shards.set(shard, []);
      shards.get(shard).push({ id, url, title: `Page ${i}`, text });
    }
  }
  for (let k = 0; k < extra; k++) shards.get(0).push({ id: `stray${k}`, url: "u", title: "t", text: "x" });
  writeFileSync(join(dir, "manifest.jsonl.gz"), gzipSync(rows.map((r) => JSON.stringify(r)).join("\n")));
  for (const [s, lines] of shards) writeFileSync(join(dir, shardPath(s)), gzipSync(lines.map((l) => JSON.stringify(l)).join("\n")));
  const tokensEst = rows.reduce((a, r) => a + r.tokensEst, 0);
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ layout: 1, domain: "example.test", version: 1, builtAt: 0, docs: n, words: 0, tokensEst }));
  const opened = [];
  return { source: { open: async (p) => (opened.push(p), createReadStream(join(dir, p))) }, rows, dir, opened, tokensEst };
}

// ---- a fake Gemini ----
// Grades every candidate it is shown: A when the body mentions espresso, F otherwise. Options let
// it answer 429 a number of times, skip ids, or record the order it saw candidates in.
function fakeGemini({ fail429 = 0, skipEvery = 0, record = null, latency = 0 } = {}) {
  let n429 = fail429;
  let calls = 0;
  let inFlight = 0;
  let peak = 0;
  const fake = async (_url, init) => {
    calls++;
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      if (latency) await new Promise((r) => setTimeout(r, latency));
      if (n429 > 0) {
        n429--;
        return new Response(JSON.stringify({ error: { code: 429, details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0.01s" }] } }), { status: 429 });
      }
      const body = JSON.parse(init.body);
      const prompt = body.contents[0].parts[0].text;
      const blocks = prompt.split(/\n# (C\d+)\n/).slice(1);
      const verdicts = [];
      for (let i = 0; i < blocks.length; i += 2) {
        const id = blocks[i];
        const text = blocks[i + 1];
        const url = /\n(https?:\/\/\S+)\n/.exec(text)?.[1];
        record?.push({ id, url });
        if (skipEvery && Number(id.slice(1)) % skipEvery === 0) continue;
        verdicts.push({ candidate_id: id, rationale: "says so", grade: /espresso/.test(text) ? "A" : "F" });
      }
      const reply = JSON.stringify({ searcher_wants: "how to descale", verdicts });
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: reply }] } }],
        usageMetadata: { promptTokenCount: Math.ceil(prompt.length / 4), candidatesTokenCount: verdicts.length * 20 },
      }), { status: 200 });
    } finally {
      inFlight--;
    }
  };
  fake.stats = () => ({ calls, peak });
  return fake;
}

const base = (o = {}) => ({
  query: "how do I descale an espresso machine",
  lang: "en",
  apiKey: "test",
  ceilingUsd: 10,
  deadlineAt: Date.now() + 60_000,
  concurrency: { start: 4, max: 4 },
  sleep: async () => {},
  ...o,
});

await t("the grader through bloomwinnow: Google's body at its address with its key, Google's 429 waited out, its own refusal final", async () => {
  const access = graderAccess("https://paid.test/", " bw_k ", "google-key");
  assert.deepEqual(access, { bloomwinnow: "https://paid.test", key: "bw_k" });
  assert.equal(graderAccess("", "bw_k", "google-key"), "google-key");
  assert.equal(graderAccess(undefined, "bw_k", "google-key"), "google-key");
  const { source } = makeCorpus(90);
  const g = fakeGemini({ fail429: 2 });
  const seen = new Set();
  globalThis.fetch = async (url, init) => {
    seen.add(`${url} ${init.headers.authorization} ${init.headers["x-goog-api-key"]}`);
    return g(url, init);
  };
  const r = await runNorag(source, base({ apiKey: access }));
  assert.equal(r.graded.size, 90);
  assert.deepEqual([...seen], ["https://paid.test/google/v1beta/models/gemini-2.5-flash-lite:generateContent Bearer bw_k undefined"]);
  // A cap of bloomwinnow's under a 429: not Google's, so not waited out.
  let calls = 0;
  globalThis.fetch = async () => (calls++, new Response(JSON.stringify({ error: { code: "month_cap", by: "bloomwinnow" } }), { status: 429, headers: { "x-bw-refused": "month_cap" } }));
  const no = await runNorag(source, base({ apiKey: access }));
  assert.equal(no.graded.size, 0);
  assert.ok(no.ungraded.every((u) => /month_cap/.test(u.reason)), no.ungraded[0].reason);
  assert.ok(calls <= 2 * Math.ceil(90 / 40), `${calls} calls`);
  globalThis.fetch = async () => new Response("Not Found", { status: 404 });
  const off = await runNorag(source, base({ apiKey: access }));
  assert.ok(off.ungraded.every((u) => /paid calls are switched off/.test(u.reason)), off.ungraded[0].reason);
});

await t("every manifest document comes back exactly once: graded or named as ungraded", async () => {
  const { source } = makeCorpus(230, { missing: ["d00017", "d00101"], extra: 3 });
  globalThis.fetch = fakeGemini({ skipEvery: 0 });
  const r = await runNorag(source, base());
  assert.equal(r.graded.size + r.ungraded.length, 230);
  const total = Object.values(r.spread).reduce((a, b) => a + b, 0);
  assert.equal(total, 230);
  assert.deepEqual(r.ungraded.map((u) => u.id).sort(), ["d00017", "d00101"]);
  assert.ok(r.ungraded.every((u) => u.reason === "not found in its text shard"));
  assert.equal(r.stats.unlisted, 3, "stray shard lines are counted, not graded");
  assert.equal(r.graded.get("d00007").grade, "A");
  assert.equal(r.graded.get("d00001").grade, "F");
});

await t("a document the model skips is retried once, then reported with that reason", async () => {
  const { source } = makeCorpus(80);
  // Skips every 5th label on every call, so the retry pass skips them again only if their new
  // label is also a multiple of 5 — some are rescued and the rest are named.
  globalThis.fetch = fakeGemini({ skipEvery: 5 });
  const r = await runNorag(source, base());
  assert.equal(r.graded.size + r.ungraded.length, 80);
  for (const u of r.ungraded) assert.equal(u.reason, "the model returned no verdict for it, twice");
  assert.ok(r.stats.calls > 2, "a retry pass ran");
});

await t("binder membership does not follow corpus order, and is the same for the same seed", async () => {
  const { source } = makeCorpus(200);
  const seen1 = [];
  globalThis.fetch = fakeGemini({ record: seen1 });
  await runNorag(source, base({ seed: "s1" }));
  const firstBinder = seen1.slice(0, 40).map((x) => Number(x.url.split("/").pop())).sort((a, b) => a - b);
  // Corpus order would put documents 0..39 together; a shuffle spreads them across all 200.
  const contiguous = firstBinder.filter((i) => i < 40).length;
  assert.ok(contiguous < 20, `first binder holds ${contiguous} of the first 40 documents`);
  const seen2 = [];
  globalThis.fetch = fakeGemini({ record: seen2 });
  await runNorag(source, base({ seed: "s1" }));
  assert.deepEqual(seen2.map((x) => x.url).sort(), seen1.map((x) => x.url).sort());
  const binderOf = (seen) => new Set(seen.slice(0, 40).map((x) => x.url));
  assert.deepEqual([...binderOf(seen2)].sort(), [...binderOf(seen1)].sort(), "same seed, same first binder");
  const seen3 = [];
  globalThis.fetch = fakeGemini({ record: seen3 });
  await runNorag(source, base({ seed: "s2" }));
  assert.notDeepEqual([...binderOf(seen3)].sort(), [...binderOf(seen1)].sort(), "another seed, another pooling");
});

await t("a 429 is waited out and resent, halving the limit; nothing is lost to it", async () => {
  const { source } = makeCorpus(400);
  const fake = fakeGemini({ fail429: 5, latency: 5 });
  globalThis.fetch = fake;
  const r = await runNorag(source, base({ concurrency: { start: 8, max: 8 } }));
  assert.equal(r.ungraded.length, 0);
  assert.equal(r.stats.rateLimited, 5);
  assert.ok(r.stats.concurrency.firstPushbackAt >= 1);
  assert.ok(r.stats.concurrency.peak <= 8);
});

await t("the limit never exceeds its max, and rises from start while calls succeed", async () => {
  const { source } = makeCorpus(800);
  const fake = fakeGemini({ latency: 10 });
  globalThis.fetch = fake;
  const r = await runNorag(source, base({ concurrency: { start: 2, max: 6 } }));
  assert.ok(fake.stats().peak <= 6, `peak ${fake.stats().peak}`);
  assert.ok(fake.stats().peak > 2, "it rose");
  assert.equal(r.ungraded.length, 0);
});

await t("the spend ceiling stops dispatch, and what was not read is named with that reason", async () => {
  const { source } = makeCorpus(800);
  globalThis.fetch = fakeGemini({ latency: 2 });
  const r = await runNorag(source, base({ ceilingUsd: 0.0001, concurrency: { start: 1, max: 1 } }));
  assert.equal(r.stopped, "ceiling");
  assert.ok(r.ungraded.length > 0);
  assert.ok(r.ungraded.every((u) => u.reason === "spend ceiling reached before this was read"), r.ungraded[0]?.reason);
  assert.equal(r.graded.size + r.ungraded.length, 800);
  assert.ok(r.stats.costUsd <= 0.0001 + 1e-9 || r.graded.size === 0, `spent ${r.stats.costUsd}`);
});

await t("the deadline stops dispatch the same way", async () => {
  const { source } = makeCorpus(120);
  globalThis.fetch = fakeGemini();
  const r = await runNorag(source, base({ deadlineAt: Date.now() - 1 }));
  assert.equal(r.stopped, "deadline");
  assert.equal(r.ungraded.length, 120);
  assert.ok(r.ungraded.every((u) => u.reason === "deadline reached before this was read"));
});

await t("a refused call (400) is not resent, and its documents say why", async () => {
  const { source } = makeCorpus(50);
  globalThis.fetch = async () => new Response('{"error":{"code":400,"status":"INVALID_ARGUMENT"}}', { status: 400 });
  const r = await runNorag(source, base());
  assert.equal(r.ungraded.length, 50);
  assert.match(r.ungraded[0].reason, /^the call failed twice: Gemini 400/);
  assert.equal(r.stats.rateLimited, 0);
});

await t("the estimate is an upper bound built from tokensEst alone, and refuses above $0.50", () => {
  const small = estimateCost({ docs: 1_000, tokensEst: 2_000_000 });
  assert.ok(small.dollars > 0.2 && small.dollars < 0.3, String(small.dollars));
  const big = estimateCost({ docs: 20_000, tokensEst: 40_000_000 });
  assert.ok(big.dollars > DEFAULT_CEILING_USD);
  // 3.8 flash after the doubling costs twice as much as before it.
  const before = estimateCost({ docs: 100, tokensEst: 1e6 }, "gemini-3.8-flash", Date.UTC(2026, 11, 31));
  const after = estimateCost({ docs: 100, tokensEst: 1e6 }, "gemini-3.8-flash", Date.UTC(2027, 0, 2));
  assert.ok(Math.abs(after.dollars - 2 * before.dollars) < 1e-9);
});

await t("a corpus too large for one invocation is refused with what it would take", () => {
  assert.equal(capacityRefusal({ docs: 1000, tokensEst: 1e6 }), null);
  const msg = capacityRefusal({ docs: 500_000, tokensEst: MAX_TOKENS_PER_INVOCATION * 3.5 });
  assert.match(msg, /would take 4 invocations/);
});

await t("a shard served already decompressed (Content-Encoding: gzip upload) reads the same", async () => {
  const { source, dir } = makeCorpus(90);
  const { gunzipSync } = await import("node:zlib");
  const { readFileSync } = await import("node:fs");
  // Rewrite shard 1 as plain JSONL under the same .gz name, as GCS would serve it transcoded.
  const p = join(dir, shardPath(1));
  writeFileSync(p, gunzipSync(readFileSync(p)));
  globalThis.fetch = fakeGemini();
  const r = await runNorag(source, base());
  assert.equal(r.ungraded.length, 0);
  assert.equal(r.graded.size, 90);
});

await t("shard paths, statuses and server delays are read as written", () => {
  assert.equal(shardPath(7), "text/00007.jsonl.gz");
  assert.equal(shardPath("00012"), "text/00012.jsonl.gz");
  assert.equal(shardPath("text/00003.jsonl.gz"), "text/00003.jsonl.gz");
  assert.equal(statusOf(new Error("Gemini 429: {}")), 429);
  assert.equal(statusOf(new Error("boom")), null);
  assert.equal(retryDelayOf(new Error('Gemini 429: {"retryDelay": "23s"}')), 23_000);
  assert.equal(retryDelayOf(new Error("Gemini 429: {}")), null);
});

await t("the limiter halves on pushback and records where it happened", async () => {
  const l = new Limiter(16, 32);
  for (let i = 0; i < 5; i++) await l.acquire();
  l.pushback();
  assert.equal(l.limit, 8);
  assert.equal(l.firstPushbackAt, 5);
  l.pushback();
  assert.equal(l.limit, 4);
  assert.equal(l.firstPushbackAt, 5, "the first pushback is kept");
});

await t("the response carries every finalist and every round-1 A and B, both letters, and counts everything", async () => {
  const { source } = makeCorpus(120);
  globalThis.fetch = fakeGemini();
  const r = await runNorag(source, base());
  const resp = shapeResponse(r, { domain: "example.test", version: 1, query: "q", language: "en", model: "m", rubric: "4", docWords: 6000, estimateUsd: 0, ceilingUsd: 0.5 });
  const finalists = [...r.graded.values()].filter((x) => x.grade2);
  assert.equal(r.round2.pool, 40);
  assert.equal(finalists.length, 40);
  const want = new Set([...r.graded.values()].filter((x) => x.grade2 || x.grade === "A" || x.grade === "B").map((x) => x.id));
  assert.deepEqual(new Set(resp.rows.map((x) => x.id)), want);
  assert.equal(resp.docs, 120);
  assert.equal(resp.ungraded.count, 0);
  assert.equal(resp.rowsTruncated, false);
  assert.ok(Math.abs(resp.costUsd - (r.stats.costUsd + r.round2.costUsd)) < 1e-12);
});

// What round 2 is shown decides whether its letter is a second opinion or an echo of the first.
await t("round 2 is one call over at most forty, reads opening words, and is never shown round 1's reason", async () => {
  // 100 documents: 15 graded A by the fake and 85 F, so the forty finalists mix the two.
  const { source } = makeCorpus(100);
  const prompts = [];
  const inner = fakeGemini();
  globalThis.fetch = async (u, init) => {
    prompts.push(JSON.parse(init.body).contents[0].parts[0].text);
    return inner(u, init);
  };
  const r = await runNorag(source, base({ docWords: 6000 }));
  const r2 = prompts.filter((p) => p.startsWith("You are grading search results a second time"));
  assert.equal(r2.length, 1, "one round-2 call");
  assert.equal((r2[0].match(/\n# C\d{3}\n/g) ?? []).length, 40);
  assert.ok(!r2[0].includes("says so"), "round 1's rationale must not reach round 2");
  assert.ok(!/no generated summary/.test(r2[0]), "a corpus body is not a thin entry");
  // Labels carry no round-1 rank: the A finalists are not all at the front.
  const labels = r2[0].split(/\n# C\d{3}\n/).slice(1).map((b) => /espresso/.test(b));
  assert.equal(labels.length, 40);
  assert.equal(labels.filter(Boolean).length, 15);
  // Selection order is grade order (all fifteen A first). Shuffled, an A sits after some F.
  assert.ok(labels.lastIndexOf(true) > labels.indexOf(false), "finalists are shuffled before labelling");
  assert.equal(r.round2.graded, 40);
});

await t("round 2 cuts a long document at its opening words; round 1 reads it to the document cap", async () => {
  // Document 0 is ~2,400 words of espresso prose: under DOC_WORDS, over ROUND2_WORDS.
  const { source } = makeCorpus(10, { long: [0] });
  const prompts = [];
  const inner = fakeGemini();
  globalThis.fetch = async (u, init) => {
    prompts.push(JSON.parse(init.body).contents[0].parts[0].text);
    return inner(u, init);
  };
  await runNorag(source, base());
  const block = (p) => p.split(/\n# C\d{3}\n/).slice(1).find((b) => b.includes("https://example.test/p/0\n"));
  const r1 = block(prompts.find((p) => p.startsWith("You are grading search results for")));
  const r2 = block(prompts.find((p) => p.startsWith("You are grading search results a second time")));
  const words = (s) => s.split(/\s+/).filter(Boolean).length;
  assert.ok(words(r1) > 2_300, `round 1 read ${words(r1)} words`);
  assert.ok(words(r2) < 1_300 && r2.includes(" …"), `round 2 read ${words(r2)} words`);
});

await t("no round 2 after a stop, and none when it is turned off", async () => {
  const { source } = makeCorpus(120);
  globalThis.fetch = fakeGemini();
  const off = await runNorag(source, base({ round2: false }));
  assert.equal(off.round2, null);
  const stopped = await runNorag(source, base({ ceilingUsd: 0.0001, concurrency: { start: 1, max: 1 } }));
  assert.equal(stopped.stopped, "ceiling");
  assert.equal(stopped.round2, null);
});

await t("a replayed round 1 calls the model only for round 2", async () => {
  const { source } = makeCorpus(100);
  const first = fakeGemini();
  globalThis.fetch = first;
  const a = await runNorag(source, base({ round2: false }));
  const replay = new Map([...a.graded.values()].map((x) => [x.id, { grade: x.grade, why: x.why }]));
  const second = fakeGemini();
  globalThis.fetch = second;
  const b = await runNorag(source, base({ replayRound1: replay }));
  assert.equal(second.stats().calls, 1);
  assert.deepEqual(b.spread, a.spread);
  assert.equal(b.round2.pool, 40);
});

// ---- searching a selection ----
// Documents 0-39 under /drugs/, 40-99 under /drugstore/ (the hard prefix: "/drugstore/x" does not
// start with "/drugs/"). The only document about espresso is 50, outside the scope: the planted
// best answer a scoped read must never see and the whole-corpus read must find.
const scopedCorpus = (o = {}) =>
  makeCorpus(100, {
    perShard: 20,
    urlOf: (i) => (i < 40 ? `https://www.example.test/drugs/${i}` : `https://example.test/drugstore/${i}`),
    aboutOf: (i) => i === 50 || i === 3,
    ...o,
  });
const DRUGS = parseScope({ prefixes: ["/drugs/"] });

await t("a scoped read grades only in-scope documents; the planted best answer outside it is never shown to the model", async () => {
  const { source, opened } = scopedCorpus();
  const seen = [];
  globalThis.fetch = fakeGemini({ record: seen });
  const r = await runNorag(source, base({ scope: DRUGS }));
  assert.equal(r.stats.docs, 40);
  assert.equal(r.stats.corpusDocs, 100);
  assert.equal(r.graded.size + r.ungraded.length, 40, "every in-scope document, exactly once");
  assert.equal(r.stats.unlisted, 0, "an out-of-scope line in an opened shard is not 'unlisted'");
  assert.ok(seen.length > 0 && seen.every((x) => /\/drugs\/\d+$/.test(x.url)), "the model saw only /drugs/ documents");
  assert.ok(!r.graded.has("d00050") && !r.ungraded.some((u) => u.id === "d00050"));
  assert.equal(r.graded.get("d00003").grade, "A");
  assert.deepEqual(r.scope, { prefixes: ["/drugs/"] });
  // Shards 2-4 hold only /drugstore/ documents and are never opened.
  assert.deepEqual(opened.filter((p) => p.startsWith("text/")).sort(), ["text/00000.jsonl.gz", "text/00001.jsonl.gz"]);
  // Control: the same query over the whole corpus finds the planted document and grades it A.
  globalThis.fetch = fakeGemini();
  const whole = await runNorag(scopedCorpus().source, base());
  assert.equal(whole.graded.get("d00050").grade, "A");
  assert.equal(whole.stats.docs, 100);
  const resp = shapeResponse(r, { domain: "example.test", version: 1, query: "q", language: "en", model: "m", rubric: "4", docWords: 6000, estimateUsd: 0, ceilingUsd: 0.5 });
  assert.deepEqual([resp.scope, resp.docsInScope, resp.corpusDocs, resp.scopeEmpty], [{ prefixes: ["/drugs/"] }, 40, 100, null]);
  assert.ok(!resp.rows.some((x) => x.url.includes("/drugstore/")));
});

await t("the hard prefix follows inScope: /drugstore/ is inside /drugs but not /drugs/", async () => {
  const { source } = scopedCorpus();
  globalThis.fetch = fakeGemini();
  const loose = await runNorag(source, base({ scope: parseScope({ prefixes: ["/drugs"] }), round2: false }));
  assert.equal(loose.stats.docs, 100, '"/drugs" is a string prefix of "/drugstore/…", as scope.ts rules');
  assert.equal(loose.graded.get("d00050").grade, "A");
});

await t("a scope's estimate is the in-scope documents' own tokensEst, and the ceiling applies to it", async () => {
  // In scope: 40 short documents. Out of scope: 60 documents of 300k tokens each — the corpus total
  // is far over $0.50, and scaling it by 40% of the documents would be too.
  const { source, rows, tokensEst } = scopedCorpus({ tokensOf: (i) => (i < 40 ? 500 : 300_000) });
  const tally = await scopeTally(source, DRUGS);
  assert.equal(tally.docs, 40);
  assert.equal(tally.tokensEst, 40 * 500);
  assert.equal(tally.words, rows.slice(0, 40).reduce((a, r) => a + r.words, 0));
  const whole = estimateCost({ docs: 100, tokensEst });
  const scoped = estimateCost(tally);
  const scaled = estimateCost({ docs: 40, tokensEst: tokensEst * 0.4 });
  assert.ok(whole.dollars > DEFAULT_CEILING_USD && scaled.dollars > DEFAULT_CEILING_USD);
  assert.ok(scoped.dollars < DEFAULT_CEILING_USD, `scoped ${scoped.dollars}`);
  assert.equal(needsConfirmation(whole, null), true);
  assert.equal(needsConfirmation(scoped, null), false);
  // The grader is paid, so it asks whatever the figure, until a ceiling is confirmed.
  assert.equal(needsConfirmation(scoped, null, true), true);
  assert.equal(needsConfirmation(scoped, scoped.dollars, true), false);
  // A big branch: its own figure is over the ceiling, and a confirmed ceiling below it does not cover it.
  const store = await scopeTally(source, parseScope({ prefixes: ["/drugstore/"] }));
  const storeEst = estimateCost(store);
  assert.equal(store.tokensEst, 60 * 300_000);
  assert.equal(needsConfirmation(storeEst, storeEst.dollars / 2), true);
  assert.equal(needsConfirmation(storeEst, storeEst.dollars), false);
  assert.match(capacityRefusal({ docs: 5, tokensEst: MAX_TOKENS_PER_INVOCATION * 2 }, "This selection"), /^This selection is about/);
});

await t("the tally reads the manifest once per corpus version, then every scope is a scan", async () => {
  const { source, opened } = scopedCorpus();
  await scopeTally(source, DRUGS, "corpora/example.test/v1|v1");
  const again = await scopeTally(source, parseScope({ prefixes: ["/drugstore/"] }), "corpora/example.test/v1|v1");
  assert.equal(again.docs, 60);
  assert.equal(opened.filter((p) => p === "manifest.jsonl.gz").length, 1);
});

await t("the cache key carries the scope; the whole corpus keeps its old key", () => {
  const k = (s) => domainSearchKey("en", "descale", "example.test", 1, "m", s);
  const legacy = domainSearchKey("en", "descale", "example.test", 1, "m");
  assert.equal(k(parseScope(undefined)), legacy);
  assert.equal(k(parseScope({ prefixes: ["/"] })), legacy);
  assert.notEqual(k(DRUGS), legacy);
  assert.notEqual(k(DRUGS), k(parseScope({ prefixes: ["/drugstore/"] })));
  assert.equal(k(parseScope({ prefixes: ["/b/", "/a/", "/a/x"] })), k(parseScope({ prefixes: ["/a/", "/b/"] })), "normalised scopes share a key");
});

await t("a malformed scope is refused in parseScope's words, and nothing is read", async () => {
  const { source, opened } = scopedCorpus();
  const bad = { prefixes: ["drugs/"] };
  const sentence = parseScope(bad);
  assert.equal(typeof sentence, "string");
  globalThis.fetch = fakeGemini();
  await assert.rejects(() => runNorag(source, base({ scope: bad })), (e) => e.message === sentence);
  await assert.rejects(() => scopeTally(source, bad), (e) => e.message === sentence);
  assert.deepEqual(opened, [], "no object was opened");
  assert.throws(() => requestScope(bad), (e) => e.code === "invalid-argument" && e.message === sentence);
  assert.throws(() => requestScope("everything"), (e) => e.code === "invalid-argument");
  assert.deepEqual(requestScope(undefined), { prefixes: [] });
});

await t("a scope that matches nothing answers at once, says so, and spends nothing", async () => {
  const { source, opened } = scopedCorpus();
  const fake = fakeGemini();
  globalThis.fetch = fake;
  const r = await runNorag(source, base({ scope: parseScope({ prefixes: ["/nothing/"] }) }));
  assert.equal(fake.stats().calls, 0);
  // meta.json says the layout (corpusLayout.ts); then the manifest, and no shard.
  assert.deepEqual(opened, ["meta.json", "manifest.jsonl.gz"], "no shard opened");
  assert.equal(r.stats.costUsd, 0);
  const resp = shapeResponse(r, { domain: "example.test", version: 1, query: "q", language: "en", model: "m", rubric: "4", docWords: 6000, estimateUsd: 0, ceilingUsd: 0.5 });
  assert.equal(resp.docsInScope, 0);
  assert.equal(resp.corpusDocs, 100);
  assert.equal(resp.costUsd, 0);
  assert.match(resp.scopeEmpty, /No document of the 100 in example\.test's corpus has a url path beginning "\/nothing\/"/);
  const tally = await scopeTally(source, parseScope({ prefixes: ["/nothing/"] }));
  assert.equal(tally.docs, 0);
});

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
