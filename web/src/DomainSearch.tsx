/**
 * A domain search's result, for the main panel: every document of a cloned domain read by a model
 * and graded against the query (functions/src/noragsearch.ts, callables `domainSearchEstimate` and
 * `domainSearch`).
 *
 * The order of events is the point:
 *   1. **The estimate, first, for nothing.** `domainSearchEstimate` reads the corpus record and
 *      calls no model; its figure is the one the search is held to.
 *   2. At or under $0.50 the search runs, with that figure on screen. **Above it nothing runs until
 *      the reader presses the button that names the amount** — that press, and only that press,
 *      sends `confirmedCeilingUsd`. There is no default that confirms itself.
 *   3. Progress streams while it reads; the rows arrive ordered by the app's own two-letter rule
 *      (domainOrder.ts), in the app's card style — grade chip, "The why:", time chip — so a domain
 *      result reads like a search result.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { getFunctions, httpsCallable } from "firebase/functions";
import { auth } from "./firebase";
import { coupletLabel, majorityOf, shownRows } from "./domainOrder.ts";
import { domainHistory, type DomainHistoryEntry } from "./domainHistory.ts";
import { scopeField, scopeLabel } from "./domainMap.ts";
import { scopeKey, type Scope } from "./scope.ts";
import { allowanceBack, readerSentence } from "./domainTimes.ts";

// ---- the wire, mirrored from functions/src/noragsearch.ts ----

export interface DomainSearchRequest {
  domain: string;
  query: string;
  language?: string;
  confirmedCeilingUsd?: number;
  wpm?: number;
  /** The selected branches (PLAN, "The domain map"); absent is the whole corpus. */
  scope?: Scope;
  /** The reader the estimate named: the search runs with that one or not at all. */
  reader?: ReaderKind;
}

export type ReaderKind = "decision" | "grader";

export interface DomainRow {
  id: string;
  url: string;
  title: string;
  grade: "A" | "B" | "C" | "D" | "F";
  why: string;
  /** The page's own passage that bears most on the question, word for word (the decision reader). */
  quote?: string;
  grade2?: "A" | "B" | "C" | "D" | "F";
  why2?: string;
  words: number;
  minutes: number;
}

export interface DomainSearchChunk {
  reader?: ReaderKind;
  step?: "judging" | "second" | "evidence" | "done";
  of?: number;
  done?: number;
  phase: "reading" | "grading" | "done";
  docs: number;
  read: number;
  graded: number;
  binders: number;
  bindersDone: number;
  costUsd: number;
  tokens: number;
  concurrency: number;
  rateLimited: number;
  domain: string;
  estimateUsd: number;
  scope?: Scope;
}

export interface DomainSearchResponse {
  /** Absent on answers kept from before 2026-12-25: the grader's. */
  reader?: ReaderKind;
  decision?: {
    second: { model: string; pool: number; judged: number; changed: number };
    evidence: { asked: number; found: number };
    resetsAt: string | null;
    listUsd: number;
  };
  domain: string;
  version: number;
  query: string;
  language: string;
  model: string;
  rubric: string;
  interpretation: string;
  rows: DomainRow[];
  rowsTruncated: boolean;
  round2: { pool: number; graded: number; costUsd: number } | null;
  spread: Record<string, number>;
  docs: number;
  ungraded: { count: number; byReason: Record<string, number>; rows: { id: string; url: string; title: string; reason: string }[] };
  readInPart: number;
  docWords: number;
  stopped: "ceiling" | "deadline" | "allowance" | "closed" | null;
  estimateUsd: number;
  ceilingUsd: number;
  costUsd: number;
  cached: boolean;
  completedAt: number;
  /**
   * The scope the read used (normalised; no prefixes is the whole corpus), the documents in it, the
   * corpus's own size, and a sentence when the scope held nothing (then nothing was spent). Since
   * scopes, `docs` is what was read — the scope's share — and `corpusDocs` the corpus. Optional so an
   * answer from before the change still reads.
   */
  scope?: Scope;
  docsInScope?: number;
  corpusDocs?: number;
  scopeEmpty?: string | null;
}

export interface DomainSearchEstimate {
  reader?: ReaderKind;
  plan?: string | null;
  instead?: { why: string; resetsAt: string | null; leftUsd?: number; wouldTakeUsd?: number } | null;
  domain: string;
  version: number;
  docs: number;
  tokensEst: number;
  estimateUsd: number;
  ceilingUsd: number;
  needsConfirm: boolean;
  cached: boolean;
  refusal: string | null;
  /** As on the response: `docs` and `tokensEst` describe what would be read. */
  scope?: Scope;
  docsInScope?: number;
  corpusDocs?: number;
  scopeEmpty?: string | null;
}

const functions = getFunctions(auth.app, "us-central1");
const estimateFn = httpsCallable<{ domain: string; query: string; language?: string; scope?: Scope }, DomainSearchEstimate>(
  functions,
  "domainSearchEstimate"
);
const domainSearchFn = httpsCallable<DomainSearchRequest, DomainSearchResponse, DomainSearchChunk>(
  functions,
  "domainSearch",
  // The callable may run for up to an hour on a large corpus; the SDK's default is 70 seconds.
  { timeout: 3_600_000 }
);

// ---- this domain's past queries, for the left panel ----

/** The left panel's list on a searchable domain page: this domain's own past queries. */
export function DomainHistory({ domain, current, currentScope, onPick }: { domain: string; current: string; currentScope?: Scope | null; onPick: (q: string, scope: Scope | null) => void }) {
  // Read at render: a remembered query always comes with a state change in the page (the query
  // itself), so this re-reads storage exactly when the list can have changed. A few hundred bytes.
  const items = domainHistory(domain);
  if (items.length === 0) return <p className="muted railNote">Searches of {domain} will be listed here.</p>;
  return (
    <nav className="history" aria-label={`past searches of ${domain}`}>
      <h2 className="railTitle">searched in {domain}</h2>
      <ul>
        {items.map((h: DomainHistoryEntry) => (
          <li key={`${h.q}\n${scopeKey(h.scope)}`}>
            <button
              type="button"
              className={`linkish${h.q === current && scopeKey(h.scope) === scopeKey(currentScope) ? " current" : ""}`}
              onClick={() => onPick(h.q, h.scope ?? null)}
            >
              {h.q}
              {h.scope && <span className="muted"> — in {scopeLabel(h.scope)}</span>}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

// ---- formatting, matching App.tsx ----

function fmtMinutes(m: number): string {
  if (m < 1) return "<1 min";
  if (m < 10) return `${m.toFixed(m < 3 ? 1 : 0)} min`;
  if (m >= 120) {
    const h = m / 60;
    return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
  }
  return `${Math.round(m)} min`;
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return url;
  }
}

const usd = (n: number) => (n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
/** The ceiling a yes confirms: the estimate rounded up to the cent, never below it. */
const ceilingFor = (estimate: number) => Math.ceil(estimate * 100) / 100;

type State =
  | { kind: "idle" }
  | { kind: "estimating" }
  | { kind: "confirm"; est: DomainSearchEstimate }
  | { kind: "running"; est: DomainSearchEstimate | null; progress: DomainSearchChunk | null }
  | { kind: "refused"; message: string }
  | { kind: "error"; message: string }
  | { kind: "done"; resp: DomainSearchResponse };

/**
 * Where the full read stands, for a page that shows it beside another method. `ms` is measured
 * here, in the browser, from the start of the run — the estimate included when the run follows it
 * at once, the reader's time deciding excluded — to the answer's arrival.
 */
export type FullReadStatus =
  | { state: "estimating" | "running" }
  | { state: "waiting"; estimateUsd: number; onPlan?: boolean }
  | { state: "done"; ms: number; usd: number; cached: boolean; planUsd?: number }
  | { state: "refused" | "error"; message: string };

export interface DomainSearchProps {
  domain: string;
  query: string;
  /** Called as the full read moves; optional. */
  onStatus?: (s: FullReadStatus) => void;
  /** The reader's language setting; rationales are written in it. */
  language?: string;
  /** Reading speed for minutes; the card recomputes from words so the setting applies live. */
  wpm?: number;
  /** Only these branches of the corpus; absent or whole is every page. Sent to both callables. */
  scope?: Scope | null;
}

export default function DomainSearch({ domain, query, language = "en", wpm = 238, onStatus, scope = null }: DomainSearchProps) {
  const [state, setState] = useState<State>({ kind: "idle" });
  // Held in a ref so a parent's new callback identity never restarts a read.
  const report = useRef(onStatus);
  useEffect(() => {
    report.current = onStatus;
  });
  /**
   * Set only by the reader's press on the amount, and tied to the search it was pressed for: a new
   * query, domain or language starts from no.
   */
  const [confirmed, setConfirmed] = useState<{ key: string; usd: number; reader?: ReaderKind } | null>(null);
  const q = query.trim();
  // Keyed on the request's VALUE, never on object identity: an effect that re-runs on a rebuilt
  // props object would start a second read of the same corpus (see the search effect's history).
  const searchKey = `${domain}\n${q}\n${language}\n${scopeKey(scope)}`;
  const ceiling = confirmed?.key === searchKey ? confirmed.usd : null;
  const saidReader = confirmed?.key === searchKey ? confirmed.reader : undefined;
  const reqKey = `${searchKey}\n${ceiling ?? ""}`;

  useEffect(() => {
    if (!domain || !q) {
      setState({ kind: "idle" });
      return;
    }
    const abort = new AbortController();
    let cancelled = false;
    (async () => {
      const t0 = Date.now();
      try {
        let est: DomainSearchEstimate | null = null;
        if (ceiling === null) {
          setState({ kind: "estimating" });
          report.current?.({ state: "estimating" });
          est = (await estimateFn({ domain, query: q, language, ...scopeField(scope) })).data;
          if (cancelled) return;
          if (est.refusal) {
            setState({ kind: "refused", message: est.refusal });
            report.current?.({ state: "refused", message: est.refusal });
            return;
          }
          // A scope that holds no page: the server's sentence, and nothing to read or spend.
          if (est.scopeEmpty) {
            setState({ kind: "refused", message: est.scopeEmpty });
            report.current?.({ state: "refused", message: est.scopeEmpty });
            return;
          }
          if (est.needsConfirm) {
            setState({ kind: "confirm", est });
            report.current?.({ state: "waiting", estimateUsd: est.estimateUsd, onPlan: est.reader === "decision" });
            return;
          }
        }
        setState((s) => ({ kind: "running", est: est ?? (s.kind === "confirm" ? s.est : null), progress: null }));
        report.current?.({ state: "running" });
        const reader = est?.reader ?? saidReader;
        const res = await domainSearchFn.stream(
          { domain, query: q, language, wpm, ...scopeField(scope), ...(reader ? { reader } : {}), ...(ceiling !== null ? { confirmedCeilingUsd: ceiling } : {}) },
          { signal: abort.signal }
        );
        // Owned before the loop, so a stream that throws mid-way cannot leave it unhandled.
        const settled = res.data.then(
          (d) => ({ ok: true as const, d }),
          (e) => ({ ok: false as const, e })
        );
        for await (const chunk of res.stream) {
          if (cancelled) return;
          if (chunk && typeof chunk === "object" && "phase" in chunk) {
            setState((s) => ({ kind: "running", est: s.kind === "running" ? s.est : null, progress: chunk }));
          }
        }
        const out = await settled;
        if (cancelled) return;
        if (!out.ok) throw out.e;
        setState({ kind: "done", resp: out.d });
        report.current?.({ state: "done", ms: Date.now() - t0, usd: out.d.cached ? 0 : out.d.costUsd, cached: out.d.cached, ...(out.d.decision ? { planUsd: out.d.decision.listUsd } : {}) });
      } catch (e) {
        if (cancelled) return;
        const err = e as { code?: string; message?: string };
        const message = err.message ?? String(e);
        // invalid-argument: a malformed scope, refused with a sentence that is shown as it is.
        if (err.code === "functions/failed-precondition" || err.code === "functions/out-of-range" || err.code === "functions/invalid-argument") {
          setState({ kind: "refused", message });
          report.current?.({ state: "refused", message });
        } else {
          setState({ kind: "error", message });
          report.current?.({ state: "error", message });
        }
      }
    })();
    return () => {
      cancelled = true;
      abort.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqKey]);

  if (state.kind === "idle") return null;

  const scoped = !!scope && scope.prefixes.length > 0;
  // The server's own count of what the scope held, from whichever answer carries it.
  const inScope = !scoped
    ? null
    : state.kind === "done"
      ? state.resp.docsInScope ?? null
      : state.kind === "confirm"
        ? state.est.docsInScope ?? null
        : state.kind === "running"
          ? state.est?.docsInScope ?? null
          : null;

  const head = (
    <p className="muted">
      searched <strong>“{q}”</strong> in {scoped ? `every page of ${domain} under ${scopeLabel(scope)}` : `every page of ${domain}`}
      {inScope !== null && ` (${inScope.toLocaleString()} ${inScope === 1 ? "page" : "pages"} in scope)`}
    </p>
  );

  if (state.kind === "estimating") {
    return (
      <div className="domainsearch">
        {head}
        <p className="snippet placeholder">Working out what reading all of {domain} would cost…</p>
      </div>
    );
  }

  if (state.kind === "confirm") {
    const c = ceilingFor(state.est.estimateUsd);
    const onPlan = state.est.reader === "decision";
    return (
      <div className="domainsearch">
        {head}
        <p className="snippet">
          {scoped
            ? `Reading the ${state.est.docs.toLocaleString()} pages under ${scopeLabel(scope)}${state.est.corpusDocs !== undefined ? ` (of ${state.est.corpusDocs.toLocaleString()} in ${domain})` : ""}`
            : `Reading all ${state.est.docs.toLocaleString()} pages of ${domain}`}{" "}
          for this is estimated at <strong>{usd(state.est.estimateUsd)}</strong>
          {onPlan
            ? ` of your plan's allowance, over the ${usd(state.est.ceilingUsd)} a search may take without asking.`
            : ", paid on your Gemini key, which is never used without asking."}{" "}
          {readerSentence(state.est)} Nothing has been spent.
        </p>
        <div className="domainActions">
          <button
            type="button"
            className="primary"
            onClick={() => setConfirmed({ key: searchKey, usd: c, reader: state.est.reader })}
          >
            Yes, read it all for up to {usd(c)}
            {onPlan ? " of the allowance" : ""}
          </button>
        </div>
      </div>
    );
  }

  if (state.kind === "running") {
    const p = state.progress;
    const est = p?.estimateUsd ?? state.est?.estimateUsd ?? null;
    return (
      <div className="domainsearch">
        {head}
        <p className="snippet placeholder">
          {!p
            ? `Opening ${domain}${est !== null ? ` — estimated ${usd(est)}${state.est?.reader === "decision" ? " of the plan's allowance" : ""}` : ""}…`
            : p.reader === "decision"
              ? p.step === "second"
                ? `Asking a second model about the unsure pages: ${(p.done ?? 0).toLocaleString()} of ${(p.of ?? 0).toLocaleString()}`
                : p.step === "evidence"
                  ? `Finding each page's own words on it: ${(p.done ?? 0).toLocaleString()} of ${(p.of ?? 0).toLocaleString()}`
                  : `Reading ${domain}, one page at a time: ${p.read.toLocaleString()} of ${p.docs.toLocaleString()} pages judged` +
                    (p.rateLimited > 0 ? ` · slowed by the API ${p.rateLimited}×` : "")
            : p.phase === "reading"
              ? `Reading ${domain}: ${p.read.toLocaleString()} of ${p.docs.toLocaleString()} pages loaded`
              : p.phase === "grading"
                ? `Grading ${p.docs.toLocaleString()} pages: ${Math.min(p.graded, p.docs).toLocaleString()} graded · ${usd(p.costUsd)} of an estimated ${usd(p.estimateUsd)}` +
                  (p.rateLimited > 0 ? ` · slowed by the API ${p.rateLimited}×` : "")
                : "Grading the finalists against each other…"}
        </p>
        {!p && state.est && <p className="muted">{readerSentence(state.est)}</p>}
      </div>
    );
  }

  if (state.kind === "refused") {
    return (
      <div className="domainsearch">
        {head}
        <p className="snippet">{state.message}</p>
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div className="domainsearch">
        {head}
        <p className="snippet">The domain search failed: {state.message}</p>
      </div>
    );
  }

  const r = state.resp;
  if (r.scopeEmpty) {
    return (
      <div className="domainsearch">
        {head}
        <p className="snippet">{r.scopeEmpty}</p>
      </div>
    );
  }
  const decided = r.reader === "decision";
  const rows = shownRows(r.rows, !decided);
  const s = r.spread;
  return (
    <div className="domainsearch">
      {head}
      <p className="snippet">
        {/* A read cut short says so here, not only in the fold below. */}
        {r.stopped && `Stopped early: ${(r.docs - r.ungraded.count).toLocaleString()} graded. `}
        {scoped
          ? `${r.stopped ? "It was to read" : "Read"} the ${r.docs.toLocaleString()} pages under ${scopeLabel(scope)}${r.corpusDocs !== undefined ? ` (of ${r.corpusDocs.toLocaleString()} in ${r.domain})` : ""}`
          : `${r.stopped ? "It was to read" : "Read"} all ${r.docs.toLocaleString()} pages`}
        {r.cached ? " (an earlier answer, at no cost)" : decided ? ` on your plan, at no charge (${usd(r.decision?.listUsd ?? 0)} of its allowance)` : ` for ${usd(r.costUsd)}`}
        {r.round2 ? `; the top ${r.round2.pool} graded again against each other` : ""}
        {r.decision && r.decision.second.judged > 0
          ? `; ${r.decision.second.judged.toLocaleString()} unsure ${r.decision.second.judged === 1 ? "page" : "pages"} judged again by a second model`
          : ""}
        . {r.stopped === "allowance" && allowanceBack(r.decision?.resetsAt)}
        {r.interpretation}
      </p>
      <div className="meta" title="every page, by its first grade; a dash is a page that could not be graded">
        {["A", "B", "C", "D", "F", "-"].map((g, i) => (
          <Fragment key={g}>
            {i > 0 && <span className="sep"> · </span>}
            <span>
              <span className={`chip grade grade-${g === "-" ? "none" : g}`}>{g === "-" ? "—" : g}</span> {(s[g] ?? 0).toLocaleString()}
            </span>
          </Fragment>
        ))}
      </div>
      {(r.ungraded.count > 0 || r.stopped) && (
        <details className="snippet">
          <summary>
            {r.ungraded.count.toLocaleString()} not graded
            {r.stopped === "ceiling" ? " — stopped at the spend ceiling" : r.stopped === "deadline" ? " — stopped at the time limit" : r.stopped === "allowance" ? " — the plan's allowance ran out" : r.stopped === "closed" ? " — the reader stopped answering" : ""}
          </summary>
          <ul>
            {Object.entries(r.ungraded.byReason).map(([why, n]) => (
              <li key={why}>
                {n.toLocaleString()}: {why}
              </li>
            ))}
          </ul>
        </details>
      )}
      {rows.length === 0 ? (
        <p className="snippet">Nothing in {r.domain} graded A or B for this.</p>
      ) : (
        <ol className="results">
          {rows.map((x) => {
            const min = x.words > 0 ? Math.max(0, x.words / wpm) : null;
            // Two grades when the page was a finalist, shown as a person writes a split verdict;
            // the order went by the worse of the two (domainOrder.ts).
            const label = coupletLabel(x);
            const tip = decided ? (x.grade2 ? `first model: ${x.grade}; second opinion: ${x.grade2}` : "") : x.grade2 ? `against every page: ${x.grade} — ${x.why}\nagainst the finalists: ${x.grade2} — ${x.why2 ?? ""}` : x.why;
            const meta = [
              <span key="path" className="domain">{pathOf(x.url)}</span>,
              min === null ? (
                <span key="time" className="time unmeasured">length unknown</span>
              ) : (
                <span key="time" className="time">{fmtMinutes(min)}</span>
              ),
              <span key="grade" className={`chip grade grade-${majorityOf(x)}`} title={tip}>
                {label}
              </span>,
            ];
            return (
              <li className="result" key={x.id}>
                <a href={x.url} target="_blank" rel="noopener noreferrer" className="title">
                  {x.title || pathOf(x.url)}
                </a>
                <div className="meta">
                  {meta.map((node, i) => (
                    <Fragment key={i}>
                      {i > 0 && <span className="sep"> · </span>}
                      {node}
                    </Fragment>
                  ))}
                </div>
                {x.quote && (
                  <p className="snippet why" title="copied word for word from the page">
                    <strong className="whylabel">From the page:</strong> “{x.quote}”
                  </p>
                )}
                {x.why && (
                  <p className="snippet why">
                    <strong className="whylabel">The why:</strong> {x.why}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {r.rowsTruncated && <p className="snippet">The list was cut at {r.rows.length.toLocaleString()} candidates; the counts above are whole.</p>}
    </div>
  );
}
