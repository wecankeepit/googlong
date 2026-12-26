// The clone's estimate on the page (web/src/cloneEstimate.ts, PLAN "Step 5d"): its words, the
// verdicts, and the control that under the default engine the page is today's page.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { estimateLines, startLabel, refuseAdvice, startOrEstimate, runLines, corpusLine, miniLine, hoursWords } from "../src/cloneEstimate.ts";
import { cloneLine } from "../src/domains.ts";
import { ESTIMATES, RUNS } from "../harness/cloneScenarios.ts";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

/** Every number in a line is followed by what it counts (or is a date, a percentage, a size, a pass's or version's number). */
const UNITS = /^(documents?|files?|records?|pages?|hours?|minutes?|days?|jobs?|MB|KB|GB|MiB|%|plain-text|PDFs?|of|from|to|on)\b/;
function bareNumbers(line) {
  const out = [];
  for (const m of line.matchAll(/(?<![\w:-])(\d[\d,]*(?:\.\d+)?)(%?)/g)) {
    const after = line.slice(m.index + m[0].length).trimStart();
    const before = line.slice(0, m.index);
    if (m[2] === "%") continue;
    if (/\d{4}-\d{2}-\d{2}/.test(line.slice(Math.max(0, m.index - 8), m.index + 12))) continue; // a date
    if (/(pass|version|estimate|until|at|than|more than|for) $/.test(before)) continue;
    if (/^:\d{2}/.test(line.slice(m.index + m[0].length))) continue; // a time of day
    if (!UNITS.test(after)) out.push(`${m[1]} in "${line.slice(Math.max(0, m.index - 30), m.index + 30)}"`);
  }
  return out;
}

await t("the estimate: the sentence first, then each tier with documents by class, bytes, the hours both ways, and every skip with its count of files", () => {
  const lines = estimateLines(ESTIMATES.ask);
  assert.match(lines[0], /^28,418 documents to read: /);
  assert.match(lines[1], /^Common Crawl: 9,405 documents \(6,766 pages, 1,322 plain-text files, 1,317 PDFs and other documents\), 937 MB of records; about 1\.9 hours at our pace, about 2\.5 hours if Common Crawl refuses 24% of requests \(as on 2026-11-25\), about 14 hours at the slowest pace\.$/);
  assert.match(lines[2], /^The Wayback Machine, read on the mini: 19,013 documents .*; about 5\.3 hours at one request a second\.$/);
  assert.match(lines[3], /^Skipped, of 47,039 files selected: 15,192 files that cannot hold text .*; 751 files carried from an older listing without a Common Crawl locator; 2,678 files no archive holds/);
  assert.ok(!/0 files whose records/.test(lines.join(" ")), "a reason with no files is left out");
  assert.match(lines[4], /6\.5% of PDF records in a sample/);
});

await t("wording: no number on the page without its unit", () => {
  for (const [k, e] of Object.entries(ESTIMATES)) {
    // The server's sentence is the server's; the page's own lines are held here.
    const own = estimateLines(e).slice(1);
    assert.deepEqual(own.flatMap(bareNumbers), [], k);
    const label = startLabel(e);
    if (label) assert.deepEqual(bareNumbers(label), [], k);
  }
  for (const [k, r] of Object.entries(RUNS)) assert.deepEqual(runLines(r, cloneLine(r, r.updatedAt)).flatMap(bareNumbers), [], k);
  assert.equal(hoursWords(0.5), "about 30 minutes");
  assert.equal(hoursWords(1 / 60), "about 1 minute");
});

await t("the verdicts: ask takes a confirmation that names the hours; refuse starts nothing and says what to do instead; all held plans nothing", () => {
  assert.equal(startLabel(ESTIMATES.ask), "confirm: clone 28,418 documents (about 5.3 hours)");
  assert.equal(startLabel({ ...ESTIMATES.ask, verdict: "ok" }), "clone 28,418 documents (about 5.3 hours)");
  assert.equal(startLabel(ESTIMATES.refuse), null);
  assert.match(refuseAdvice(false), /^Select a smaller part of the map/);
  assert.match(refuseAdvice(true), /^Select a part of the map below/);
  assert.equal(startLabel(ESTIMATES.held), null);
  const held = estimateLines(ESTIMATES.held);
  assert.equal(held.at(-1), "Nothing would be fetched.");
  assert.match(held.join(" "), /511 files the corpus already holds at the same or a newer capture/);
});

await t("control: under the default engine a clone button starts the clone and asks for no estimate; the run's line is today's line", async () => {
  let asked = 0;
  const r = await startOrEstimate(async () => ({ ok: true, runId: "r", resumed: false }), async () => (asked++, ESTIMATES.ask));
  assert.deepEqual(r, { started: true });
  assert.equal(asked, 0);
  // A default run's record has none of the corpus fields: its lines are exactly cloneLine's.
  const c = { runId: "r", state: "fetching", requested: 100, fetched: 40, kept: 30, failed: 10, startedAt: 0, updatedAt: 0, cap: 2000 };
  assert.deepEqual(runLines(c, cloneLine(c, 60_000)), [cloneLine(c, 60_000)]);
  for (const state of ["listing", "fetching", "publishing", "done", "failed", "cancelled"]) assert.deepEqual(runLines({ ...c, state }, cloneLine({ ...c, state }, 1)), [cloneLine({ ...c, state }, 1)]);
  // Under the corpus engine, the estimate is asked for only after the server says so.
  const e = await startOrEstimate(async () => ({ ok: true, estimateFirst: true }), async () => (asked++, ESTIMATES.ask));
  assert.equal(e.estimate.id, "harness-ask");
  assert.equal(asked, 1);
});

await t("a corpus run: the pass, the records Common Crawl would not serve so far, and the mini's jobs by state, never a bare spinner", () => {
  const [cc, mini] = runLines(RUNS.refusals, "default");
  assert.equal(cc, "Common Crawl, pass 2: 3,120 records read of 28,418 documents planned, 2,911 documents kept, 209 documents failed for their own reasons; 147 records Common Crawl would not serve in this pass so far, to be asked again after a wait.");
  assert.match(mini, /^The Wayback Machine, read on the mini: 0 documents kept and 0 documents failed of 19,013 documents; 19,013 documents waiting for the mini: 1 job being read now; 9 jobs waiting for the mini to take them\.$/);
  const w = miniLine(RUNS.mini);
  assert.match(w, /15,013 documents waiting for the mini: 6 jobs waiting for the mini to take them; 1 job paused after a 429 from the Archive, until \d{2}:\d{2}; 1 job paused because the Archive could not be reached from the mini, until \d{2}:\d{2}\./);
  assert.equal(corpusLine(RUNS.mini), "Writing the corpus; Common Crawl would not serve 12 records.");
  assert.equal(corpusLine({ ...RUNS.mini, state: "listing" }), "Planning the clone from the listing's files; nothing is fetched yet.");
  assert.equal(miniLine({ ...RUNS.mini, jobs: null }), "The Wayback Machine, read on the mini: 3,780 documents kept and 220 documents failed of 19,013 documents.");
  assert.match(miniLine({ ...RUNS.mini, jobs: { queued: 0, claimed: 0, waiting: 0, unreachable: 0, waitingUntil: null, done: 0, failed: 0 } }), /no job has reported yet/);
});

await t("the page draws the estimate in the reserved region's notes, with the existing audited classes only", () => {
  const map = readFileSync(new URL("../src/DomainMap.tsx", import.meta.url), "utf8");
  assert.match(map, /notes=\{\(sel\) =>[\s\S]*<EstimateLines e=\{estimate\.e\}/);
  const view = readFileSync(new URL("../src/CloneEstimate.tsx", import.meta.url), "utf8");
  assert.ok(!/style=|#[0-9a-f]{3,6}\b/i.test(view), "no colour of its own");
  for (const cls of view.matchAll(/className="([^"]+)"/g)) for (const c of cls[1].split(" ")) assert.ok(["cloneEstimate", "mapNote", "muted"].includes(c), c);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
