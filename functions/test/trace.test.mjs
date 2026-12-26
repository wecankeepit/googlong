// The per-search trace's events, as the search callable builds them (`src/trace.ts`).
//
// The narrative is rendered in the browser and tested there (`web/test/trace.test.mjs`); what is
// tested here is that the events say the right thing in the first place, because a renderer can
// only distinguish what the events kept apart.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { CADENCE_WAIT_MAX_SEC, OnebrowserError, onCadence } from "../lib/onebrowser.js";
import { BROKEN_EVIDENCE_MAX_AGE_MS, brokenIsFresh, brokenReason, brokenSince, parseHealthEngines } from "../lib/adapters/onebrowser.js";
import { appendVisit, capVisit, errorCode, failureCode, healthEvent, fanoutEvents, latestGoAt, MAX_EVENTS_PER_VISIT, MAX_STAGE_EVENTS, MAX_VISITS, pageEvents, sanitizeClientEvents, MAX_CLIENT_EVENTS, stageEvent, BEFORE_STAGES, planAppend, MAX_APPEND_BATCH } from "../lib/trace.js";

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

const GO = 1_000_000;
const run = (start, ms, returned, kept, notAsked) => ({ startedAt: GO + start, endedAt: GO + start + ms, returned, kept, ...(notAsked ? { notAsked } : {}) });
const base = { round: undefined, onebrowserFallbacks: {}, onebrowserEmpty: {}, engineStatus: {}, exaCost: 0 };
const one = (src, over) => fanoutEvents(GO, { ...base, sources: [src], runs: {}, status: {}, askedAs: {}, ...over }).filter((e) => e.stage === "fanout")[0];

/**
 * The not-asked case is a path that really exists: cse mode's Serper branch, which sets `status: "ok"`
 * and returns without asking once the request's credit is spent — the polite-success shape. The
 * reason string is read from where `runSources` records it, so this test cannot drift onto a
 * synthetic case the code no longer has.
 */
const INDEX = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const CSE_NO_CREDIT = /status\[src\] = "ok";\s*\n\s*notAsked\(src, "(no Serper credit left in this request)"\);/.exec(INDEX)?.[1];

t("the three-way split: asked-and-empty, not-asked with its reason, failed with its code", () => {
  assert.ok(CSE_NO_CREDIT, "runSources no longer has the cse branch that sets ok without asking; re-point this test");
  const empty = one("marginalia", { runs: { marginalia: run(5, 400, 0, 0) }, status: { marginalia: "ok" }, askedAs: { marginalia: [{ engine: "marginalia", q: "x" }] } });
  // Status "ok", as that branch leaves it — and still not-asked, because the branch said why.
  const skipped = one("google", { runs: { google: run(5, 0, null, null, CSE_NO_CREDIT) }, status: { google: "ok" } });
  const failed = one("tv", { runs: { tv: run(5, 300, null, null) }, status: { tv: "error: GDELT 429: Too Many Requests" }, askedAs: { tv: [{ engine: "gdelt", q: "x" }] } });
  assert.deepEqual([empty.outcome, skipped.outcome, failed.outcome], ["empty", "not-asked", "failed"]);
  assert.equal(skipped.reason, CSE_NO_CREDIT);
  assert.equal(skipped.returned, undefined, "a source never asked carries no counts");
  assert.equal(failed.status, "429");
  assert.equal(empty.returned, 0);
  assert.equal(empty.t, 5);
  assert.equal(empty.ms, 400);
});

t("a reason to not ask wins over an 'ok' status: the cse branch that sets ok without asking", () => {
  const e = one("google", { runs: { google: run(0, 1, null, null, "no Serper credit left in this request") }, status: { google: "ok" } });
  assert.equal(e.outcome, "not-asked");
});

t("no question and no rows is not-asked, never asked-and-empty, even when the branch forgot to say why", () => {
  const e = one("podcast", { runs: { podcast: run(0, 1, null, null) }, status: {} });
  assert.equal(e.outcome, "not-asked");
  assert.match(e.reason, /without recording why/);
  // Control: the same source with a recorded question and no rows is asked-and-empty.
  const asked = one("podcast", { runs: { podcast: run(0, 1, 0, 0) }, status: { podcast: "ok" }, askedAs: { podcast: [{ engine: "tapesearch", q: "x" }] } });
  assert.equal(asked.outcome, "empty");
});

t("three counts travel separately: returned before the gates, kept after", () => {
  const e = one("exa", { runs: { exa: run(0, 1000, 10, 6) }, status: { exa: "ok" }, askedAs: { exa: [{ engine: "exa", q: "x" }] }, exaCost: 0.007 });
  assert.equal(e.returned, 10);
  assert.equal(e.kept, 6);
  assert.equal(e.costDollars, 0.007);
  const page = pageEvents(GO, GO + 50, ["exa", "google"], [{ sources: ["exa"] }, { sources: ["exa", "google"] }]);
  assert.deepEqual(page.map((p) => [p.source, p.shown]), [["exa", 2], ["google", 1]]);
});

t("engines: each asked string is its own event, and the mini's refusal is marked on the mini's engine only", () => {
  const ev = fanoutEvents(GO, {
    ...base,
    sources: ["google"],
    runs: { google: run(0, 2000, 10, 9) },
    status: { google: "ok" },
    askedAs: { google: [{ engine: "onebrowser", q: "x y" }, { engine: "serper", q: "x y" }] },
    onebrowserFallbacks: { google: "timeout" },
  }).filter((e) => e.stage === "fanout.engine");
  assert.deepEqual(ev.map((e) => [e.engine, e.askedAs, e.outcome, e.status ?? null]), [
    ["onebrowser", "x y", "failed", "timeout"],
    ["serper", "x y", "asked", null],
  ]);
});

t("a video engine's own status marks that engine, not the source", () => {
  const ev = fanoutEvents(GO, {
    ...base,
    sources: ["video"],
    runs: { video: run(0, 2000, 5, 5) },
    status: { video: "ok", videoYoutube: "quota" },
    askedAs: { video: [{ engine: "youtube", q: "x" }, { engine: "vimeo", q: "x" }] },
    engineStatus: { videoYoutube: "quota" },
  });
  assert.equal(ev.find((e) => e.stage === "fanout").outcome, "ok");
  assert.deepEqual(ev.filter((e) => e.stage === "fanout.engine").map((e) => [e.engine, e.outcome]), [["youtube", "failed"], ["vimeo", "asked"]]);
});

t("failureCode: an HTTP status or a §3 code, and null rather than a guess", () => {
  assert.equal(failureCode("error: Serper 403: Forbidden"), "403");
  assert.equal(failureCode("error: no response within 10000 ms (timeout)"), "timeout");
  assert.equal(failureCode("error: something odd happened"), null);
});

t("ceilings: events past 400 are counted, visits past 20 keep the first and the latest", () => {
  const big = { goAt: GO, kind: "search", events: Array.from({ length: MAX_EVENTS_PER_VISIT + 7 }, (_, i) => ({ stage: "fanout", t: i, outcome: "ok" })) };
  const capped = capVisit(big);
  assert.equal(capped.events.length, MAX_EVENTS_PER_VISIT);
  assert.equal(capped.truncated, 7);
  let visits;
  for (let i = 0; i < MAX_VISITS + 5; i++) visits = appendVisit(visits, { goAt: i, kind: i ? "refresh" : "search", events: [] });
  assert.equal(visits.length, MAX_VISITS);
  assert.equal(visits[0].goAt, 0, "the first visit is kept: how the search began");
  assert.equal(visits[visits.length - 1].goAt, MAX_VISITS + 4);
  assert.deepEqual(appendVisit("not an array", { goAt: 1, kind: "search", events: [] }).length, 1);
});

t("a stage event is filed under the latest visit, timed from its go, and not written past the cap", () => {
  const traces = [{ goAt: 100, kind: "search", events: [] }, { goAt: 5000, kind: "refresh", events: [] }];
  assert.equal(latestGoAt(traces), 5000);
  const ev = stageEvent({ traces }, 7000, 9500, { stage: "grade", outcome: "ok", calls: 3, costDollars: 0.002 });
  assert.deepEqual(ev, { stage: "grade", outcome: "ok", calls: 3, costDollars: 0.002, visit: 5000, t: 2000, ms: 2500 });
  assert.equal(stageEvent({ traces: undefined }, 1, 2, { stage: "grade", outcome: "ok" }), null, "an entry from before the trace has nowhere to file it");
  const full = Array.from({ length: MAX_STAGE_EVENTS }, () => ({}));
  assert.equal(stageEvent({ traces, traceStages: full }, 1, 2, { stage: "grade", outcome: "ok" }), null);
  // Control: one under the cap is still written.
  assert.ok(stageEvent({ traces, traceStages: full.slice(1) }, 1, 2, { stage: "grade", outcome: "ok" }));
});

t("what the browser sends is reduced to the event shape: typed, capped, and marked as the browser's", () => {
  const [e, ...rest] = sanitizeClientEvents(
    [
    { stage: "derive", outcome: "derived", askedAs: "x".repeat(500), t: 12, ms: 40, costDollars: 0.0004, email: "dropped", nested: { a: 1 } },
    { stage: "Bad Stage", outcome: "ok", t: 0 },
    { stage: "columns", outcome: 5, t: 0 },
    { stage: "columns", outcome: "ok", t: -4, ms: Infinity, returned: "3" },
    "not an event",
    { stage: "measure", outcome: "ok", t: 0 },
    ],
    BEFORE_STAGES
  );
  assert.deepEqual(Object.keys(e).sort(), ["askedAs", "costDollars", "from", "ms", "outcome", "stage", "t"]);
  assert.equal(e.askedAs.length, 300);
  assert.equal(e.from, "browser");
  assert.equal(rest.length, 1, "a malformed stage or outcome is dropped, not repaired, and so is a stage off the closed list");
  assert.deepEqual(rest[0], { stage: "columns", outcome: "ok", t: 0, from: "browser" }, "bad numbers are dropped, t defaults to 0");
  assert.equal(sanitizeClientEvents(Array.from({ length: MAX_CLIENT_EVENTS + 10 }, () => ({ stage: "derive", outcome: "y" })), BEFORE_STAGES).length, MAX_CLIENT_EVENTS);
  assert.deepEqual(sanitizeClientEvents({ not: "an array" }, BEFORE_STAGES), []);
});

// ---------- traceAppend's four constraints, decided by planAppend ----------

const DOC = { traces: [{ goAt: 1000, kind: "search", uid: "uid-a", events: [] }, { goAt: 9000, kind: "cache", uid: "uid-a", events: [] }] };
const GOOD = [
  { stage: "measure", outcome: "ok", askedAs: "https://a.example/1", reason: "stored", returned: 1200, t: 5000, ms: 40 },
  { stage: "enrich", outcome: "failed", askedAs: "https://a.example/2", reason: "internal", t: 6000, ms: 300 },
];
const plan = (over = {}) => planAppend({ uid: "uid-a", doc: DOC, batchId: "batch-0001", events: GOOD, ...over });

t("traceAppend (1) ownership: only the caller whose visit it is, and only on an entry with a trace", () => {
  const ok = plan();
  assert.equal(ok.kind, "append", JSON.stringify(ok));
  for (const [why, over] of [
    ["no caller", { uid: undefined }],
    ["another caller", { uid: "uid-b" }],
    ["an entry from before the trace", { doc: {} }],
    ["a latest visit with no uid", { doc: { traces: [{ goAt: 1, kind: "search", events: [] }] } }],
  ]) {
    const p = plan(over);
    assert.equal(p.kind, "reject", why);
    assert.equal(p.code, "permission-denied", why);
  }
  // The latest visit decides: an earlier visit by this caller does not grant a later one by another.
  const handedOn = { traces: [DOC.traces[0], { goAt: 20000, kind: "cache", uid: "uid-b", events: [] }] };
  assert.equal(plan({ doc: handedOn }).code, "permission-denied");
});

t("traceAppend (2) schema: a closed list of stages, typed and bounded fields, and nothing else", () => {
  const bad = (e, why) => {
    const p = plan({ events: [e] });
    assert.equal(p.kind, "reject", why);
    assert.equal(p.code, "invalid-argument", why);
  };
  bad({ stage: "fanout", outcome: "ok", t: 0 }, "a server stage cannot be written by the page");
  bad({ stage: "grade", outcome: "ok", t: 0, costDollars: 99 }, "nor can a priced one");
  bad({ stage: "measure", outcome: "OK!", t: 0 }, "outcome token");
  bad({ stage: "measure", outcome: "ok", t: 0, reason: "x".repeat(201) }, "reason over its bound is refused, not trimmed");
  bad({ stage: "measure", outcome: "ok", t: 0, status: 429 }, "status must be a string");
  bad({ stage: "measure", outcome: "ok", t: -1 }, "a negative time");
  bad({ stage: "measure", outcome: "ok", t: 0, note: "free text" }, "a field outside the shape");
  bad({ stage: "measure", outcome: "ok", t: 0, visit: 1 }, "the page does not choose the visit");
  bad("a string", "not an object");
  assert.equal(plan({ batchId: undefined }).code, "invalid-argument");
  assert.equal(plan({ events: [] }).code, "invalid-argument");
  // Control: the good batch comes back exactly as the shape, stamped by the server.
  const ok = plan();
  assert.deepEqual(ok.events[0], { stage: "measure", outcome: "ok", t: 5000, from: "browser", visit: 9000, askedAs: "https://a.example/1", reason: "stored", returned: 1200, ms: 40 });
});

t("traceAppend (3) caps: a call is refused past its batch limit, and the entry is never grown past 600", () => {
  const many = Array.from({ length: MAX_APPEND_BATCH + 1 }, (_, i) => ({ stage: "measure", outcome: "ok", t: i }));
  assert.equal(plan({ events: many }).code, "invalid-argument");
  assert.equal(plan({ events: many.slice(0, MAX_APPEND_BATCH) }).kind, "append", "control: exactly the limit is accepted");
  const nearlyFull = { ...DOC, traceStages: Array.from({ length: 599 }, () => ({})) };
  const p = plan({ doc: nearlyFull });
  assert.equal(p.events.length, 1);
  assert.equal(p.dropped, 1);
  const full = plan({ doc: { ...DOC, traceStages: Array.from({ length: 600 }, () => ({})) } });
  assert.deepEqual([full.events.length, full.dropped], [0, 2]);
});

t("traceAppend (4) idempotence: a replayed batch appends nothing, and a racing replay is the same objects", () => {
  const first = plan();
  const replay = plan({ doc: { ...DOC, traceBatches: ["batch-0001"] } });
  assert.deepEqual(replay, { kind: "duplicate" });
  // A replay that reads the entry before the first write lands is planned again — and plans the
  // byte-identical events, which arrayUnion collapses on write.
  assert.deepEqual(plan().events, first.events);
  // Control: a different batch id is a different batch.
  assert.equal(plan({ batchId: "batch-0002", doc: { ...DOC, traceBatches: ["batch-0001"] } }).kind, "append");
});

// ---------- codes from the error's structure ----------

/** An error shaped the way undici throws one: "fetch failed", with the real reason in `cause`. */
const undici = (code, message = "connect failed") => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(message), { code }) });

t("errorCode: each network cause maps to its code, read from the structure, not the message", () => {
  const cases = [
    [undici("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error"), "connect_timeout"],
    [undici("ENOTFOUND", "getaddrinfo ENOTFOUND api.gdeltproject.org"), "dns"],
    [undici("EAI_AGAIN"), "dns"],
    [undici("ECONNRESET"), "reset"],
    [undici("UND_ERR_SOCKET", "other side closed"), "reset"],
    [undici("ECONNREFUSED"), "refused"],
    [undici("UND_ERR_HEADERS_TIMEOUT"), "timeout"],
    [new DOMException("The operation was aborted due to timeout", "TimeoutError"), "aborted"],
    [new DOMException("This operation was aborted", "AbortError"), "aborted"],
    [new OnebrowserError("parse_failed", "could not read the results page"), "parse_failed"],
    [new OnebrowserError("rate_limited", "next slot at 11:04:00.348Z", 3), "rate_limited"],
    [new Error("Serper 403: Forbidden"), "403"],
  ];
  for (const [e, want] of cases) assert.equal(errorCode(e), want, `${e.message} → ${want}`);
});

t("errorCode: an unknown cause stays unknown — null, which renders as 'no code given' — never an invented code", () => {
  assert.equal(errorCode(new TypeError("fetch failed")), null);
  assert.equal(errorCode(undici("SOMETHING_NEW")), null);
  assert.equal(errorCode("a string"), null);
  assert.equal(errorCode(undefined), null);
});

await (async () => {
  // A real one, from Node itself: a name in the reserved .invalid domain cannot resolve.
  let real;
  try {
    await fetch("http://googlong-trace-test.invalid/", { signal: AbortSignal.timeout(8000) });
  } catch (e) {
    real = e;
  }
  t("errorCode: a real DNS failure from fetch() maps to dns", () => {
    assert.ok(real, "fetch to a .invalid name did not fail");
    assert.equal(real.message, "fetch failed", "the message alone says nothing — which is the point");
    assert.equal(errorCode(real), "dns");
  });
})();

t("a failed source carries its structured code as status, and the message stays the reason", () => {
  const e = fanoutEvents(GO, {
    ...base,
    sources: ["tv", "ia_scholar"],
    runs: { tv: { ...run(0, 10_000, null, null), code: "connect_timeout" }, ia_scholar: { ...run(0, 900, null, null), code: "parse_failed" } },
    status: { tv: "error: fetch failed", ia_scholar: "error: onebrowser parse_failed: could not read the page" },
    askedAs: {},
  }).filter((x) => x.stage === "fanout");
  assert.deepEqual(e.map((x) => [x.source, x.outcome, x.status, x.reason]), [
    ["tv", "failed", "connect_timeout", "fetch failed"],
    ["ia_scholar", "failed", "parse_failed", "onebrowser parse_failed: could not read the page"],
  ]);
});

// ---------- the mini's cadence hint, honoured once inside the fan-out ----------

/** A harness: a clock, a recorded sleep, and a call that answers from a script of results. */
function cadenceHarness(script, over = {}) {
  let clock = 1_000_000;
  const slept = [];
  const records = [];
  let spent = over.spent ?? false;
  let calls = 0;
  const fn = async () => {
    const r = script[calls++];
    if (r instanceof Error) throw r;
    return r;
  };
  const run = () =>
    onCadence(fn, {
      engine: "tapesearch",
      deadline: over.deadline ?? clock + 30_000,
      spent: () => spent,
      spend: () => { spent = true; },
      othersInFlight: () => over.othersInFlight ?? true,
      record: (w) => records.push(w),
      now: () => clock,
      sleep: async (ms) => { slept.push(ms); clock += ms; },
    });
  return { run, slept, records, calls: () => calls, spent: () => spent };
}
const slot = (sec) => new OnebrowserError("rate_limited", `next slot for tapesearch at 11:04:00.348Z`, sec);

await (async () => {
  {
    const h = cadenceHarness([slot(3), "the answer"]);
    const out = await h.run();
    t("cadence: a hint within bound and budget is one wait and one retry", () => {
      assert.equal(out, "the answer");
      assert.deepEqual(h.slept, [3500]);
      assert.equal(h.calls(), 2);
      assert.equal(h.spent(), true);
      assert.deepEqual(h.records.map((w) => [w.outcome, w.ms, w.hintSec]), [["waited", 3500, 3]]);
    });
  }
  {
    const h = cadenceHarness([slot(CADENCE_WAIT_MAX_SEC + 5)]);
    const err = await h.run().catch((e) => e);
    t("cadence: a hint past the bound is not waited for, and the refusal carries the hint and why", () => {
      assert.ok(err instanceof OnebrowserError);
      assert.equal(err.code, "rate_limited");
      assert.match(err.message, /next slot for tapesearch at 11:04:00\.348Z — slot in 25 s, not waited: past the 20 s bound/);
      assert.deepEqual(h.slept, []);
      assert.equal(h.calls(), 1);
      assert.equal(h.records[0].outcome, "not-waited");
    });
  }
  {
    const h = cadenceHarness([new OnebrowserError("parse_failed", "could not read the page")]);
    const err = await h.run().catch((e) => e);
    t("cadence: parse_failed is never retried and never recorded as a wait", () => {
      assert.equal(err.code, "parse_failed");
      assert.equal(h.calls(), 1);
      assert.deepEqual([h.slept, h.records], [[], []]);
    });
  }
  {
    const h = cadenceHarness([slot(2), slot(2)]);
    const err = await h.run().catch((e) => e);
    t("cadence: the second refusal is final", () => {
      assert.equal(err.code, "rate_limited");
      assert.equal(h.calls(), 2);
      assert.deepEqual(h.slept, [2500]);
    });
  }
  const declined = async (over, why) => {
    const h = cadenceHarness([slot(3)], over);
    const err = await h.run().catch((e) => e);
    t(`cadence: no wait when ${why}`, () => {
      assert.equal(h.calls(), 1);
      assert.deepEqual(h.slept, []);
      assert.match(err.message, new RegExp(`not waited: .*${why}`));
    });
  };
  await declined({ spent: true }, "already spent");
  await declined({ deadline: 1_000_000 + 5_000 }, "budget");
  await declined({ othersInFlight: false }, "no other source still running");
})();

t("a cadence wait becomes its own event beside the source's, with the slot and the reason", () => {
  const ev = fanoutEvents(GO, {
    ...base,
    sources: ["podcast"],
    runs: { podcast: run(0, 9000, 4, 4) },
    status: { podcast: "ok" },
    askedAs: { podcast: [{ engine: "tapesearch", q: "x" }] },
    waits: [{ source: "podcast", engine: "tapesearch", startedAt: GO + 13_800, ms: 3_700, outcome: "waited", hintSec: 3.2 }],
  }).filter((e) => e.stage === "fanout.wait");
  assert.deepEqual(ev, [{ stage: "fanout.wait", source: "podcast", engine: "tapesearch", t: 13_800, ms: 3_700, outcome: "waited", status: "rate_limited", reason: "slot in 3.2 s" }]);
});

// ---------- the mini's health: broken engines are not asked ----------

/** As the contract's 1.2.23 health shape: engines keyed by id, `broken_since` and `last_probe` beside `state`. */
const HEALTH = {
  ok: true,
  engines: {
    google: { profile: "anonymous", state: "ready", probe: "weekly", last_probe: { at: "2026-10-03T04:00:00Z", result: "ok", detail: "reads its results page" }, broken_since: null },
    ia_scholar: { profile: "anonymous", state: "ready", probe: "weekly", last_probe: { at: "2026-10-03T04:00:00Z", result: "broken", detail: "an ALTCHA proof-of-work page" }, broken_since: { at: "2026-09-19T04:00:00Z", reason: "behind a proof-of-work check" } },
    quodb: { profile: "anonymous", state: "ready", probe: "none", last_probe: null, broken_since: null },
  },
};
const read = (envelope) => ({ ok: true, engines: parseHealthEngines(envelope), startedAt: GO + 10, ms: 300 });
/** Six hours after ia_scholar's last broken probe in HEALTH: fresh evidence. */
const FRESH_NOW = Date.parse("2026-10-03T10:00:00Z");

t("health: broken_since set → that engine is not asked, with the probe's reason and its date", () => {
  const h = read(HEALTH);
  const b = brokenSince(h, "ia_scholar", FRESH_NOW);
  assert.deepEqual(b, { at: "2026-09-19T04:00:00Z", reason: "behind a proof-of-work check" });
  assert.equal(brokenReason("ia_scholar", b), "ia_scholar: behind a proof-of-work check since 2026-09-19");
  // `ready` beside a broken probe: the profile's word is not the parser's.
  assert.equal(HEALTH.engines.ia_scholar.state, "ready");
});

t("health: broken_since null → asked as today; an unprobed engine is not read as broken either", () => {
  const h = read(HEALTH);
  assert.equal(brokenSince(h, "google", FRESH_NOW), null);
  assert.equal(brokenSince(h, "quodb", FRESH_NOW), null, "last_probe null means nobody checked, which is not a reason to skip");
  assert.equal(brokenSince(h, "an_engine_not_listed", FRESH_NOW), null);
});

t("health: unreachable → every engine asked as today, and the trace says the read failed", () => {
  const failed = { ok: false, code: "timeout", message: "no response within 4000 ms (health)", startedAt: GO + 10, ms: 4000 };
  for (const engine of ["google", "ia_scholar", "tapesearch"]) assert.equal(brokenSince(failed, engine, FRESH_NOW), null);
  assert.deepEqual(healthEvent(GO, failed), { stage: "health", t: 10, ms: 4000, outcome: "failed", status: "timeout", reason: "no response within 4000 ms (health); every engine was asked as usual" });
  assert.deepEqual(healthEvent(GO, read(HEALTH)), { stage: "health", t: 10, ms: 300, outcome: "ok", returned: 3, kept: 1, reason: "broken, so not asked: ia_scholar since 2026-09-19" });
});

t("health: a malformed engines field is read as nothing, not guessed", () => {
  assert.deepEqual(parseHealthEngines({ engines: ["google"] }), {});
  assert.deepEqual(parseHealthEngines({}), {});
  assert.deepEqual(parseHealthEngines({ engines: { google: { broken_since: { reason: "no at" } } } }).google.brokenSince, null);
});

t("health: a broken record is skipped only on evidence under 24 h old; after that the engine is asked", () => {
  const h = read(HEALTH);
  const probe = Date.parse("2026-10-03T04:00:00Z");
  assert.ok(brokenSince(h, "ia_scholar", probe + BROKEN_EVIDENCE_MAX_AGE_MS - 60_000), "control: 23 h 59 min old still skips");
  assert.equal(brokenSince(h, "ia_scholar", probe + BROKEN_EVIDENCE_MAX_AGE_MS), null, "24 h old: asked again");
  // The freshest evidence counts: the last broken probe, not the first failure (09-19, weeks older).
  assert.ok(brokenIsFresh(h.engines.ia_scholar, probe + 3_600_000));
  // A probe that last found it ok does not refresh the broken record; broken_since is then the evidence.
  const okProbe = parseHealthEngines({ engines: { x: { broken_since: { at: "2026-10-03T04:00:00Z", reason: "r" }, last_probe: { at: "2026-10-03T09:00:00Z", result: "ok" } } } });
  assert.equal(brokenIsFresh(okProbe.x, Date.parse("2026-10-04T05:00:00Z")), false);
  // An evidence time that does not parse dates nothing, so it keeps nothing unasked.
  const undated = parseHealthEngines({ engines: { y: { broken_since: { at: "yesterday", reason: "r" }, last_probe: null } } });
  assert.equal(brokenSince({ ok: true, engines: undated, startedAt: 0, ms: 0 }, "y", Date.now()), null);
  // The trace says which were skipped and which were asked anyway.
  const both = { ok: true, startedAt: GO, ms: 1, engines: parseHealthEngines({ engines: {
    a: { broken_since: { at: "2026-10-03T00:00:00Z", reason: "r" }, last_probe: { at: "2026-10-03T04:00:00Z", result: "broken" } },
    b: { broken_since: { at: "2026-09-01T00:00:00Z", reason: "r" }, last_probe: { at: "2026-09-26T04:00:00Z", result: "broken" } },
  } }) };
  const ev = healthEvent(GO, both, (id) => brokenIsFresh(both.engines[id], FRESH_NOW));
  assert.equal(ev.reason, "broken, so not asked: a since 2026-10-03; broken on evidence over 24 h old, so asked anyway: b since 2026-09-01");
  assert.equal(ev.kept, 1);
});

t("a skipped ia_scholar still releases the latch Tapesearch waits on", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const branch = /const iaBroken = await brokenEngine\("ia_scholar"\);\s*if \(iaBroken\) \{([\s\S]*?)return;/.exec(src);
  assert.ok(branch, "the broken-ia_scholar branch is gone; re-point this test");
  assert.match(branch[1], /releaseIa\(\);/, "without it, podcast waits out its 20 s cap for a source that was never coming");
});

t("a fallback's engine event carries the mini's whole refusal: code, message, route and what we sent", () => {
  const ev = fanoutEvents(GO, {
    ...base,
    sources: ["google"],
    runs: { google: run(0, 2000, 10, 9) },
    status: { google: "ok" },
    askedAs: { google: [{ engine: "onebrowser", q: "x" }, { engine: "serper", q: "x" }] },
    onebrowserFallbacks: { google: "parse_failed" },
    onebrowserRefusals: { google: 'google: the results container was not where it should be — route search, sent {"params":{"accept_unlinked":true}}' },
  }).find((e) => e.engine === "onebrowser");
  assert.equal(ev.status, "parse_failed");
  assert.equal(ev.reason, 'google: the results container was not where it should be — route search, sent {"params":{"accept_unlinked":true}}; Serper answered instead');
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall trace tests pass");
