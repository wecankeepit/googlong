// The domain search on the page: its order, its mount, and the one way it may spend over $0.50.
//
// The order is tested because it is the only protection against round 2's relative grading: graded
// against each other, a weak field's best comes back A. On the fixture a chromedp tutorial went D to
// A for a tomato-fertiliser query, with a rationale describing advice it does not contain. The
// worse-letter-first key must keep it where round 1 put it.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { orderDomainRows, topGroup, shownRows, majorityOf, coupletLabel } from "../src/domainOrder.ts";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

const row = (id, grade, grade2, words = 1000) => ({ id, grade, ...(grade2 ? { grade2 } : {}), words });

t("a weak field lifted by round 2 stays where round 1 put it: nothing reaches the top or the page", () => {
  // The fixture's tomato control, as it came out: 40 finalists, round 1 all D, round 2 lifted three.
  const rows = [row("chromedp", "D", "A"), row("sourdough", "D", "B"), row("windmills", "D", "C"), row("x", "D", "D")];
  for (let i = 0; i < 36; i++) rows.push(row(`f${i}`, "D", "F"));
  assert.equal(topGroup(rows).length, 0);
  assert.equal(shownRows(rows).length, 0);
  assert.equal(majorityOf(rows[0]), "D");
  assert.equal(coupletLabel(rows[0]), "A/D");
});

t("two judges agreeing on B beat a split A/C, and an A/A leads", () => {
  const rows = [row("split", "A", "C"), row("bb", "B", "B"), row("aa", "A", "A"), row("ab", "B", "A")];
  assert.deepEqual(orderDomainRows(rows).map((r) => r.id), ["aa", "ab", "bb", "split"]);
  assert.deepEqual(topGroup(rows).map((r) => r.id), ["aa"]);
  assert.deepEqual(shownRows(rows).map((r) => r.id), ["aa", "ab", "bb"]);
});

t("a finalist sorts before a page round 2 never saw, whatever the letters (order.ts's tier rule)", () => {
  const rows = [row("outside-A", "A"), row("finalist-BB", "B", "B")];
  assert.deepEqual(orderDomainRows(rows).map((r) => r.id), ["finalist-BB", "outside-A"]);
  // An A outside the pool is still a majority A by its one judge, and is shown.
  assert.deepEqual(topGroup(rows).map((r) => r.id), ["outside-A"]);
});

t("inside one couplet, longer first — the app's own axis", () => {
  const rows = [row("short", "A", "A", 300), row("long", "A", "A", 3000)];
  assert.deepEqual(orderDomainRows(rows).map((r) => r.id), ["long", "short"]);
});

const APP = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
// Comments stripped: the file explains confirmedCeilingUsd in prose, and prose is not a call site.
const DS = readFileSync(new URL("../src/DomainSearch.tsx", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const PAGE = readFileSync(new URL("../src/DomainPage.tsx", import.meta.url), "utf8");

t("mount: on a domain with a corpus the top box searches it, before the web search's picker or trace", () => {
  const submit = APP.slice(APP.indexOf("async function submit("), APP.indexOf("async function submit(") + 1500);
  assert.ok(submit.indexOf("if (domainSearchable)") > 0);
  assert.ok(submit.indexOf("if (domainSearchable)") < submit.indexOf("goTrace()"), "domain branch first");
  assert.match(APP, /domainRec\?\.domain === domainView && !!domainRec\.corpus/, "only a domain whose record has a corpus");
  assert.match(APP, /\?dq=\$\{encodeURIComponent\(q\)\}/, "its own URL parameter, not q");
  assert.match(APP, /<DomainResults domain=\{domainView\} query=\{domainQuery\}/);
});

t("the only way past $0.50 is the reader's press on the named amount", () => {
  assert.equal((DS.match(/confirmedCeilingUsd/g) ?? []).length, 2, "declared once, sent once");
  assert.match(DS, /\.\.\.\(ceiling !== null \? \{ confirmedCeilingUsd: ceiling \} : \{\}\)/);
  assert.match(DS, /const ceiling = confirmed\?\.key === searchKey \? confirmed\.usd : null;/);
  assert.equal((DS.match(/setConfirmed\(/g) ?? []).length, 1, "set in one place");
  assert.match(DS, /onClick=\{\(\) => setConfirmed\(\{ key: searchKey, usd: c, reader: state\.est\.reader \}\)\}/);
  assert.match(DS, /useState<\{ key: string; usd: number; reader\?: ReaderKind \} \| null>\(null\)/, "starts at no");
});

t("the decision reader has no finalists: a sure A leads a page that needed a second opinion", () => {
  const rows = [row("doubt", "A", "B"), row("sure", "A"), row("sureB", "B")];
  assert.deepEqual(shownRows(rows, false).map((r) => r.id), ["sure", "doubt", "sureB"]);
  // A second opinion of C takes a page off, as a split verdict does.
  assert.deepEqual(shownRows([row("x", "A", "C")], false), []);
});

t("the reader the estimate named is the reader the search asks for", () => {
  assert.match(DS, /const reader = est\?\.reader \?\? saidReader;/);
  assert.match(DS, /\.\.\.\(reader \? \{ reader \} : \{\}\)/);
});

t("a fixture's page says what it is and offers no count and no clone", () => {
  assert.match(PAGE, /rec\?\.fixture \?/);
  assert.match(PAGE, /rec && !inv && !rec\.fixture &&/);
  assert.match(PAGE, /\{!rec\.fixture && \(\s*<div className="domainActions">/);
});

const RESULTS = readFileSync(new URL("../src/DomainResults.tsx", import.meta.url), "utf8");
const { agentLine, fullReadLine, readerSentence } = await import("../src/domainTimes.ts");

t("one line, each method its own seconds and dollars, no ranking", () => {
  assert.equal(agentLine({ state: "done", ms: 3140, usd: 0.0051 }), "agent: 3.1 s · $0.0051");
  assert.equal(fullReadLine({ state: "done", ms: 16800, usd: 0.0998, cached: false }), "full read: 16.8 s · $0.100");
  assert.equal(fullReadLine({ state: "done", ms: 900, usd: 0, cached: true }), "full read: 0.9 s · $0 (an earlier answer)");
  assert.equal(fullReadLine({ state: "done", ms: 9000, usd: 0, cached: false, planUsd: 0.036 }), "full read: 9.0 s · $0 ($0.036 of the plan's allowance)");
  assert.match(readerSentence({ reader: "decision", plan: "opencode", cached: false }), /OpenCode Go plan, at no charge/);
  assert.match(readerSentence({ reader: "grader", instead: { why: "out", resetsAt: "2026-12-28T00:00:00.000Z" }, cached: false }, "en-US"), /used up until \w+, December 2\d.*for money/);
  assert.match(readerSentence({ reader: "grader", instead: { why: "off", resetsAt: null }, cached: false }), /not available.*for money/);
  assert.match(readerSentence({ reader: "grader", instead: { why: "held", resetsAt: null }, cached: false }), /waiting for their first test.*for money/);
  assert.match(readerSentence({ reader: "grader", instead: { why: "short", resetsAt: null, leftUsd: 0.4, wouldTakeUsd: 1.15 }, cached: false }), /up to \$1\.150 of your plan's allowance and only \$0\.400 is left/);
  assert.equal(readerSentence({ reader: "grader", instead: null, cached: true }), "");
  assert.equal(fullReadLine({ state: "waiting", estimateUsd: 0.62 }), "full read: waiting for your yes (estimated $0.620)");
  assert.equal(agentLine({ state: "running" }), "agent: running…");
  assert.ok(!/faster|better|winner/i.test(RESULTS.replace(/\/\*[\s\S]*?\*\//g, "")), "no verdict in the panel");
});

t("the agent leads the panel; the full read follows under its own label", () => {
  const a = RESULTS.indexOf("<DomainAgentResult");
  const f = RESULTS.indexOf("<DomainSearch ");
  assert.ok(a > 0 && f > a, "agent first");
  assert.match(RESULTS, /Every page, read whole/);
  assert.match(RESULTS, /onStatus=\{setFull\}/);
});

t("a domain query is remembered once, by the page, not once per method", () => {
  const callers = [APP, RESULTS, DS, readFileSync(new URL("../src/DomainAgentResult.tsx", import.meta.url), "utf8"), readFileSync(new URL("../src/domainAgent.ts", import.meta.url), "utf8")]
    .map((s) => (s.match(/rememberDomainQuery\(/g) ?? []).length);
  assert.deepEqual(callers, [1, 0, 0, 0, 0]);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
