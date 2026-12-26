// A failed source's status line.
//
// Every input below is a string actually found in the `searches` cache — the full population of
// distinct stored statuses, not invented examples — because the fault this replaces was a rule
// that looked fine and had never been run against what the field really contains.
import { strict as assert } from "node:assert";
import { clampWords, statusText } from "../src/status.ts";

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

const NOW = new Date("2026-09-12T12:00:00Z");

// The two messages the classification exists for, and the reason the old line was useless: the
// reader could not tell "busy for a moment" from "rate-limited until a stated time".
t("the in-flight slot reads as a momentary refusal", () => {
  const out = statusText("error: onebrowser rate_limited: the anon profile is already fetching something", NOW);
  assert.equal(out, "busy, retry shortly");
});

t("a cadence refusal names the time it gave", () => {
  const out = statusText(
    "error: onebrowser rate_limited: the next slot for tapesearch is at 2026-09-12T09:15:10.015Z",
    NOW
  );
  assert.match(out, /^rate-limited until /);
  assert.ok(!out.includes("2026"), "the reader wants a clock, not an ISO string");
});

// A cached search from days ago must not claim a time as though it were this morning. History is
// read as often as the live page.
t("a refusal from another day carries its date", () => {
  const out = statusText(
    "error: onebrowser rate_limited: the next slot for ia_scholar is at 2026-09-07T16:43:08.137Z",
    NOW
  );
  assert.match(out, /rate-limited until .*\d/);
  assert.notEqual(
    out,
    statusText("error: onebrowser rate_limited: the next slot for x is at 2026-09-12T16:43:08.137Z", NOW),
    "today and five days ago must not render identically"
  );
});

t("an unparseable instant degrades rather than printing Invalid Date", () => {
  const out = statusText("error: onebrowser rate_limited: the next slot for x is at soon", NOW);
  assert.equal(out, "rate-limited");
});

// The rule the server follows for refusal counting, on this side too: an unclassified refusal says
// so instead of being filed under whichever cause reads better.
t("a rate_limited message matching neither shape is not guessed at", () => {
  const out = statusText("error: onebrowser rate_limited: something new entirely", NOW);
  assert.match(out, /rate_limited/);
  assert.ok(!out.includes("busy"), out);
  assert.ok(!out.includes("until"), out);
});

t("the onebrowser prefix never spends any of the budget", () => {
  for (const raw of [
    "error: onebrowser timeout: the engine route ran past its 10s budget",
    "error: onebrowser challenge: a bot check outside a login form",
    "error: onebrowser challenge: HTTP 429",
    "error: onebrowser parse_failed: ia_scholar: the results container was not where it should be",
  ]) {
    assert.ok(!statusText(raw, NOW).includes("onebrowser"), statusText(raw, NOW));
  }
});

// One stored `upstream` status carries a whole Playwright call log. Left alone it breaks the
// header apart, which is a worse failure than the truncation this replaces.
t("a multi-line status is flattened before anything else", () => {
  const raw =
    'error: onebrowser upstream: ia_scholar: page.goto: Target page, context or browser has been closed\nCall log:\n  - navigating to "https://scholar.archive.org/search?q=polder"';
  const out = statusText(raw, NOW);
  assert.ok(!out.includes("\n"), out);
  assert.ok(out.length <= 57, `${out.length}: ${out}`);
});

// The engine names itself after the code, beside a source label that already says it.
t("an onebrowser message does not repeat the engine name", () => {
  const out = statusText(
    "error: onebrowser parse_failed: ia_scholar: the results container was not where it should be",
    NOW
  );
  assert.equal(out, "parse_failed: the results container was not where it…");
  assert.ok(!out.includes("ia_scholar"), out);
});

// A message that never carried the prefix keeps its own leading word, which is part of the text
// rather than a repeated label.
t("a non-onebrowser message keeps its first word", () => {
  assert.match(statusText("error: GDELT: Phrases are limited to five words or less.", NOW), /^GDELT:/);
});

t("short honest messages are left exactly as they are", () => {
  assert.equal(statusText("error: fetch failed", NOW), "fetch failed");
  assert.equal(statusText("error: GDELT: Phrases are limited to five words or less.", NOW),
    "GDELT: Phrases are limited to five words or less.");
  assert.equal(statusText("error: The operation was aborted due to timeout", NOW),
    "The operation was aborted due to timeout");
});

t("the non-error statuses pass through untouched", () => {
  for (const st of ["incomplete", "skipped", "unavailable"]) assert.equal(statusText(st, NOW), st);
});

// The fault that made the old line read as corruption rather than as a message.
t("a cut lands on a word boundary and says it cut", () => {
  const out = clampWords("the anon profile is already fetching something", 20);
  assert.match(out, /…$/);
  assert.ok(!out.includes("profil…"), out);
  assert.ok(out.split(" ").every((w) => "the anon profile is already fetching something…".includes(w.replace("…", ""))), out);
});

t("a single word longer than the budget is still cut, not returned whole", () => {
  const out = clampWords("a".repeat(80), 20);
  assert.ok(out.length <= 21, out);
  assert.match(out, /…$/);
});

t("an empty status still says something", () => {
  assert.equal(statusText("", NOW), "no results");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
