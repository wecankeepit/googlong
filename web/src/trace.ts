import { SOURCE_LABELS } from "./types.ts";

/**
 * "How this search went", rendered from the events the search stored (`functions/src/trace.ts`).
 *
 * **Store events, render prose.** Nothing here is ever written back: the narrative is a pure
 * function of the events, so a search from last month renders with this week's wording, and two
 * searches can be compared by their events rather than by their prose.
 *
 * One rendering, two outputs: the panel shows exactly the string `narrate` returns, and the copy
 * button copies that same string. A copy that differed from what is on screen would be a second
 * account of the search, and the reader could not tell which one was true.
 */

export interface TraceEvent {
  stage: string;
  source?: string;
  engine?: string;
  askedAs?: string;
  t: number;
  ms?: number;
  outcome: string;
  returned?: number;
  kept?: number;
  shown?: number;
  costDollars?: number;
  reason?: string;
  status?: string;
  round?: number;
  /** Calls one stage made — grading is several shards in one stage. */
  calls?: number;
  /** On an event from a stage after the search: the `goAt` of the visit it belongs to. */
  visit?: number;
  /** "browser" when the page observed it; its `t` is from the page's own "go". */
  from?: string;
}

export interface TraceVisit {
  goAt: number;
  kind: string;
  events: TraceEvent[];
  truncated?: number;
}

const LABEL = new Map<string, string>(SOURCE_LABELS.map((s) => [s.value, s.label]));
const label = (src: string) => LABEL.get(src) ?? src;

/** The stages this renderer knows. Anything else is printed as unknown — never dropped, never guessed. */
const KNOWN_STAGES = new Set([
  "fanout", "fanout.engine", "fanout.wait", "page", "grade", "round2", "duo.request", "columns", "picker", "ambiguity",
  "derive", "cache", "measure", "enrich", "duo.status", "duo.retry", "health", "seat",
]);
/** Stages that are one line of their own, before the sources or after them, in the order they ran. */
const STAGE_LABEL: Record<string, string> = {
  columns: "picker",
  picker: "choice",
  ambiguity: "ambiguity",
  derive: "derive",
  cache: "cache",
  grade: "grade",
  round2: "round 2",
  "duo.request": "duo",
  measure: "measure",
  enrich: "summaries",
  "duo.status": "duo",
  "duo.retry": "duo",
  health: "health",
  seat: "seat",
};
/**
 * The stages after the sources, in a fixed order rather than by time: some are timed by the server
 * from its "go" and some by the page from its own, and sorting across two clocks would invent an
 * order. Within a stage, events keep their own order.
 */
const LATER_ORDER = ["duo.request", "measure", "enrich", "grade", "round2", "duo.status", "duo.retry", "seat"];
/** Stages with one event per call, said as one line of counts rather than a line per call. */
const AGGREGATED = new Set(["measure", "enrich", "duo.status", "seat"]);
/** At most this many failed calls are named under an aggregated line; the rest are counted. */
const FAILURES_NAMED = 5;

function tally(list: string[]): string {
  const n = new Map<string, number>();
  for (const x of list) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].map(([k, v]) => `${v} ${k}`).join(", ");
}

/** One stage's per-call events as one line, with its failures named underneath. */
function aggregateLines(stage: string, es: TraceEvent[]): string[] {
  const name = STAGE_LABEL[stage] ?? stage;
  const failed = es.filter((e) => e.outcome === "failed");
  const slowest = Math.max(0, ...es.map((e) => e.ms ?? 0));
  const slow = es.some((e) => e.ms !== undefined) ? ` · slowest ${duration(slowest)}` : "";
  const named = failed.slice(0, FAILURES_NAMED).map((e) => `      failed: ${e.askedAs ?? "(unrecorded)"}${e.reason ? ` — ${e.reason}` : ""}`);
  if (failed.length > FAILURES_NAMED) named.push(`      and ${failed.length - FAILURES_NAMED} more failed`);
  const unknown = es.filter((e) => !["ok", "none", "failed"].includes(e.outcome));
  const odd = unknown.length ? `; outcome ${tally(unknown.map((e) => quoted(e.outcome)))}` : "";
  if (stage === "measure") {
    const ok = es.filter((e) => e.outcome === "ok");
    const none = es.filter((e) => e.outcome === "none").length;
    const how = ok.length ? ` (${tally(ok.map((e) => e.reason ?? "source unrecorded"))})` : "";
    return [`  ${name} — ${es.length} page${es.length === 1 ? "" : "s"} read for length: ${ok.length} measured${how}, ${none} gave no text, ${failed.length} failed${odd}${slow}`, ...named];
  }
  if (stage === "enrich") {
    const ok = es.filter((e) => e.outcome === "ok").length;
    const cost = es.reduce((a, e) => a + (e.costDollars ?? 0), 0);
    const paid = es.reduce((a, e) => a + (typeof e.costDollars === "number" ? (e.calls ?? 1) : 0), 0);
    const price = paid ? ` · $${cost.toFixed(4)} across ${calls(paid)}` : "";
    return [`  ${name} — ${es.length} asked: ${ok} written, ${failed.length} failed${odd}${slow}${price}`, ...named];
  }
  // seat: one line a site, its steps in the order they happened — asked, claimed, running, then
  // finished with the run's length or failed with onebrowser's code and sentence.
  if (stage === "seat") {
    const bySite = new Map<string, TraceEvent[]>();
    for (const e of es) bySite.set(e.source ?? "?", [...(bySite.get(e.source ?? "?") ?? []), e]);
    return [...bySite].map(([site, list]) => {
      const steps = [...list].sort((a, b) => a.t - b.t).map((e) => {
        if (e.outcome === "asked") return `asked${e.reason ? ` (${e.reason})` : ""}`;
        if (e.outcome === "finished") return `finished${e.ms !== undefined ? ` after ${duration(e.ms)}` : ""}`;
        if (e.outcome === "failed") return `failed (${e.status ?? "no code given"})${e.reason ? `: ${e.reason}` : ""}`;
        if (e.outcome === "unknown") return `not known${e.reason ? `: ${e.reason}` : ""}`;
        // The turn's own steps, as onebrowser's record names them (§5.2), shown as given.
        if (["claimed", "running", "opened", "selected", "sent", "generating", "switched_off", "switched_on"].includes(e.outcome)) return e.outcome;
        return quoted(e.outcome);
      });
      return `  ${name} ${site} — ${steps.join(" → ")}`;
    });
  }
  // duo.status: the chain of statuses the poll saw, in the order it saw them, each with the code and
  // member outcomes the document carried at that step.
  const step = (e: TraceEvent) => {
    const said = [e.status, e.reason].filter(Boolean).join("; ");
    return said ? `${e.outcome} (${said})` : e.outcome;
  };
  return [`  ${name} — status ${es.map(step).join(" → ")}`];
}
/** The page's own steps before any source is asked. They print above the sources. */
const BEFORE = new Set(["columns", "picker", "ambiguity", "derive"]);

function calls(n: number | undefined): string {
  const k = n ?? 0;
  return `${k} call${k === 1 ? "" : "s"}`;
}

/** One line for a stage after the search. Every outcome it does not know is quoted, not mapped. */
function stageLine(e: TraceEvent): string {
  const name = STAGE_LABEL[e.stage] ?? e.stage;
  const time = e.ms !== undefined ? ` · ${duration(e.ms)}` : "";
  const cost = e.costDollars !== undefined ? ` · $${e.costDollars.toFixed(4)}` : "";
  if (e.outcome === "failed") {
    return `  ${name} — failed${e.status ? ` (${/^\d{3}$/.test(e.status) ? `HTTP ${e.status}` : e.status})` : " (no code given)"}${e.reason ? `: ${e.reason}` : ""}${time}`;
  }
  if (e.stage === "columns") {
    const offered = `offered ${e.returned ?? 0} quer${e.returned === 1 ? "y" : "ies"} and ${e.kept ?? 0} brief${e.kept === 1 ? "" : "s"}`;
    if (e.outcome === "ok") return `  ${name} — ${offered}${time}${cost}`;
    if (e.outcome === "cached") return `  ${name} — ${offered}, from its cache${time}`;
  }
  if (e.stage === "picker" && e.outcome === "chose") {
    return `  ${name} — ran ${e.askedAs !== undefined ? quoted(e.askedAs) : "(unrecorded)"}${e.reason ? ` (${e.reason})` : ""}${e.ms !== undefined ? `, ${duration(e.ms)} after the picker opened` : ""}`;
  }
  if (e.stage === "ambiguity") {
    if (e.outcome === "clear") return `  ${name} — one reading; nothing to choose${time}${cost}`;
    if (e.outcome === "ambiguous") return `  ${name} — ${e.returned ?? 0} readings offered${time}${cost}`;
  }
  if (e.stage === "derive") {
    if (e.outcome === "derived") return `  ${name} — searched the derived form ${e.askedAs !== undefined ? quoted(e.askedAs) : "(unrecorded)"}${e.reason ? ` (${e.reason})` : ""}${time}${cost}`;
    if (e.outcome === "unchanged") return `  ${name} — kept the words as typed${e.reason ? ` (${e.reason})` : ""}${time}`;
  }
  if (e.stage === "health") {
    // Events written before 2026-11-17 say only "broken: …", and every engine in them was skipped.
    if (e.outcome === "ok" && e.reason?.startsWith("broken: ")) return `  ${name} — the mini's own probe reports ${e.reason}; those engines were not asked${time}`;
    if (e.outcome === "ok" && e.reason) return `  ${name} — the mini's own probe reports ${e.reason}${time}`;
    if (e.outcome === "ok") return `  ${name} — the mini reported ${e.returned ?? 0} engines, none broken${time}`;
  }
  if (e.stage === "cache" && e.outcome === "hit") return `  ${name} — served from the cache; no source was asked${time}`;
  if (e.stage === "grade") {
    if (e.outcome === "ok") return `  ${name} — graded ${e.returned ?? 0} results, ${e.kept ?? 0} grades back, in ${calls(e.calls)}${time}${cost}`;
    if (e.outcome === "cached") return `  ${name} — every result already had a grade; no call made${time}`;
    if (e.outcome === "empty") return `  ${name} — no results to grade`;
  }
  if (e.stage === "round2") {
    if (e.outcome === "ok") return `  ${name} — re-graded ${e.returned ?? 0} cards, ${e.kept ?? 0} verdicts back, in ${calls(e.calls)}${e.reason ? `; ${e.reason}` : ""}${time}${cost}`;
    if (e.outcome === "cached") return `  ${name} — ${e.kept ?? 0} verdicts reused from an earlier round 2 over the same cards; no call made`;
  }
  if (e.stage === "duo.retry") {
    if (e.outcome === "requested") return `  ${name} — retry requested`;
    if (e.outcome === "refused") return `  ${name} — retry refused${e.reason ? `: ${e.reason}` : ""}`;
  }
  if (e.stage === "duo.request") {
    if (e.outcome === "created") return `  ${name} — a panel request was written for this question`;
    if (e.outcome === "existing") return `  ${name} — this question already had a panel request; it was reused, not sent again`;
    if (e.outcome === "off") return `  ${name} — off: no panel request is made`;
  }
  return `  ${name} — outcome ${quoted(e.outcome)}${e.reason ? `: ${e.reason}` : ""}`;
}

/** A clock time that reads the same on every machine: UTC, to the second. */
export function when(epochMs: number): string {
  return `${new Date(epochMs).toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function duration(ms: number | undefined): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

const quoted = (s: string) => `“${s}”`;

/**
 * One source's line for one round.
 *
 * The three outcomes are rendered three different ways and must stay so: **asked and got
 * nothing**, **not asked, and why**, **failed, with the code**. And an asked source that returned
 * anything prints all three counts — returned, kept by the gates, shown — because the gap between
 * the first two is where silent filters have hidden.
 */
function sourceSegment(e: TraceEvent, engines: TraceEvent[], shown: number | null): string {
  const asked = engines.map((g) => {
    const how = `${g.askedAs !== undefined ? quoted(g.askedAs) : "(no question recorded)"} via ${g.engine ?? "?"}`;
    if (g.outcome === "failed") return `${how}, refused${g.status ? `: ${g.status}` : ""}`;
    if (g.outcome === "empty") return `${how}, which answered with nothing`;
    if (g.outcome !== "asked") return `${how} (outcome ${quoted(g.outcome)})`;
    return how;
  });
  const askedText = asked.length ? `asked ${asked.join("; then ")}` : "asked";
  const time = e.ms !== undefined ? ` · ${duration(e.ms)}` : "";
  const cost = e.costDollars !== undefined ? ` · $${e.costDollars.toFixed(4)}` : "";
  switch (e.outcome) {
    case "not-asked":
      return `not asked: ${e.reason ?? "no reason recorded"}`;
    case "failed":
      return `${asked.length ? `${askedText}; ` : ""}failed${e.status ? ` (${/^\d{3}$/.test(e.status) ? `HTTP ${e.status}` : e.status})` : " (no code given)"}${e.reason ? `: ${e.reason}` : ""}${time}`;
    case "empty":
      return `${askedText} · returned nothing${time}${cost}`;
    case "ok":
      return `${askedText} · returned ${e.returned ?? 0}, ${e.kept ?? 0} kept by the gates${shown === null ? "" : `, ${shown} shown`}${time}${cost}`;
    default:
      return `outcome ${quoted(e.outcome)}${e.reason ? `: ${e.reason}` : ""}`;
  }
}

function renderVisit(v: TraceVisit): string[] {
  const lines: string[] = [];
  lines.push(
    v.kind === "search"
      ? `Searched ${when(v.goAt)}.`
      : v.kind === "refresh"
        ? `Refreshed ${when(v.goAt)}: only the sources the cache entry had failing were asked again.`
        : v.kind === "cache"
          ? `Opened ${when(v.goAt)}, from the cache: no source was asked.`
          : `${quoted(v.kind)} visit ${when(v.goAt)}.`
  );

  const order: string[] = [];
  const bySource = new Map<string, { fanout: TraceEvent[]; engines: TraceEvent[]; waits: TraceEvent[]; shown: number | null }>();
  const slot = (src: string) => {
    if (!bySource.has(src)) {
      bySource.set(src, { fanout: [], engines: [], waits: [], shown: null });
      order.push(src);
    }
    return bySource.get(src)!;
  };
  const unknown: TraceEvent[] = [];
  const later: TraceEvent[] = [];
  const before: TraceEvent[] = [];
  for (const e of v.events) {
    if (BEFORE.has(e.stage)) {
      before.push(e);
      continue;
    }
    // A cache visit's own header already says it was served from the cache.
    if (e.stage === "cache" && v.kind === "cache") continue;
    if (STAGE_LABEL[e.stage]) {
      later.push(e);
      continue;
    }
    if (!KNOWN_STAGES.has(e.stage)) {
      unknown.push(e);
      continue;
    }
    const s = slot(e.source ?? "(no source)");
    if (e.stage === "fanout") s.fanout.push(e);
    else if (e.stage === "fanout.engine") s.engines.push(e);
    else if (e.stage === "fanout.wait") s.waits.push(e);
    else if (e.stage === "page") s.shown = (s.shown ?? 0) + (e.shown ?? 0);
  }

  for (const e of [...before].sort((a, b) => a.t - b.t)) lines.push(stageLine(e));
  // The mini's health was read before any source asked it, so it prints above them too.
  for (const e of later.filter((x) => x.stage === "health")) lines.push(stageLine(e));

  const rounds = new Set(v.events.map((e) => e.round).filter((r) => r !== undefined));
  for (const src of order) {
    const s = bySource.get(src)!;
    // One asked round: the three counts sit together in its clause. Several rounds: the shown
    // count is the page's, not any one round's, so it closes the line.
    const oneOk = s.fanout.length === 1 && s.fanout[0].outcome === "ok";
    const segs = s.fanout.map((f) => {
      const engines = s.engines.filter((g) => g.round === f.round);
      // A wait for the mini's slot is time the source spent before its answer, so it leads the
      // clause. A hint *not* waited for needs no line of its own: the failure it led to carries the
      // slot and the reason in its message.
      const waited = s.waits
        .filter((w) => w.round === f.round && w.outcome !== "not-waited")
        .map((w) =>
          w.outcome === "waited"
            ? `waited ${duration(w.ms)} for ${w.engine ?? "the mini"}'s slot, then `
            : `slot wait ${quoted(w.outcome)}, then `
        )
        .join("");
      const seg = waited + sourceSegment(f, engines, oneOk ? s.shown ?? 0 : null);
      return rounds.size > 1 && f.round !== undefined ? `round ${f.round + 1}: ${seg}` : seg;
    });
    if (segs.length === 0) segs.push("no record of being asked");
    const anyAsked = s.fanout.some((f) => f.outcome === "ok");
    const shown = oneOk || s.shown === null ? "" : anyAsked || s.shown > 0 ? ` · ${s.shown} shown` : "";
    lines.push(`  ${label(src)} — ${segs.join("; ")}${shown}`);
  }

  for (const stage of LATER_ORDER) {
    const es = later.filter((e) => e.stage === stage);
    if (es.length === 0) continue;
    if (AGGREGATED.has(stage)) lines.push(...aggregateLines(stage, es));
    else for (const e of es) lines.push(stageLine(e));
  }

  for (const e of unknown) {
    lines.push(`  unknown stage ${quoted(e.stage)}${e.source ? ` (${label(e.source)})` : ""}: ${e.outcome}${e.reason ? ` — ${e.reason}` : ""}`);
  }

  if (v.truncated) lines.push(`  ${v.truncated} further event(s) were not kept: the trace holds 400 per visit.`);

  const priced = v.events.filter((e) => typeof e.costDollars === "number");
  const total = priced.reduce((a, e) => a + (e.costDollars ?? 0), 0);
  // A grading stage is several calls under one price, so calls are counted, not events.
  const pricedCalls = priced.reduce((a, e) => a + (e.calls ?? 1), 0);
  const unpriced = v.events.filter((e) => e.stage === "fanout.engine" && e.source !== "exa").length;
  if (v.kind === "cache" && !priced.length && !unpriced) return lines;
  lines.push(
    priced.length
      ? `  Priced: $${total.toFixed(4)} across ${pricedCalls} call${pricedCalls === 1 ? "" : "s"}${unpriced ? `; ${unpriced} other call${unpriced === 1 ? " reports" : "s report"} no price` : ""}.`
      : unpriced
        ? `  No call on this visit reported a price; ${unpriced} call${unpriced === 1 ? " was" : "s were"} made.`
        : `  No call on this visit reported a price.`
  );
  return lines;
}

/**
 * The whole narrative. A cached search says so first — what the reader is looking at was not
 * produced now — and then shows how it went when it was written, never that trace alone as if it
 * had just happened.
 */
export function narrate(traces: TraceVisit[] | undefined, opts: { cached: boolean; stages?: TraceEvent[] }): string {
  const visits = fileStages(Array.isArray(traces) ? traces : [], Array.isArray(opts.stages) ? opts.stages : []);
  if (visits.length === 0) {
    return "How this search went was not recorded: it ran before the trace existed. Searching again will record it.";
  }
  const lines: string[] = [];
  if (opts.cached) {
    // "Written" is the latest visit that asked anything; a cache visit wrote nothing but its own line.
    const writer = [...visits].reverse().find((v) => v.kind !== "cache");
    lines.push(
      writer
        ? `Served from the cache written ${when(writer.goAt)}; no source was asked on this visit. How it went when it was written:`
        : "Served from the cache; no source was asked on this visit. How the search that wrote it went was not recorded: it ran before the trace existed."
    );
    lines.push("");
  }
  visits.forEach((v, i) => {
    if (i > 0) lines.push("");
    lines.push(...renderVisit(v));
  });
  return lines.join("\n");
}

/**
 * Stage events written after the search (grading, round 2, the duo request) are stored apart from
 * the visits and carry the `goAt` of the visit they belong to. They are filed there for rendering;
 * one whose visit is not among these — written by a visit the cap has since dropped — goes under
 * the latest visit rather than disappearing. The same event arriving twice (from the entry and
 * from the page's own call) is shown once.
 */
export function fileStages(visits: TraceVisit[], stages: TraceEvent[]): TraceVisit[] {
  if (stages.length === 0 || visits.length === 0) return visits;
  const seen = new Set<string>();
  const unique = stages.filter((e) => {
    const k = JSON.stringify(e);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const goAts = new Set(visits.map((v) => v.goAt));
  const last = visits[visits.length - 1].goAt;
  return visits.map((v) => ({
    ...v,
    events: [...v.events, ...unique.filter((e) => (e.visit !== undefined && goAts.has(e.visit) ? e.visit : last) === v.goAt)],
  }));
}
