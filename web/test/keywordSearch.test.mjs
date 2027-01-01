// The domain page's default search (PLAN, "S12: keyword search by default"): a search runs the keyword
// search and nothing that costs; the agent and the full read run only when their own button is pressed.
// The decision is domainFlow.ts's; DomainResults.tsx mounts the component that makes each call only
// when `callsFor` names it, and these tests hold both the decision and that mounting.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { WARM_ABOVE_DOCS, callsFor, flowFor, initialFlow, reduce, warmWanted } from "../src/domainFlow.ts";
import { UNCHECKED_LABEL, bytesLabel, capturedLabel, countLabel, pathLabel, rankOf, segmentsOf, statusLine, totalLine } from "../src/keywordView.ts";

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
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");

t("a search makes the keyword call and no other; the agent only after its button; the full read's estimate only after its button", () => {
  const s = initialFlow("e.gov\nbox\nen\n");
  assert.deepEqual(callsFor(s, true), ["keyword"], "no agent, no domainSearchEstimate on a search");
  assert.deepEqual(callsFor(s, false), [], "no query, no call");
  const a = reduce(s, { type: "askAgent" });
  assert.deepEqual(callsFor(a, true), ["keyword", "agent"]);
  const r = reduce(s, { type: "readAll" });
  assert.deepEqual(callsFor(r, true), ["keyword", "fullEstimate"]);
  assert.deepEqual(callsFor(reduce(a, { type: "readAll" }), true), ["keyword", "agent", "fullEstimate"]);
  assert.deepEqual(callsFor(reduce(a, { type: "askAgent" }), true), ["keyword", "agent"], "pressing twice is pressing once");
  // A new search (another query, language or scope) starts from nothing asked.
  assert.deepEqual(callsFor(flowFor(a, "e.gov\nbox2\nen\n"), true), ["keyword"]);
  assert.deepEqual(callsFor(flowFor(a, a.key), true), ["keyword", "agent"]);
});

t("the page mounts each method only where callsFor names it, and each button sends its own event", () => {
  const s = src("DomainResults.tsx");
  // The keyword results are the default; the other two are guarded.
  assert.match(s, /<KeywordResults domain=\{domain\} query=\{q\} scope=\{scope\} wpm=\{wpm\} \/>/);
  assert.match(s, /\{calls\.includes\("agent"\) && <AgentSection /);
  assert.match(s, /\{calls\.includes\("fullEstimate"\) && \(\s*<>[\s\S]*?<DomainSearch /);
  assert.equal((s.match(/<AgentSection /g) ?? []).length, 1);
  assert.equal((s.match(/<DomainSearch /g) ?? []).length, 1);
  // The agent's callable is called in AgentSection only.
  const agentAt = s.indexOf("function AgentSection");
  const pageAt = s.indexOf("export default function DomainResults");
  assert.ok(agentAt >= 0 && pageAt > agentAt);
  assert.equal((s.match(/runDomainSearch\(/g) ?? []).length, 1);
  assert.ok(s.indexOf("runDomainSearch(") > agentAt && s.indexOf("runDomainSearch(") < pageAt, "runDomainSearch is called inside AgentSection");
  // Each button names its own event.
  const btn = (label) => s.match(new RegExp(`<button[^>]*onClick=\\{\\(\\) => ask\\(\\{ type: "(\\w+)" \\}\\)\\}[^>]*>\\s*${label}\\s*</button>`))?.[1];
  assert.equal(btn("Ask the agent \\(about half a cent\\)"), "askAgent");
  assert.equal(btn("Read every page"), "readAll");
  // The scope goes to all three.
  assert.match(s, /<AgentSection [^>]*scope=\{scope\}/);
  assert.match(s, /<DomainSearch [^>]*scope=\{scope\}/);
  assert.match(s, /<KeywordResults [^>]*scope=\{scope\}/);
});

t("the keyword results call only corpusKeywordSearch: no agent, no estimate, no paid read; the server's order sentence is shown as it is", () => {
  const k = src("KeywordResults.tsx");
  const fn = src("domainKeyword.ts");
  assert.doesNotMatch(k, /from "\.\/(domainAgent|DomainSearch)|runDomainSearch|domainSearchFn|estimateFn|httpsCallable|domainAgentFn/);
  assert.match(k, /runKeywordSearch\(/);
  assert.match(fn, /"corpusKeywordSearch"/);
  assert.doesNotMatch(fn, /"domainAgent"|"domainSearch|"corpusAgent"/);
  assert.match(k, /\{a\.orderSentence\}/, "the sentence, verbatim");
  assert.match(k, /\{a\.behind && <p[^>]*>\{a\.behind\}<\/p>\}/, "a newer version not searched yet: said, verbatim, whatever the total");
  assert.match(k, /\{totalLine\(a\)\}/);
  assert.match(k, /statusLine\(a, mine!\.ms\)/);
  assert.match(k, /<button[^>]*onClick=\{\(\) => setAt\(\{ key, page: a\.page - 1 \}\)\}/);
  // No server HTML is injected anywhere.
  assert.doesNotMatch(k, /dangerouslySetInnerHTML/);
});

t("the web's answer type is the server's: the same fields", () => {
  const names = (text, iface) => [...text.slice(text.indexOf(`interface ${iface}`)).split("\n}")[0].matchAll(/^  (\w+)\??:/gm)].map((m) => m[1]).sort();
  const server = readFileSync(new URL("../../functions-corpus/src/read/keywordSearch.ts", import.meta.url), "utf8");
  const web = src("keywordView.ts");
  for (const i of ["KeywordAnswer", "KeywordHit", "ShownLine", "KeywordRelaxed"]) assert.deepEqual(names(web, i), names(server, i), i);
  // And the request.
  const call = readFileSync(new URL("../../functions-corpus/src/corpusKeywordSearch.ts", import.meta.url), "utf8");
  assert.deepEqual(names(src("keywordView.ts"), "KeywordRequest"), names(call, "KeywordRequest"));
});

t("opening a domain's page asks once for its index to be loaded: only a corpus too large to scan, not with a search in the address, and in silence", () => {
  const scanMax = Number(readFileSync(new URL("../../functions-corpus/src/read/keywordSearch.ts", import.meta.url), "utf8").match(/export const SCAN_MAX_DOCS = ([\d_]+)/)[1].replaceAll("_", ""));
  assert.equal(WARM_ABOVE_DOCS, scanMax, "the server's own limit");
  assert.equal(warmWanted(2_227_956, ""), true);
  assert.equal(warmWanted(2_227_956, "  "), true);
  assert.equal(warmWanted(2_227_956, "essure"), false, "that search loads it itself");
  assert.equal(warmWanted(scanMax, ""), false);
  assert.equal(warmWanted(undefined, ""), false);
  const app = src("App.tsx");
  assert.equal((app.match(/warmDomainSearch\(/g) ?? []).length, 1);
  assert.match(app, /if \(!domainView \|\| !domainSearchable \|\| warmedFor\.current === domainView\) return;\n\s*warmedFor\.current = domainView;\n\s*if \(warmWanted\(domainRec\?\.corpus\?\.docs, domainQuery\)\) warmDomainSearch\(domainView\);/, "marked as asked before asking, so once an opening");
  assert.match(src("domainKeyword.ts"), /keywordFn\(\{ domain, query: "", warm: true \}\)\.catch\(\(\) => undefined\);/);
});

t("on a domain's page the box shows the search on screen, however it got there", () => {
  const app = src("App.tsx");
  assert.match(app, /useEffect\(\(\) => \{\n\s*if \(domainView\) setInput\(domainQuery\);\n\s*\}, \[domainView, domainQuery\]\);/);
  assert.match(app, /const onPop = \(\) => \{[\s\S]{0,200}setDomainQuery\(new URLSearchParams\(location\.search\)\.get\("dq"\) \?\? ""\);/, "the back button sets the query, and so the box");
});

t("a matched word is a character range: the line is cut into pieces, clamped, overlapping ranges merged, nothing lost", () => {
  const join = (p) => p.map((x) => x.text).join("");
  const text = "Un Café à Zürich";
  assert.deepEqual(segmentsOf(text, [[3, 7]]), [{ text: "Un ", hit: false }, { text: "Café", hit: true }, { text: " à Zürich", hit: false }]);
  assert.equal(join(segmentsOf(text, [[3, 7], [5, 9], [0, 2], [14, 99], [4, 4], [-3, 1]])), text);
  assert.deepEqual(segmentsOf(text, [[3, 7], [5, 9]]).filter((x) => x.hit).map((x) => x.text), ["Café", " à"]);
  assert.deepEqual(segmentsOf("abc", []), [{ text: "abc", hit: false }]);
  assert.deepEqual(segmentsOf("", []), []);
});

t("the words on the page: the total, the way it was found, the time and what was read, the count", () => {
  assert.equal(totalLine({ total: 0, docsInScope: 6008 }), "None of the 6,008 pages searched contains those words. Zero means zero.");
  assert.equal(totalLine({ total: 1, docsInScope: 9 }), "1 page matches (of 9 searched)");
  assert.equal(totalLine({ total: 12345, docsInScope: 1370000 }), "12,345 pages match (of 1,370,000 searched)");
  assert.equal(pathLabel("index"), "from the index");
  assert.equal(pathLabel("scan"), "read every page's text");
  assert.equal(statusLine({ path: "index", read: { bytes: 1_572_864, requests: 3, ms: 400 } }, 1234), "from the index · 1.2 s · read 1.5 MB in 3 requests");
  assert.equal(statusLine({ path: "scan", read: { bytes: 900, requests: 1, ms: 40 } }, 15_200), "read every page's text · 15 s · read 900 B in 1 request");
  assert.equal(bytesLabel(2048), "2.0 KB");
  assert.equal(rankOf({ page: 3, pageSize: 20 }, 4), 45);
  assert.equal(capturedLabel("2025-01-01T00:00:00Z"), "2025-01-01");
  assert.equal(capturedLabel(null), "");
  assert.equal(countLabel(1), "1 match");
  assert.equal(countLabel(1500), "1,500 matches");
});


t("the agent button still calls domainAgent (S11's exact agent is off and not wired to the page)", () => {
  assert.match(src("domainAgent.ts"), /"domainAgent"/);
  assert.doesNotMatch(src("domainAgent.ts"), /corpusAgent/);
  assert.doesNotMatch(src("DomainResults.tsx"), /corpusAgent/);
});

t("a relaxed answer's total is never shown as the exact one: the heading is the sentence that says what it counts, and each result is marked", () => {
  const why = '900 pages contain both words of "tango cash"; with 900 candidates the exact wording is not checked. Add a word, an exclusion, or narrow the branch for an exact answer.';
  assert.equal(totalLine({ total: 900, docsInScope: 5000, relaxed: { why } }), why);
  assert.doesNotMatch(totalLine({ total: 900, docsInScope: 5000, relaxed: { why } }), /pages match/);
  assert.equal(UNCHECKED_LABEL, "phrase not checked");
  const k = src("KeywordResults.tsx");
  assert.match(k, /\{h\.unchecked && <span className="kwUnchecked">\{UNCHECKED_LABEL\}<\/span>\}/);
});
if (failures) process.exit(1);
