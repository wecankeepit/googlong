/**
 * The per-search trace: every call downstream of "go", stored as events.
 *
 * **Store events, render prose.** Each call is one event. The narrative a reader sees ("How this
 * search went") is generated from events at read time, in `web/src/trace.ts`, and never written
 * here. Prose decays and cannot be counted; events can be re-rendered and compared across
 * searches, which is what every "did the deploy change what gets called" question needs.
 *
 * The three-way split is the one thing an event must never blur: **asked and got nothing**
 * (`empty`), **never asked, with the reason** (`not-asked`), and **asked and failed, with the code**
 * (`failed`). Collapsing any two of these is the defect the mini's records were repaired for
 * (`f5c0a35`, `3f65c16`).
 *
 * **Three counts per source, never one**: `returned` (what the engine handed back), `kept` (what
 * survived the caption-language and term gates) and `shown` (what is in the page's result list).
 * The gap between the first two is where every silent filter in this project has lived.
 *
 * `stage` and `outcome` are open strings. A stage this code does not know yet is still recorded,
 * and the renderer says "unknown" rather than dropping it or guessing.
 */

export interface TraceEvent {
  /** "fanout" | "fanout.engine" | "page" | "cache" | … — open; unknown stages render as unknown. */
  stage: string;
  source?: string;
  engine?: string;
  /** The exact string this engine was handed, as `askedAs` records it. */
  askedAs?: string;
  /** Milliseconds from "go" (the callable receiving the request) to the call starting. */
  t: number;
  /** How long the call took, when it was timed. */
  ms?: number;
  /** "ok" | "empty" | "not-asked" | "failed" | "shown" | "kept" | … — open, like `stage`. */
  outcome: string;
  returned?: number;
  kept?: number;
  shown?: number;
  costDollars?: number;
  /** Why it was not asked, or what the failure said. Never a secret, an address or an email. */
  reason?: string;
  /** An HTTP status or a §3 refusal code, when the failure carried one. */
  status?: string;
  /** Expansion round, 0-based. Absent on a one-round search. */
  round?: number;
  /** Model or API calls this one stage made — grading is several shards in one stage. */
  calls?: number;
  /** On a stage event written after the search: the `goAt` of the visit it belongs to. */
  visit?: number;
  /**
   * "browser" on an event the page observed and sent: picker, ambiguity and derivation before the
   * search, and later the measurement pass. Its `t` is from the browser's own "go" (the submit),
   * which precedes the server's by the reader's time at the picker and a network hop.
   */
  from?: "browser";
}

export interface TraceVisit {
  /** Epoch ms of "go" for this visit. */
  goAt: number;
  /** "search" asked every source; "refresh" re-asked only the ones a cached entry had failing. */
  kind: "search" | "refresh" | (string & {});
  events: TraceEvent[];
  /** Events dropped past `MAX_EVENTS_PER_VISIT`, counted so the cut is visible. */
  truncated?: number;
  /**
   * The Firebase uid of the signed-in caller who made this visit — opaque, not an email. It is what
   * `traceAppend` checks: only the caller whose visit it is may add to it.
   */
  uid?: string;
}

/**
 * Ceilings, so the array can never push a search document toward Firestore's 1 MiB limit.
 *
 * A one-round search is about 11 source events, up to ~30 engine events and 11 page events: 50-odd.
 * A cse search runs up to `CSE_MAX_ROUNDS` rounds, so a few hundred at most. 400 is well above both
 * and, at roughly 200 bytes an event, 80 KB. Past it the first 400 are kept and the rest counted in
 * `truncated`, which the narrative reports. Visits are capped at 20, oldest dropped first except
 * the first, which is kept so a revisit can always say how the search began.
 */
export const MAX_EVENTS_PER_VISIT = 400;
export const MAX_VISITS = 20;

export function capVisit(v: TraceVisit): TraceVisit {
  if (v.events.length <= MAX_EVENTS_PER_VISIT) return v;
  return { ...v, events: v.events.slice(0, MAX_EVENTS_PER_VISIT), truncated: (v.truncated ?? 0) + v.events.length - MAX_EVENTS_PER_VISIT };
}

/** Earlier visits plus this one, capped. Earlier visits arrive from a document and are not trusted to be an array. */
export function appendVisit(prev: unknown, visit: TraceVisit): TraceVisit[] {
  const list = Array.isArray(prev) ? (prev as TraceVisit[]) : [];
  const all = [...list, capVisit(visit)];
  if (all.length <= MAX_VISITS) return all;
  return [all[0], ...all.slice(all.length - (MAX_VISITS - 1))];
}

/**
 * The code a failure carried, when its message names one: "Serper 403: …" → "403", an onebrowser
 * refusal → its §3 code. Null when the message names none, which the narrative says rather than
 * inventing one.
 */
export function failureCode(status: string): string | null {
  const http = /\b([1-5]\d\d)\b/.exec(status);
  if (http) return http[1];
  const code = /\b(timeout|rate_limited|auth_required|blocked|captcha|upstream|bad_request|quota)\b/.exec(status);
  return code ? code[1] : null;
}

/**
 * The code a thrown error carries in its structure, read before any message is parsed.
 *
 * Measured on 2026-10-05's first diagnosed search: GDELT failed as "fetch failed" with nothing in
 * the message, while `cause.code` said `UND_ERR_CONNECT_TIMEOUT`; ia_scholar failed with the code
 * `parse_failed` inside an `OnebrowserError` and the trace said "no code given". The structure had
 * the answer both times. So this walks the error and its causes (three deep) and maps:
 *
 * - an `OnebrowserError`'s own §3 code, as it stands (`parse_failed`, `rate_limited`, …);
 * - undici's and Node's network causes to `connect_timeout`, `timeout`, `dns`, `reset`, `refused`;
 * - an abort or `AbortSignal.timeout` to `aborted`;
 * - then, only if none of that is there, an HTTP status in the message (`failureCode`).
 *
 * Null when nothing is known, and the narrative then says "no code given" — rare now, and true.
 */
const NETWORK_CODES: Record<string, string> = {
  UND_ERR_CONNECT_TIMEOUT: "connect_timeout",
  ETIMEDOUT: "connect_timeout",
  UND_ERR_HEADERS_TIMEOUT: "timeout",
  UND_ERR_BODY_TIMEOUT: "timeout",
  ENOTFOUND: "dns",
  EAI_AGAIN: "dns",
  ECONNRESET: "reset",
  EPIPE: "reset",
  UND_ERR_SOCKET: "reset",
  UND_ERR_CLOSED: "reset",
  ECONNREFUSED: "refused",
  ABORT_ERR: "aborted",
  UND_ERR_ABORTED: "aborted",
};

export function errorCode(e: unknown): string | null {
  let cur: unknown = e;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const x = cur as { name?: unknown; code?: unknown; cause?: unknown };
    if (x.name === "OnebrowserError" && typeof x.code === "string" && x.code) return x.code;
    if (typeof x.code === "string" && NETWORK_CODES[x.code]) return NETWORK_CODES[x.code];
    if (x.name === "AbortError" || x.name === "TimeoutError") return "aborted";
    cur = x.cause;
  }
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return failureCode(msg);
}

/** What one source did in one round, as `runSources` records it. */
export interface SourceRun {
  startedAt: number;
  endedAt: number;
  /** Rows the source's branch produced, before the caption and term gates. Null if it never got that far. */
  returned: number | null;
  /** Rows after the gates. */
  kept: number | null;
  /** Set when the branch chose not to ask, with the reason in words. */
  notAsked?: string;
  /** The structured code of the error that failed it (`errorCode`), when it failed. */
  code?: string | null;
}

export interface RoundInput {
  round: number | undefined;
  sources: readonly string[];
  runs: Record<string, SourceRun | undefined>;
  status: Record<string, string | undefined>;
  askedAs: Record<string, { engine: string; q: string }[] | undefined>;
  /** The §3 code that sent a source from the mini to Serper. */
  onebrowserFallbacks: Record<string, string>;
  /** Sources whose mini call answered ok with nothing in it. */
  onebrowserEmpty: Record<string, boolean>;
  /** Per-engine statuses the video source keeps beside its own (`videoYoutube`, `videoVimeo`). */
  engineStatus: Record<string, string | undefined>;
  exaCost: number;
  /** The mini's full refusal behind each fallback, for the engine event's reason. */
  onebrowserRefusals?: Record<string, string>;
  /** Cadence waits taken or declined in this round (`onCadence`). */
  waits?: Array<{ source: string; engine: string; startedAt: number; ms: number; outcome: string; hintSec: number; reason?: string }>;
}

const MINI_ENGINES = new Set(["onebrowser", "ia_scholar", "tapesearch", "quodb"]);

/** One round of the fan-out as events: one per source, and one per engine it asked. */
export function fanoutEvents(goAt: number, r: RoundInput): TraceEvent[] {
  const out: TraceEvent[] = [];
  const round = r.round === undefined ? {} : { round: r.round };
  // A wait for the mini's slot, or a hint not waited for, is its own event beside the source's.
  for (const w of r.waits ?? []) {
    out.push({
      stage: "fanout.wait",
      source: w.source,
      engine: w.engine,
      t: Math.max(0, w.startedAt - goAt),
      ms: w.ms,
      outcome: w.outcome,
      status: "rate_limited",
      reason: w.reason ? `slot in ${w.hintSec} s; ${w.reason}` : `slot in ${w.hintSec} s`,
      ...round,
    });
  }
  for (const src of r.sources) {
    const run = r.runs[src];
    const t = run ? Math.max(0, run.startedAt - goAt) : 0;
    const ms = run ? Math.max(0, run.endedAt - run.startedAt) : undefined;
    const status = r.status[src] ?? "";
    const timing = ms === undefined ? { t } : { t, ms };
    if (run?.notAsked) {
      out.push({ stage: "fanout", source: src, ...timing, outcome: "not-asked", reason: run.notAsked, ...round });
      continue;
    }
    if (status === "unavailable" && !(r.askedAs[src]?.length)) {
      out.push({ stage: "fanout", source: src, ...timing, outcome: "not-asked", reason: "unavailable", ...round });
      continue;
    }
    // No question recorded and nothing returned: the branch left without asking and without
    // saying why. `askedAs` is written at the moment of asking, so this is "not asked", and the
    // reason says the reason is missing — it must never read as "asked and got nothing".
    if (!status.startsWith("error") && !(r.askedAs[src]?.length) && !(run?.returned)) {
      out.push({ stage: "fanout", source: src, ...timing, outcome: "not-asked", reason: "returned without asking, and without recording why", ...round });
      continue;
    }
    if (status.startsWith("error")) {
      const code = run?.code ?? failureCode(status);
      out.push({
        stage: "fanout",
        source: src,
        ...timing,
        outcome: "failed",
        reason: status.replace(/^error:\s*/, "").slice(0, 160),
        ...(code ? { status: code } : {}),
        ...round,
      });
    } else {
      const returned = run?.returned ?? 0;
      out.push({
        stage: "fanout",
        source: src,
        ...timing,
        outcome: returned === 0 ? "empty" : "ok",
        returned,
        kept: run?.kept ?? 0,
        ...(src === "exa" && r.exaCost > 0 ? { costDollars: r.exaCost } : {}),
        ...round,
      });
    }
    for (const e of r.askedAs[src] ?? []) {
      const fellBack = MINI_ENGINES.has(e.engine) && r.onebrowserFallbacks[src];
      const engineStatus = engineStatusFor(src, e.engine, r.engineStatus);
      out.push({
        stage: "fanout.engine",
        source: src,
        engine: e.engine,
        askedAs: e.q,
        t,
        outcome: fellBack ? "failed" : engineStatus ? "failed" : MINI_ENGINES.has(e.engine) && r.onebrowserEmpty[src] ? "empty" : "asked",
        ...(fellBack ? { status: r.onebrowserFallbacks[src], reason: `${r.onebrowserRefusals?.[src] ?? "the mini refused"}; Serper answered instead`.slice(0, 240) } : {}),
        ...(engineStatus && !fellBack ? { status: engineStatus } : {}),
        ...round,
      });
    }
  }
  return out;
}

function engineStatusFor(src: string, engine: string, s: Record<string, string | undefined>): string | null {
  if (src !== "video") return null;
  const v = engine === "youtube" ? s.videoYoutube : engine === "vimeo" ? s.videoVimeo : undefined;
  return v && v !== "ok" ? v : null;
}

/** Per source, how many results the page's list holds that this source returned. */
export function pageEvents(goAt: number, at: number, sources: readonly string[], results: { sources: string[] }[]): TraceEvent[] {
  return sources.map((src) => ({
    stage: "page",
    source: src,
    t: Math.max(0, at - goAt),
    outcome: "shown",
    shown: results.filter((r) => r.sources.includes(src)).length,
  }));
}

/**
 * Stages that run after the search — grading, round 2, the duo request — write their events to
 * `traceStages`, not into `traces`.
 *
 * **Appended with `arrayUnion`, never read-modified-written.** Grade, round 2 and a partial refresh
 * can land on one entry within seconds of each other, and a read-modify-write of one shared array
 * would let the slower writer erase the faster one's events. Each event carries the `goAt` of the
 * visit it belongs to (`visit`), and the renderer files it there. The search's own write uses
 * `mergeFields`, which never names this field, so a refresh cannot clobber it either.
 *
 * Capped at 600: once the stored array is that long, further stage events are not written and the
 * log says so. A search that is graded once per visit for its twenty visits uses about forty.
 */
export const MAX_STAGE_EVENTS = 600;

/** The `goAt` of a search entry's latest visit, or null when it has none. */
export function latestGoAt(traces: unknown): number | null {
  if (!Array.isArray(traces) || traces.length === 0) return null;
  const last = traces[traces.length - 1] as { goAt?: unknown };
  return typeof last?.goAt === "number" ? last.goAt : null;
}

/**
 * A stage event filed under the entry's latest visit and timed from its "go". Null when the entry
 * has no trace to file it under (it predates the trace), or the stage array is full.
 */
export function stageEvent(doc: { traces?: unknown; traceStages?: unknown }, startedAt: number, endedAt: number, e: Omit<TraceEvent, "t" | "ms" | "visit">): TraceEvent | null {
  const visit = latestGoAt(doc.traces);
  if (visit === null) return null;
  if (Array.isArray(doc.traceStages) && doc.traceStages.length >= MAX_STAGE_EVENTS) {
    console.warn(`trace: ${MAX_STAGE_EVENTS} stage events already stored; ${e.stage} not recorded`);
    return null;
  }
  return { ...e, visit, t: Math.max(0, startedAt - visit), ms: Math.max(0, endedAt - startedAt) };
}

/**
 * Events the browser sent with the search request, reduced to the event shape and nothing else.
 *
 * The page is ours and signed in, but what it sends is still input: every field is type-checked and
 * length-capped, anything not in the shape is dropped, at most `MAX_CLIENT_EVENTS` are kept, and the
 * stage must be on the caller's closed list. Nothing here can carry an address book: the strings are
 * capped short and the privacy scan covers the fixtures that pin the shape.
 */
export const MAX_CLIENT_EVENTS = 200;

const STR_FIELDS: Record<string, number> = { source: 40, engine: 40, askedAs: 300, reason: 200, status: 40 };
const NUM_FIELDS = ["t", "ms", "returned", "kept", "shown", "costDollars", "calls", "round"] as const;

/** The page's steps before the search: the only stages the search request may carry. */
export const BEFORE_STAGES: ReadonlySet<string> = new Set(["columns", "picker", "ambiguity", "derive"]);

/**
 * Lenient where `planAppend` is strict, on purpose: these ride on the search request, and a
 * malformed trace must cost the trace, never the search. An event off the closed list, or out of
 * shape, is dropped; the rest are kept.
 */
export function sanitizeClientEvents(raw: unknown, allowed: ReadonlySet<string>): TraceEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: TraceEvent[] = [];
  for (const x of raw.slice(0, MAX_CLIENT_EVENTS)) {
    if (!x || typeof x !== "object") continue;
    const r = x as Record<string, unknown>;
    if (typeof r.stage !== "string" || !allowed.has(r.stage)) continue;
    if (typeof r.outcome !== "string" || !/^[a-z][a-z0-9._-]{0,39}$/.test(r.outcome)) continue;
    const e: TraceEvent = { stage: r.stage, outcome: r.outcome, t: 0, from: "browser" };
    for (const k of NUM_FIELDS) {
      const v = r[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e12) (e as unknown as Record<string, number>)[k] = v;
    }
    for (const [k, cap] of Object.entries(STR_FIELDS)) {
      const v = r[k];
      if (typeof v === "string" && v.length > 0) (e as unknown as Record<string, string>)[k] = v.slice(0, cap);
    }
    out.push(e);
  }
  return out;
}

// ---------- the page's appends after the search ----------

/**
 * What `traceAppend` accepts, decided here so it can be tested without Firestore.
 *
 * The first callable that lets a page write into a search document, so its input is held to a
 * **schema, not an open union**: the open-union rule is for reading upstream values, never for
 * accepting client input. Concretely —
 *
 * 1. **Ownership.** The entry's latest visit must have been made by this caller (`uid`). An entry
 *    from before the trace, or a visit made by someone else, is refused: `permission-denied`.
 * 2. **Schema.** `stage` from `APPEND_STAGES`, a closed list the server owns; `outcome` a short
 *    token; every string field typed and within its bound; every number finite and non-negative; any
 *    field outside the shape, or any value outside its bound, refuses the whole batch:
 *    `invalid-argument`. Nothing is silently trimmed into acceptability.
 * 3. **Caps.** At most `MAX_APPEND_BATCH` events a call; and the entry's `MAX_STAGE_EVENTS`, which a
 *    batch is cut to fit — the cut is the only trimming, and it is reported in the result.
 * 4. **Idempotence.** Each call carries a `batchId`. One already recorded on the entry is a
 *    duplicate and appends nothing; and since the events are deterministic and stamped with the same
 *    visit, a replay that races the first write is collapsed by `arrayUnion` on equal objects.
 */
export const APPEND_STAGES: ReadonlySet<string> = new Set(["measure", "enrich", "duo.status", "duo.retry"]);
export const MAX_APPEND_BATCH = 100;
const APPEND_STR: Record<string, number> = { askedAs: 2048, reason: 200, status: 40, source: 40, engine: 40 };
const APPEND_NUM = new Set(["t", "ms", "returned", "kept", "shown", "costDollars", "calls", "round"]);

export type AppendPlan =
  | { kind: "reject"; code: "permission-denied" | "invalid-argument"; message: string }
  | { kind: "duplicate" }
  | { kind: "append"; events: TraceEvent[]; dropped: number };

export function planAppend(input: {
  uid: string | undefined;
  doc: { traces?: unknown; traceStages?: unknown; traceBatches?: unknown };
  batchId: unknown;
  events: unknown;
}): AppendPlan {
  const reject = (code: "permission-denied" | "invalid-argument", message: string): AppendPlan => ({ kind: "reject", code, message });
  if (!input.uid) return reject("permission-denied", "signed-in callers only");
  const visits = Array.isArray(input.doc.traces) ? (input.doc.traces as TraceVisit[]) : [];
  const last = visits[visits.length - 1];
  if (!last || typeof last.goAt !== "number") return reject("permission-denied", "this search has no trace to add to");
  if (last.uid !== input.uid) return reject("permission-denied", "this search's latest visit is not this caller's");
  if (typeof input.batchId !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(input.batchId)) return reject("invalid-argument", "batchId required");
  if (!Array.isArray(input.events) || input.events.length === 0) return reject("invalid-argument", "events required");
  if (input.events.length > MAX_APPEND_BATCH) return reject("invalid-argument", `at most ${MAX_APPEND_BATCH} events a call`);
  const seenBatches = Array.isArray(input.doc.traceBatches) ? (input.doc.traceBatches as unknown[]) : [];
  if (seenBatches.includes(input.batchId)) return { kind: "duplicate" };

  const events: TraceEvent[] = [];
  for (const [i, raw] of input.events.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("invalid-argument", `event ${i}: not an object`);
    const r = raw as Record<string, unknown>;
    if (typeof r.stage !== "string" || !APPEND_STAGES.has(r.stage)) return reject("invalid-argument", `event ${i}: stage not accepted`);
    if (typeof r.outcome !== "string" || !/^[a-z][a-z0-9._-]{0,39}$/.test(r.outcome)) return reject("invalid-argument", `event ${i}: outcome`);
    const e: TraceEvent = { stage: r.stage, outcome: r.outcome, t: 0, from: "browser", visit: last.goAt };
    for (const [k, v] of Object.entries(r)) {
      if (k === "stage" || k === "outcome" || k === "from") continue;
      if (APPEND_NUM.has(k)) {
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v >= 1e12) return reject("invalid-argument", `event ${i}: ${k}`);
        (e as unknown as Record<string, number>)[k] = v;
      } else if (k in APPEND_STR) {
        if (typeof v !== "string" || v.length === 0 || v.length > APPEND_STR[k]) return reject("invalid-argument", `event ${i}: ${k}`);
        (e as unknown as Record<string, string>)[k] = v;
      } else {
        return reject("invalid-argument", `event ${i}: field ${k} is not part of a trace event`);
      }
    }
    events.push(e);
  }
  const room = Math.max(0, MAX_STAGE_EVENTS - (Array.isArray(input.doc.traceStages) ? input.doc.traceStages.length : 0));
  return { kind: "append", events: events.slice(0, room), dropped: Math.max(0, events.length - room) };
}

/**
 * The search's one read of the mini's health, as an event: which engines the mini's own probe has
 * broken (and so were not asked), or that the read failed — in which case every engine was asked
 * as before, and the trace says so rather than skipping anything silently.
 */
export function healthEvent(
  goAt: number,
  h: { ok: true; engines: Record<string, { brokenSince: { at: string; reason: string } | null }>; startedAt: number; ms: number } | { ok: false; code: string; message: string; startedAt: number; ms: number },
  /** Whether an engine's broken record was fresh enough to skip it (`brokenIsFresh`). */
  fresh: (id: string) => boolean = () => true
): TraceEvent {
  const base = { stage: "health", t: Math.max(0, h.startedAt - goAt), ms: h.ms };
  if (!h.ok) return { ...base, outcome: "failed", status: h.code, reason: `${h.message}; every engine was asked as usual` };
  const all = Object.entries(h.engines).filter(([, e]) => e.brokenSince);
  const skipped = all.filter(([id]) => fresh(id)).map(([id, e]) => `${id} since ${e.brokenSince!.at.slice(0, 10)}`);
  const stale = all.filter(([id]) => !fresh(id)).map(([id, e]) => `${id} since ${e.brokenSince!.at.slice(0, 10)}`);
  const parts = [skipped.length ? `broken, so not asked: ${skipped.join(", ")}` : "", stale.length ? `broken on evidence over 24 h old, so asked anyway: ${stale.join(", ")}` : ""].filter(Boolean);
  return { ...base, outcome: "ok", returned: Object.keys(h.engines).length, kept: skipped.length, ...(parts.length ? { reason: parts.join("; ") } : {}) };
}
