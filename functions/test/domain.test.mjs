// The domain index and the agent loop, on a tiny corpus written in the cloner's layout.
//
// Covers the claims domainCorpus.ts and domainAgent.ts make: googlong's grammar holds exactly
// (zero means zero), scripts without spaces are found, the index is written beside the shards and
// read back, quotes are verified against what the tools showed, and the caps stop the loop.
import { strict as assert } from "node:assert";
import { gzipSync } from "node:zlib";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirStore, openCorpus, linesOf, ftsExpression } from "../lib/domainCorpus.js";
import { runDomainAgent, runTool, verifyEvidence, safePattern } from "../lib/domainAgent.js";
import { parseQuery } from "../lib/query.js";
import { parseScope } from "../lib/scope.js";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack?.split("\n").slice(0, 3).join("\n     ")}`);
  }
}

const DOCS = [
  { id: "d1", url: "https://example.test/locks/how-locks-work", title: "How canal locks work",
    text: "A canal lock raises and lowers boats between stretches of water at different levels.\nThe lock keeper opens the sluices so the water level in the chamber matches the next pound.\nMitre gates were drawn by Leonardo da Vinci." },
  { id: "d2", url: "https://example.test/history/semicolon", title: "A short history of the semicolon",
    text: "The semicolon was first printed in Venice by Aldus Manutius in 1494.\nPietro Bembo's De Aetna used it." },
  { id: "d3", url: "https://example.test/zh/macaron-memory", title: "Macaron AI 的记忆系统",
    text: "Macaron AI 使用深度记忆来记住用户的偏好。\n这个记忆系统由强化学习驱动。" },
  { id: "d4", url: "https://blog.example.test/2024/boats", title: "Narrowboats for beginners",
    text: "Narrowboats travel slowly through locks and tunnels.\n" + "Long paragraph ".repeat(80) },
  { id: "d5", url: "https://example.test/locks/lock-keepers-cottage", title: "The lock keeper's cottage",
    text: "Cottages beside the locks housed the keepers and their families.\nThe keeper spent winter evenings descaling the kettle." },
];

function writeFixture(root, prefix = "corpora/example.test/v1/", docs = DOCS) {
  const base = join(root, prefix);
  mkdirSync(join(base, "text"), { recursive: true });
  writeFileSync(join(base, "meta.json"), JSON.stringify({ layout: 1, domain: "example.test", version: 1, docs: docs.length }));
  const manifest = docs.map((d, i) => JSON.stringify({ id: d.id, url: d.url, title: d.title, words: d.text.split(/\s+/).length, shard: "00000", line: i })).join("\n");
  writeFileSync(join(base, "manifest.jsonl.gz"), gzipSync(manifest));
  writeFileSync(join(base, "text/00000.jsonl.gz"), gzipSync(docs.slice(0, 3).map((d) => JSON.stringify(d)).join("\n")));
  writeFileSync(join(base, "text/00001.jsonl.gz"), gzipSync(docs.slice(3).map((d) => JSON.stringify(d)).join("\n")));
  return prefix;
}

const root = mkdtempSync(join(tmpdir(), "domain-test-"));
const prefix = writeFixture(root);
const store = dirStore(root);
const idx = await openCorpus(store, prefix, join(root, "cache-a"));

await t("the index is built on first use and written beside the shards", () => {
  assert.equal(idx.origin, "built");
  assert.equal(idx.docCount, 5);
  assert.ok(existsSync(join(root, prefix, "index.fts5.sqlite")));
});

await t("a second instance downloads the index instead of rebuilding it", async () => {
  // A distinct prefix string resolving to the same objects defeats the per-process memo.
  const again = await openCorpus(store, prefix.replace(/\/$/, ""), join(root, "cache-b"));
  // Same key after normalisation, so the memo returns the same open index; prove the download
  // path with a fresh store object whose describe differs.
  const other = { ...dirStore(root), describe: `dir2:${root}` };
  const fresh = await openCorpus(other, prefix, join(root, "cache-c"));
  assert.equal(fresh.origin, "downloaded");
  assert.equal(fresh.docCount, 5);
  assert.ok(again.docCount === 5);
});

await t("bare terms are all required, and stems match", () => {
  const r = idx.search("canal lock");
  assert.deepEqual(r.hits.map((h) => h.id), ["d1"]);
  const s = idx.search("locks keepers");
  assert.ok(s.hits.some((h) => h.id === "d5"));
});

await t("bare terms match under Porter stemming: descale finds descaling (the web gate's light stemmer does not)", () => {
  assert.deepEqual(idx.search("descale kettle").hits.map((h) => h.id), ["d5"]);
  assert.deepEqual(idx.search('"descale kettle"').hits.length, 0);
});

await t("a phrase is exact", () => {
  assert.deepEqual(idx.search('"water level"').hits.map((h) => h.id), ["d1"]);
  assert.equal(idx.search('"level water"').total, 0);
});

await t("exclusion, OR and site: follow googlong's grammar", () => {
  const ex = idx.search("locks -narrowboats");
  assert.ok(!ex.hits.some((h) => h.id === "d4"));
  const or = idx.search("semicolon OR narrowboats");
  assert.deepEqual(new Set(or.hits.map((h) => h.id)), new Set(["d2", "d4"]));
  const site = idx.search("locks site:blog.example.test");
  assert.deepEqual(site.hits.map((h) => h.id), ["d4"]);
});

await t("zero means zero: an absent term returns nothing, and says so", () => {
  const r = idx.search("zeppelin");
  assert.equal(r.total, 0);
  assert.equal(r.hits.length, 0);
  const tool = runTool(idx, { seen: new Set(), candidates: [], shown: new Map() }, "search", { query: "zeppelin" });
  assert.match(tool.response.note, /Zero means zero/);
});

await t("Chinese: a two-character term is found by scan, a three-character one by trigram", () => {
  const two = idx.search("记忆");
  assert.equal(two.route, "scan");
  assert.deepEqual(two.hits.map((h) => h.id), ["d3"]);
  const three = idx.search("记忆系统");
  assert.equal(three.route, "trigram");
  assert.deepEqual(three.hits.map((h) => h.id), ["d3"]);
  const mixed = idx.search("Macaron 记忆");
  assert.equal(mixed.route, "fts");
  assert.deepEqual(mixed.hits.map((h) => h.id), ["d3"]);
});

await t("the hit points at the first matching line", () => {
  const r = idx.search("sluices");
  assert.equal(r.hits[0].line, 2);
  assert.match(r.hits[0].snippet, /sluices/);
});

await t("linesOf wraps long paragraphs deterministically and drops blank lines", () => {
  const ls = linesOf(DOCS[3].text);
  assert.ok(ls.length > 2);
  assert.ok(ls.every((l) => l.length <= 400));
  assert.deepEqual(linesOf(DOCS[3].text), ls);
  assert.deepEqual(linesOf("a\n\n\nb"), ["a", "b"]);
});

await t("the FTS expression quotes terms and leaves space-free scripts to the gate", () => {
  assert.equal(ftsExpression(parseQuery('canal "lock gate" -x')), '"canal" AND "lock gate"');
  assert.equal(ftsExpression(parseQuery("记忆")), "");
});

await t("grep refuses dangerous patterns", () => {
  assert.equal(typeof safePattern("(a+)+"), "string");
  assert.equal(typeof safePattern("x".repeat(200)), "string");
  assert.ok(safePattern("lock(s|keeper)") instanceof RegExp);
});

await t("quotes are verified against shown lines; a wrong line number is corrected; unshown text is dropped", () => {
  const state = { seen: new Set(), candidates: [], shown: new Map() };
  runTool(idx, state, "read", { id: "d1", from: 1, count: 2 });
  const v = verifyEvidence(idx, state, "d1", [
    { line: 1, text: "The lock keeper opens the sluices" }, // shown, but on line 2
    { line: 3, text: "Mitre gates were drawn by Leonardo da Vinci" }, // line 3 never shown
    { line: 1, text: "raises and lowers boats" },
  ]);
  assert.deepEqual(v.evidence.map((e) => e.line), [2, 1]);
  assert.equal(v.unverified, 1);
  assert.match(v.dropped[0].quote, /Mitre gates/);
});

await t("a quote may span two shown lines and skip text with an ellipsis; a paraphrase may not", () => {
  const state = { seen: new Set(), candidates: [], shown: new Map() };
  runTool(idx, state, "read", { id: "d1", from: 1, count: 3 });
  const v = verifyEvidence(idx, state, "d1", [
    { line: 1, text: "different levels. The lock keeper opens the sluices" },
    { line: 2, text: "The lock keeper opens … so the water level in the chamber matches" },
    { line: 2, text: "The keeper opens the gates to match the water level" },
  ]);
  assert.deepEqual(v.evidence.map((e) => e.line), [1, 2]);
  assert.equal(v.dropped.length, 1);
});

/** A model that plays a script of calls, for the loop's own logic. */
function scripted(turns, price = { input: 0, output: 0 }) {
  const seen = [];
  const systems = [];
  const histories = [];
  return {
    seen,
    systems,
    histories,
    driver: {
      model: "scripted",
      price,
      async turn(history, opts) {
        seen.push(opts.forceSubmit);
        systems.push(opts.system);
        histories.push(JSON.parse(JSON.stringify(history)));
        const calls = turns.shift() ?? [{ name: "search", args: { query: "locks" } }];
        return {
          content: { role: "model", parts: calls.map((c) => ({ functionCall: c })) },
          calls,
          text: "",
          costDollars: 0.001,
          tokensIn: 100,
          tokensOut: 10,
          ms: 1,
        };
      },
    },
  };
}

await t("the loop: read docs are 'read', listed-only docs are 'matched, not read', invented ids are dropped", async () => {
  const { driver } = scripted([
    [{ name: "search", args: { query: "locks" } }],
    [{ name: "read", args: { id: "d1" } }],
    [{ name: "submit_results", args: {
      results: [
        { id: "d1", quotes: [{ line: 1, text: "A canal lock raises and lowers boats" }] },
        { id: "d5", quotes: [{ line: 1, text: "Cottages beside the locks" }] },
        { id: "d99", quotes: [] },
      ],
      statement: "Two documents.",
    } }],
  ]);
  const r = await runDomainAgent({ question: "how do locks work", domain: "example.test", index: idx, driver });
  assert.equal(r.stoppedBy, "submitted");
  assert.deepEqual(r.hits.map((h) => [h.id, h.status]), [["d1", "read"], ["d5", "matched, not read"]]);
  assert.equal(r.hits[0].evidence[0].line, 1);
  assert.equal(r.hits[1].evidence.length, 0);
  assert.deepEqual(r.inventedIds, ["d99"]);
  assert.ok(r.steps.some((s) => s.kind === "tool" && s.name === "read"));
});

await t("the turn cap forces a submit on the last turn, and a run that never submits says why", async () => {
  const { driver, seen } = scripted([]);
  const r = await runDomainAgent({ question: "q", domain: "example.test", index: idx, driver, caps: { turns: 3 } });
  assert.deepEqual(seen, [false, false, true]);
  assert.equal(r.stoppedBy, "turns");
  assert.equal(r.hits.length, 0);
});

await t("the dollar cap is checked before a call is made", async () => {
  const { driver, seen } = scripted([], { input: 1e-3, output: 1e-3 });
  const r = await runDomainAgent({ question: "q", domain: "example.test", index: idx, driver, caps: { dollars: 0.0001 } });
  assert.equal(seen.length, 0);
  assert.equal(r.stoppedBy, "dollars");
});

// ---- searching a selection ----
// A second corpus with the hard prefix: /drugs/ against /drugstore/. The best answer to "aspirin
// dosage" is planted under /drugstore/, outside the scope /drugs/.
const SCOPED_DOCS = [
  { id: "s1", url: "https://www.example.test/drugs/aspirin", title: "Aspirin",
    text: "Aspirin is an analgesic.\nThe usual aspirin dosage for adults is printed on the packet." },
  { id: "s2", url: "https://example.test/drugs/ibuprofen", title: "Ibuprofen",
    text: "Ibuprofen is taken with food.\nIt is not aspirin." },
  { id: "s3", url: "https://example.test/drugstore/aspirin-dosage-guide", title: "Aspirin dosage: the complete guide",
    text: "Aspirin dosage, aspirin dosage, aspirin dosage.\nEverything about aspirin dosage for adults and children." },
  { id: "s4", url: "https://example.test/drugstore/opening-hours", title: "Opening hours",
    text: "The drugstore opens at nine." },
  { id: "s5", url: "https://shop.example.test/drugs/aspirin-100", title: "Aspirin 100 tablets",
    text: "A box of aspirin, one hundred tablets." },
];
const sroot = mkdtempSync(join(tmpdir(), "domain-scope-"));
const sprefix = writeFixture(sroot, "corpora/example.test/v1/", SCOPED_DOCS);
const sidx = await openCorpus(dirStore(sroot), sprefix, join(sroot, "cache"));
const DRUGS = parseScope({ prefixes: ["/drugs/"] });
const drugs = sidx.scoped(DRUGS);
const fresh = () => ({ seen: new Set(), candidates: [], shown: new Map() });

await t("a scoped search finds only in-scope documents; the whole corpus finds the planted one (control)", () => {
  const whole = sidx.search("aspirin dosage");
  assert.equal(whole.hits[0].id, "s3", "the planted document is the best answer over the whole corpus");
  const r = drugs.search("aspirin dosage");
  assert.deepEqual(r.hits.map((h) => h.id), ["s1"]);
  assert.equal(r.total, 1, "the total counts the scope, not the corpus");
  assert.deepEqual(new Set(drugs.search("aspirin").hits.map((h) => h.id)), new Set(["s1", "s2", "s5"]), "any host of the domain");
  assert.equal(drugs.search("drugstore").total, 0);
  // Every route carries the filter: the scan and trigram routes too, with a control on each side.
  const locks = idx.scoped(parseScope({ prefixes: ["/locks/"] }));
  const zh = idx.scoped(parseScope({ prefixes: ["/zh/"] }));
  for (const [q, route] of [["记忆", "scan"], ["记忆系统", "trigram"]]) {
    assert.equal(idx.search(q).route, route);
    assert.deepEqual(zh.search(q).hits.map((h) => h.id), ["d3"]);
    assert.equal(locks.search(q).total, 0);
  }
});

await t("the hard prefix follows inScope, the view counts its documents, and views share one index", () => {
  assert.equal(drugs.docCount, 3);
  assert.equal(drugs.corpusDocs, 5);
  assert.deepEqual(drugs.scope, { prefixes: ["/drugs/"] });
  assert.equal(drugs.contains("s1"), true);
  assert.equal(drugs.contains("s3"), false);
  assert.equal(sidx.scoped(parseScope({ prefixes: ["/drugs"] })).docCount, 5, '"/drugs" is a string prefix of /drugstore/');
  assert.equal(sidx.scoped(DRUGS), drugs, "a view is cached per scope");
  assert.equal(sidx.scoped(parseScope(undefined)), sidx, "the whole corpus is the index itself");
  assert.deepEqual(drugs.allIds().sort(), ["s1", "s2", "s5"]);
  assert.deepEqual(drugs.list("aspirin").docs.map((d) => d.id).sort(), ["s1", "s5"]);
  assert.equal(drugs.list("drugstore").total, 0);
});

await t("the tools: read of an out-of-scope id is refused in words; grep says which ids it skipped", () => {
  const state = fresh();
  const r = runTool(drugs, state, "read", { id: "s3" });
  assert.match(r.response.error, /^Document s3 is outside this search's scope \(url paths beginning "\/drugs\/"\), so it cannot be read here\.$/);
  assert.ok(!state.seen.has("s3") && !state.shown.has("s3"));
  assert.match(runTool(drugs, state, "read", { id: "nope" }).response.error, /no document with id nope/);
  const g = runTool(drugs, state, "grep", { pattern: "aspirin", ids: ["s1", "s3"] });
  assert.equal(g.response.searched, 1);
  assert.match(g.response.outOfScope, /^s3 is outside this search's scope and was not searched\.$/);
  assert.ok(g.response.lines.every((l) => l.id === "s1"));
  const all = runTool(drugs, fresh(), "grep", { pattern: "aspirin", scope: "corpus" });
  assert.ok(all.response.lines.every((l) => ["s1", "s2", "s5"].includes(l.id)));
  assert.equal(all.response.searched, 3);
  const only = runTool(drugs, fresh(), "grep", { pattern: "aspirin", ids: ["s3"] });
  assert.match(only.response.error, /every id given is outside this search's scope/);
  // The same read over the whole corpus works (control).
  assert.equal(runTool(sidx, fresh(), "read", { id: "s3" }).response.id, "s3");
});

await t("the agent is told its scope in one line, and an out-of-scope id it submits is dropped", async () => {
  const { driver, systems, histories } = scripted([
    [{ name: "search", args: { query: "aspirin dosage" } }],
    [{ name: "read", args: { id: "s1" } }, { name: "read", args: { id: "s3" } }],
    [{ name: "submit_results", args: {
      results: [
        { id: "s1", quotes: [{ line: 2, text: "The usual aspirin dosage for adults" }] },
        { id: "s3", quotes: [{ line: 1, text: "Aspirin dosage, aspirin dosage" }] },
        { id: "s2", quotes: [] },
      ],
      statement: "One document.",
    } }],
  ]);
  const r = await runDomainAgent({ question: "aspirin dosage", domain: "example.test", index: drugs, driver });
  const lines = systems[0].split("\n").filter((l) => l.includes("/drugs/"));
  assert.equal(lines.length, 1, "one line names the scope");
  assert.match(lines[0], /limited to the 3 documents whose url path begins with "\/drugs\/"/);
  assert.match(systems[0], /holding 3 documents in this search/);
  assert.ok(JSON.stringify(histories[2]).includes("outside this search's scope"), "the model saw the refusal");
  assert.deepEqual(r.hits.map((h) => [h.id, h.status]), [["s1", "read"]]);
  assert.equal(r.hits[0].evidence.length, 1, "quote verification unchanged");
  assert.deepEqual(r.inventedIds, ["s3", "s2"], "s3 out of scope, s2 never returned by a tool");
  assert.deepEqual([r.scope, r.docsInScope, r.scopeEmpty], [{ prefixes: ["/drugs/"] }, 3, null]);
  // Whole corpus: no scope line, and the answer is the planted document (control).
  const w = scripted([
    [{ name: "search", args: { query: "aspirin dosage" } }],
    [{ name: "submit_results", args: { results: [{ id: "s3" }], statement: "" } }],
  ]);
  const rw = await runDomainAgent({ question: "aspirin dosage", domain: "example.test", index: sidx, driver: w.driver });
  assert.ok(!w.systems[0].includes("limited to"));
  assert.deepEqual(rw.hits.map((h) => [h.id, h.status]), [["s3", "matched, not read"]]);
  assert.deepEqual([rw.scope, rw.docsInScope], [{ prefixes: [] }, 5]);
});

await t("a scope that matches nothing answers at once: no model call, nothing spent, and it says so", async () => {
  const { driver, seen } = scripted([]);
  const none = sidx.scoped(parseScope({ prefixes: ["/nothing/"] }));
  const r = await runDomainAgent({ question: "aspirin", domain: "example.test", index: none, driver });
  assert.equal(seen.length, 0);
  assert.equal(r.stoppedBy, "empty-scope");
  assert.equal(r.costDollars, 0);
  assert.equal(r.docsInScope, 0);
  assert.match(r.scopeEmpty, /No document of the 5 in example\.test's corpus has a url path beginning "\/nothing\/"/);
  assert.equal(r.steps.at(-1).summary, r.scopeEmpty, "the trace carries it");
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall passing");
