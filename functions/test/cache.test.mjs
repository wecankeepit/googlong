// Whether a page reload is free.
//
// One expression decides it, and it was wrong for every entry with a reliably-failing source:
// `stale.length === 0` is the only path to a free cache hit, `ia_scholar` rate-limits routinely,
// so every load re-ran it. Measured over the cache, 49 of 386 entries did that — mostly free, but
// `scholar` is Serper credits and `captions` is Filmot quota, and the streamed full response is
// why a reload looked to the user like a whole new search.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { askAgainAt, isFresh, staleSources } from "../lib/index.js";
import { ArchiveHeld } from "../lib/adapters/archive.js";
import { retryAfterFrom, OnebrowserError, RETRY_HINT_CEILING_SEC } from "../lib/onebrowser.js";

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

const NOW = 1_800_000_000_000;
const ALL = ["exa", "google", "ia_scholar", "podcast", "scholar"];
const ok = Object.fromEntries(ALL.map((s) => [s, "ok"]));

t("a wholly successful entry is never stale", () => {
  assert.deepEqual(staleSources(ALL, ok, {}, NOW), []);
});

// The defect, stated as the test that would have caught it.
t("a source that just failed is not retried on the next load", () => {
  const status = { ...ok, ia_scholar: "error: onebrowser rate_limited: ..." };
  const attempted = { ia_scholar: NOW - 1000 };
  assert.deepEqual(staleSources(ALL, status, attempted, NOW), [], "a reload a second later must cost nothing");
});

t("the same source is retried once its own cadence has passed", () => {
  const status = { ...ok, ia_scholar: "error: rate_limited" };
  // Contract §5 gives ia_scholar 20 an hour, so one period is 180 s.
  assert.deepEqual(staleSources(ALL, status, { ia_scholar: NOW - 179_000 }, NOW), []);
  assert.deepEqual(staleSources(ALL, status, { ia_scholar: NOW - 181_000 }, NOW), ["ia_scholar"]);
});

// The intervals are the contract's, not invented, and they differ per route. A single number
// would have been wrong for both ends of the table.
t("each source waits its own published cadence", () => {
  const status = { ...ok, podcast: "error", ia_scholar: "error" };
  const at = { podcast: NOW - 150_000, ia_scholar: NOW - 150_000 };
  // tapesearch is 30/h = 120 s and has expired; ia_scholar is 20/h = 180 s and has not.
  assert.deepEqual(staleSources(ALL, status, at, NOW), ["podcast"]);
});

t("a source with no published cadence still gets a real interval", () => {
  const status = { ...ok, scholar: "error: The operation was aborted due to timeout" };
  assert.deepEqual(staleSources(ALL, status, { scholar: NOW - 60_000 }, NOW), [],
    "Serper publishes no cadence, but a timeout does not resolve in a minute either");
  assert.deepEqual(staleSources(ALL, status, { scholar: NOW - 301_000 }, NOW), ["scholar"]);
});

// An entry written before the backoff existed has no attemptedAt at all. It must refresh once,
// rather than being treated as attempted at epoch-plus-nothing and deferred forever.
t("an entry from before this change refreshes once, then backs off", () => {
  const status = { ...ok, ia_scholar: "error" };
  assert.deepEqual(staleSources(ALL, status, undefined, NOW), ["ia_scholar"]);
});

t("a source that failed but was not requested is nobody's business", () => {
  const status = { ...ok, ia_scholar: "error" };
  assert.deepEqual(staleSources(["exa", "google"], status, {}, NOW), []);
});

// Skipped and unavailable are not failures, but they are not "ok" either, so they took the same
// every-load path. They back off identically; nothing is promoted to ok.
t("skipped and unavailable back off like any other non-ok status", () => {
  const status = { ...ok, google: "skipped", scholar: "unavailable" };
  assert.deepEqual(staleSources(ALL, status, { google: NOW - 1000, scholar: NOW - 1000 }, NOW), []);
  // The half that makes the name true, added 2026-09-13. The line above is satisfied by BOTH
  // readings: if `skipped` and `unavailable` were silently promoted to `ok` they would also never
  // be returned, so it could not tell "backs off" from "never retried". Only the far side of the
  // backoff separates them.
  assert.deepEqual(
    staleSources(ALL, status, { google: NOW - 86_400_000, scholar: NOW - 86_400_000 }, NOW),
    ["google", "scholar"],
    "a non-ok source comes due again; one promoted to ok never would"
  );
});

const HOUR = 3600_000;

// The case the tests above all pass without, and the one that mattered most: the defect lived in
// the COMPOSITION of freshness and retry, not in either half. Both were correct on their own.
t("an entry partially refreshed at T+23h still expires at T+24h", () => {
  const T = NOW;
  // The entry is written, then a failing source retries on its own cadence twenty-three hours in.
  // `requestedAt` is the search's age and a retry must not touch it.
  const requestedAt = T;
  const afterPartialRefresh = requestedAt; // carried through, not rewritten to now
  assert.equal(isFresh(afterPartialRefresh, T + 23 * HOUR), true, "still fresh at 23h");
  assert.equal(isFresh(afterPartialRefresh, T + 24 * HOUR), false, "must expire on schedule");
});

// What the bug actually did, written as the assertion that fails if it ever returns. ia_scholar
// retries about every three minutes, so the entry was re-aged 480 times a day and never died.
t("a retry that re-ages the entry makes it immortal, which is the bug", () => {
  const T = NOW;
  let requestedAt = T;
  // The old behaviour: every partial refresh stamped `Date.now()`.
  for (let t = T; t < T + 30 * 24 * HOUR; t += 3 * 60_000) requestedAt = t;
  assert.equal(isFresh(requestedAt, T + 30 * 24 * HOUR), true,
    "a month on, the old code still called this fresh — this is the defect, asserted");
  // The shipped behaviour, same thirty days of retries.
  assert.equal(isFresh(T, T + 30 * 24 * HOUR), false);
});

t("freshness is a strict comparison at the boundary", () => {
  assert.equal(isFresh(NOW, NOW + 24 * HOUR - 1), true);
  assert.equal(isFresh(NOW, NOW + 24 * HOUR), false);
});

// The two halves are independent and must stay so: an entry can be fresh while a source is due a
// retry, and an entry can expire while every source was attempted a second ago.
t("freshness and retry are separate questions", () => {
  const status = { ...ok, ia_scholar: "error" };
  assert.equal(isFresh(NOW, NOW + HOUR), true, "fresh");
  assert.deepEqual(staleSources(ALL, status, { ia_scholar: NOW }, NOW + HOUR), ["ia_scholar"],
    "and still due a retry");
  assert.equal(isFresh(NOW, NOW + 25 * HOUR), false, "expired");
  assert.deepEqual(staleSources(ALL, status, { ia_scholar: NOW + 25 * HOUR - 1000 }, NOW + 25 * HOUR), [],
    "though nothing is due a retry");
});

// A number the other side gives about its own state beats one we derived from a published cadence.
// The mini's wall probe runs every fifteen minutes and it says so on every refusal; our table would
// ask again in three, four times for nothing.
t("an explicit retry hint overrides the table, in both directions", () => {
  const status = { ...ok, ia_scholar: "error: onebrowser challenge: HTTP 429" };
  // The table would allow a retry after 180 s; the mini said 900.
  const attempted = { ia_scholar: NOW - 600_000 };
  assert.deepEqual(
    staleSources(ALL, status, attempted, NOW, { ia_scholar: NOW + 300_000 }),
    [],
    "still inside the window the mini named"
  );
  assert.deepEqual(
    staleSources(ALL, status, attempted, NOW, { ia_scholar: NOW - 1 }),
    ["ia_scholar"],
    "past it, and the table's own test has also passed"
  );
});

// The composition, not the clauses — the frozen-entry defect lived in how isFresh and staleSources
// combined while each was correct alone.
t("a hint cannot revive a source whose own cadence has not elapsed", () => {
  const status = { ...ok, ia_scholar: "error" };
  // Hint expired, but we asked ten seconds ago: the table still says wait.
  assert.deepEqual(
    staleSources(ALL, status, { ia_scholar: NOW - 10_000 }, NOW, { ia_scholar: NOW - 1 }),
    [],
    "an expired hint is permission to consult the table, not permission to ask"
  );
});

t("a source with no hint is unaffected by another source having one", () => {
  const status = { ...ok, ia_scholar: "error", scholar: "error" };
  const at = { ia_scholar: NOW - 400_000, scholar: NOW - 400_000 };
  assert.deepEqual(staleSources(ALL, status, at, NOW, { ia_scholar: NOW + 60_000 }), ["scholar"]);
});

t("a hint never makes a healthy source stale", () => {
  assert.deepEqual(staleSources(ALL, ok, {}, NOW, { ia_scholar: NOW - 1 }), []);
});

// An entry written before hints existed carries none, and must behave exactly as it did.
t("no hints at all is the old behaviour exactly", () => {
  const status = { ...ok, ia_scholar: "error" };
  const at = { ia_scholar: NOW - 200_000 };
  assert.deepEqual(staleSources(ALL, status, at, NOW, undefined), staleSources(ALL, status, at, NOW));
});

// Parsing the hint: a number about their state, bounded because an outlier would silence a source.
t("the hint is read only when it is a usable number", () => {
  assert.deepEqual(retryAfterFrom(new OnebrowserError("challenge", "x", 900), NOW),
    { at: NOW + 900_000, clampedFromSec: null });
  assert.equal(retryAfterFrom(new OnebrowserError("challenge", "x"), NOW), null, "absent");
  assert.equal(retryAfterFrom(new OnebrowserError("challenge", "x", 0), NOW), null, "zero is not a wait");
  assert.equal(retryAfterFrom(new OnebrowserError("challenge", "x", -5), NOW), null, "negative");
  assert.equal(retryAfterFrom(new Error("not theirs"), NOW), null, "not an onebrowser error");
});

// Their `rate_limited` hint is COMPUTED from whichever lever refused, and Google's levers include
// 300 a day — so many hours is a legitimate answer, not a mistake. The first ceiling was an hour on
// the reasoning that a bigger number must be a unit error, which was wrong about their design.
t("a hint of many hours is honoured, because a daily budget can name one", () => {
  const eightHours = 8 * 60 * 60;
  assert.deepEqual(retryAfterFrom(new OnebrowserError("rate_limited", "daily budget", eightHours), NOW),
    { at: NOW + eightHours * 1000, clampedFromSec: null });
});

t("the ceiling is the longest lever they publish, not a guess at what looks reasonable", () => {
  assert.equal(RETRY_HINT_CEILING_SEC, 86_400);
});

// A clamp that leaves no trace is a number quietly meaning something other than what it says —
// which is the family this whole file records, and the first ceiling built one into the fix for it.
t("a hint past the ceiling is capped AND says it was capped", () => {
  const week = 7 * 24 * 60 * 60;
  assert.deepEqual(retryAfterFrom(new OnebrowserError("rate_limited", "x", week), NOW),
    { at: NOW + 86_400_000, clampedFromSec: week });
});

// Their third hint is three seconds, for a navigation already in flight. A hint is permission to
// consult the table, never permission to skip it, so three seconds cannot buy a slot that a
// 40-an-hour cadence does not have.
t("a very short hint cannot make a source more eager than its own cadence", () => {
  const status = { ...ok, google: "error: onebrowser rate_limited: already fetching" };
  // Asked one second ago; google's cadence is 40/h = 90 s.
  const at = { google: NOW - 1_000 };
  assert.deepEqual(
    staleSources(ALL, status, at, NOW, { google: NOW + 3_000 }),
    [],
    "inside the hint"
  );
  assert.deepEqual(
    staleSources(ALL, status, at, NOW + 4_000, { google: NOW + 3_000 }),
    [],
    "past the three-second hint, and still inside the 90-second cadence"
  );
});

// 2026-12-25: `ia_scholar` answers `challenge` with a wait, and only Google's and video's were kept.
t("any source's own wait is kept, and a stored search does not ask it again inside it", () => {
  const e = new OnebrowserError("challenge", "ia_scholar: Session Verification", 900);
  const until = askAgainAt(e, NOW);
  assert.equal(until, NOW + 900_000);
  const status = { ...ok, ia_scholar: `error: ${e.message}` };
  const at = { ia_scholar: NOW };
  assert.deepEqual(staleSources(ALL, status, at, NOW + 899_000, { ia_scholar: until }), []);
  assert.deepEqual(staleSources(ALL, status, at, NOW + 899_000), ["ia_scholar"], "control: without it, asked again");
  assert.deepEqual(staleSources(ALL, status, at, NOW + 901_000, { ia_scholar: until }), ["ia_scholar"]);
  assert.equal(askAgainAt(new ArchiveHeld(NOW + 5, "held"), NOW), NOW + 5, "the Archive's hold, as before");
  assert.equal(askAgainAt(new OnebrowserError("challenge", "the first one, no wait named"), NOW), null);
  assert.equal(askAgainAt(new Error("fetch failed"), NOW), null);
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(src, /const until = askAgainAt\(e\);\s+if \(until !== null\) onebrowserRetryAfter\[src\] = until;/, "the fan-out's one catch keeps it");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
