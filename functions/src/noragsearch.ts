import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { addUsage, db, requireAllowed, sha1 } from "./common.js";
import { priceOf } from "./gemini.js";
import type { GeminiAccess } from "./geminiRoute.js";
import {
  RUBRIC_VERSION,
  type Verdict,
  bodyOf,
  gradeEntries,
  gradePrompt,
  labelled,
  seededShuffle,
  type Entry,
  type Grade,
  type GradeEntriesOpts,
} from "./grade.js";
import { normalize } from "./query.js";
import { ROUND2_SIZE, gradeRound2Bodies, round2Id, selectForRound2 } from "./round2.js";
import { WHOLE, inScope, isWhole, parseScope, scopeKey, type Scope } from "./scope.js";
import { emptyScopeSentence } from "./domainAgent.js";
import { bwDecider, type Decider } from "./decide.js";
import { DECIDE_VERSION, FIRST_MODEL, SECOND_MODEL, LaneClosed, decideKey, estimateDecide, incomplete, runDecide, type DecideProgress, type DecideResult } from "./noragDecide.js";
import { readLines, textPath } from "./corpusLayout.js";
import { Limiter, checkedScope, gcsSource, jsonlGz, manifestRows, partsVersion, scopeTally, shardPath, type CorpusPointer, type CorpusSource, type DocLine, type ManifestRow } from "./noragCorpus.js";

export * from "./noragCorpus.js";

const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");
const BLOOMWINNOW_API_KEY = defineSecret("BLOOMWINNOW_API_KEY");

/**
 * The reader. Pluggable so others can be compared later; any model in gemini.ts `MODELS` works,
 * since that table supplies its price and its thinking setting.
 */
export const NORAG_MODEL = "gemini-2.5-flash-lite";

/**
 * How much of one document is read. The SERP grader reads 1,200 words, because forty hits share a
 * call and the question is "does this answer it". Here the whole point is reading the document, so
 * the cap is a backstop for the rare giant, not a sampling rule: 6,000 words is ~10k tokens, and at
 * that size a binder packs about twelve by the character budget. A document cut by it is counted
 * (`readInPart`) and its header still carries its true word count.
 */
export const DOC_WORDS = 6_000;

/**
 * What round 2 reads of each finalist: its header and its **opening 1,200 words** — not a summary
 * (a corpus document has none) and not the first round's reason.
 *
 * Not the reason, because the point of a second round is a second judge. The app's order reads the
 * pair as two opinions and ranks by the worse (web/src/order.ts `coupletKey`); a judge shown the
 * first verdict writes a justification of it, and two correlated opinions dressed as independent
 * would make that order claim more agreement than there is. This repo has measured the effect
 * before: evidence placed in front of a grader argues for the hit.
 *
 * Opening words rather than the whole body, because the pool must be graded *against itself*, in
 * one call: forty bodies of up to 6,000 words would be split across binders by the character budget
 * and each binder would be a different field. At 1,200 words — the depth the SERP grader reads in
 * round 1 — forty fit one call with room to spare.
 */
export const ROUND2_WORDS = 1_200;

/** Above this an explicit, confirmed ceiling is required. */
export const DEFAULT_CEILING_USD = 0.5;

/**
 * Prompt tokens per binder that are not document text: the rubric and instructions (~900), the
 * manifest line, and per document its `# C0001` label, header and url (~40). Output per document is
 * one verdict object plus the restated request per binder.
 *
 * Checked against the fixture, 2026-11-17 (PLAN.md, "noragsearch"): 1,000 documents, `tokensEst`
 * 1.709M (characters / 4). Billed: 1.730M in, 40.5k out, 25 calls. Estimated: 1.951M in (+13%),
 * 40.2k out at 35 a document (−1%, raised to 40 since). The input side carries the dollars, so the
 * estimate came out at $0.211 against $0.189 spent — an upper bound, as it is meant to be.
 */
const PROMPT_TOKENS_PER_BINDER = 1_000;
const HEADER_TOKENS_PER_DOC = 40;
const OUTPUT_TOKENS_PER_DOC = 40;
const OUTPUT_TOKENS_PER_BINDER = 60;
/** Documents per binder at the grader's count cap; the char budget only lowers it. */
const DOCS_PER_BINDER = 40;
/** The retry pass and the back-off resends are paid for too. */
const ESTIMATE_MARGIN = 1.1;

/**
 * One invocation's capacity, and the reason for each number.
 *
 * Time: the callable's timeout is 3,600 s; grading stops dispatching at the deadline below and the
 * rest of a run is reported as ungraded, so the real bound is throughput × ~55 minutes. The
 * throughput figure is the one **measured** on the fixture (PLAN.md), not an assumption; a corpus
 * whose estimate exceeds what fits is refused up front with what it would take, rather than read
 * for an hour and then cut off.
 *
 * Memory: the capped bodies are held until every shard is read (the shuffle needs all of them).
 * At 4 GiB, about 250M characters of bodies is a safe ceiling — JavaScript strings are two bytes a
 * character, plus a shard being decompressed and the response.
 */
export const INVOCATION_TIMEOUT_S = 3_600;
const DEADLINE_MARGIN_MS = 4 * 60_000;
/**
 * Measured 2026-11-17 on the fixture (gemini-2.5-flash-lite, ~70k-token binders, no 429 at any
 * level tried): 4.1M tokens a minute at 4 in flight, 5.6M at 16, 17.3M at 50, 15.1M at 75. The
 * figure used here is the lowest full-fan-out reading rounded down, because latency varied by 2-3×
 * between runs at the same load and a refusal should not rest on a good minute.
 */
export const MEASURED_TOKENS_PER_MINUTE = 5_000_000;
export const MAX_TOKENS_PER_INVOCATION = Math.min(
  MEASURED_TOKENS_PER_MINUTE * ((INVOCATION_TIMEOUT_S * 1000 - DEADLINE_MARGIN_MS) / 60_000) * 0.8,
  60_000_000
);

/** Rows of A and B returned and cached. Counts are always whole; this caps the list. */
export const MAX_GROUP_ROWS = 1_000;
/** Ungraded documents listed by name; all of them are counted. */
const MAX_UNGRADED_ROWS = 200;

const DEFAULT_WPM = 238;

// ---------- the estimate ----------

export interface Estimate {
  docs: number;
  inputTokens: number;
  outputTokens: number;
  dollars: number;
  model: string;
}

/**
 * The cost of reading a corpus, from its pointer alone — before a byte of it is read.
 *
 * `tokensEst` is the whole text; the per-document cap only ever lowers it, so this is an upper
 * bound on input, which is the side a refusal should err on.
 */
export function estimateCost(
  corpus: { docs: number; tokensEst: number },
  model: string = NORAG_MODEL,
  at: number = Date.now()
): Estimate {
  const binders = Math.max(1, Math.ceil(corpus.docs / DOCS_PER_BINDER));
  // Round 2: at most forty openings of ROUND2_WORDS, ~1.4 tokens a word, plus one prompt; one call.
  const finalists = Math.min(corpus.docs, ROUND2_SIZE);
  const round2In = finalists * (ROUND2_WORDS * 1.4 + HEADER_TOKENS_PER_DOC) + PROMPT_TOKENS_PER_BINDER;
  const round2Out = finalists * OUTPUT_TOKENS_PER_DOC + OUTPUT_TOKENS_PER_BINDER;
  const inputTokens = Math.round(
    (corpus.tokensEst + binders * PROMPT_TOKENS_PER_BINDER + corpus.docs * HEADER_TOKENS_PER_DOC + round2In) * ESTIMATE_MARGIN
  );
  const outputTokens = Math.round(
    (corpus.docs * OUTPUT_TOKENS_PER_DOC + binders * OUTPUT_TOKENS_PER_BINDER + round2Out) * ESTIMATE_MARGIN
  );
  const p = priceOf(model, at);
  return {
    docs: corpus.docs,
    inputTokens,
    outputTokens,
    dollars: (inputTokens * p.input + outputTokens * p.output) / 1e6,
    model,
  };
}

/** The estimate for whoever would read: money for the grader, the plan's allowance at list price for the decision reader. */
export function estimateFor(reader: Reader, t: { docs: number; tokensEst: number }, query: string): { dollars: number; inputTokens: number } {
  if (reader.kind === "grader") return estimateCost(t, NORAG_MODEL);
  const e = estimateDecide(t, reader.prices.first, reader.prices.second, query);
  return { dollars: e.listUsd, inputTokens: e.inputTokens };
}

/**
 * Whether an estimate needs the reader's explicit yes before it is spent: over $0.50 and not covered
 * by a confirmed ceiling. Applied to the figure of what will actually be read — a scope's, when there
 * is one.
 */
export function needsConfirmation(est: { dollars: number }, confirmedCeilingUsd: number | null): boolean {
  return est.dollars > DEFAULT_CEILING_USD && (confirmedCeilingUsd === null || confirmedCeilingUsd < est.dollars);
}

/** Why a corpus (or the part of it a scope selects) cannot be read in one invocation, or null when it can. */
export function capacityRefusal(corpus: { docs: number; tokensEst: number }, what = "This corpus"): string | null {
  if (corpus.tokensEst <= MAX_TOKENS_PER_INVOCATION) return null;
  const parts = Math.ceil(corpus.tokensEst / MAX_TOKENS_PER_INVOCATION);
  const minutes = Math.ceil(corpus.tokensEst / MEASURED_TOKENS_PER_MINUTE);
  return (
    `${what} is about ${fmtTokens(corpus.tokensEst)} tokens over ${corpus.docs.toLocaleString("en-US")} documents. ` +
    `One invocation reads at most ${fmtTokens(MAX_TOKENS_PER_INVOCATION)} (${Math.round(MEASURED_TOKENS_PER_MINUTE / 1e6)}M tokens a minute ` +
    `as measured, inside a ${INVOCATION_TIMEOUT_S / 60}-minute limit, with headroom). Reading it whole would take ` +
    `${parts} invocations, about ${minutes} minutes of grading at that rate, run as a job rather than one request.`
  );
}

function fmtTokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}k`;
}

/** HTTP status from a `gemini()` error ("Gemini 429: …"), or null. */
export function statusOf(e: unknown): number | null {
  const m = /Gemini (\d{3})\b/.exec(e instanceof Error ? e.message : String(e));
  return m ? Number(m[1]) : null;
}

/** The server's own `retryDelay` ("23s", "1.5s") when the error body carried one, in ms. */
export function retryDelayOf(e: unknown): number | null {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(e instanceof Error ? e.message : String(e));
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

const MAX_ATTEMPTS = 6;
const RETRYABLE = new Set([429, 500, 503, 504]);

/** A stop, as opposed to a failure: the run decided not to send the call. */
export class Stopped extends Error {
  constructor(readonly reason: "ceiling" | "deadline") {
    super(reason === "ceiling" ? "spend ceiling reached before this was read" : "deadline reached before this was read");
  }
}

// ---------- the run ----------

export interface NoragRow {
  id: string;
  url: string;
  title: string;
  /** Round 1: against the whole corpus. */
  grade: Grade;
  /** The grader's reason. Empty from the decision reader, which writes nothing and gives `quote`. */
  why: string;
  /** The page's own passage that bears most on the question, word for word (the decision reader). */
  quote?: string;
  /** Round 2, for the finalists only: against each other. Absent outside the pool. For the decision reader: the second model's letter, where it was asked. */
  grade2?: Grade;
  why2?: string;
  words: number;
  minutes: number;
  /**
   * Layout 3: the other addresses in scope that hold this same text (a text is stored once and every
   * address keeps its row). The text is graded once; the grade is each address's.
   */
  alsoAt?: string[];
}

export interface Round2Stats {
  /** How many finalists `selectForRound2` chose. */
  pool: number;
  graded: number;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  ms: number;
}

export interface UngradedRow {
  id: string;
  url: string;
  title: string;
  reason: string;
}

export interface NoragProgress {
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
}

export interface NoragStats {
  model: string;
  /** Documents in scope: the ones this run read (or names as ungraded). */
  docs: number;
  /** Documents in the corpus version's manifest, whatever the scope. */
  corpusDocs: number;
  read: number;
  readInPart: number;
  /** Lines in shards whose id the manifest does not list; read and ignored, counted. */
  unlisted: number;
  badLines: number;
  calls: number;
  binders: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  readMs: number;
  gradeMs: number;
  /** (in + out) tokens per minute of grading wall clock. */
  tokensPerMinute: number;
  /** Per-call latency, successful calls only. */
  callMsP50: number;
  callMsP90: number;
  concurrency: { start: number; max: number; peak: number; final: number; firstPushbackAt: number | null };
  /** 429s seen (each one backed off and resent, up to the attempt limit). */
  rateLimited: number;
  /** Other retryable errors (500/503/504) seen and resent. */
  transient: number;
}

export interface NoragResult {
  /** The scope the run was limited to, normalised. */
  scope: Scope;
  interpretation: string;
  /** null when no round 2 ran: fewer than two graded, a stop, or turned off. */
  round2: Round2Stats | null;
  /** Every document in the manifest, exactly once: a grade or a reason. */
  graded: Map<string, NoragRow>;
  ungraded: UngradedRow[];
  spread: Record<string, number>;
  stats: NoragStats;
  stopped: "ceiling" | "deadline" | null;
}

export interface NoragOpts {
  query: string;
  lang: string;
  apiKey: GeminiAccess;
  model?: string;
  /** Binder membership seed. Default: the cache key's ingredients, so a rerun is the same experiment. */
  seed?: string;
  ceilingUsd: number;
  deadlineAt: number;
  concurrency?: { start: number; max: number; min?: number };
  docWords?: number;
  wpm?: number;
  onProgress?: (p: NoragProgress) => void;
  /** Round 2 over the top forty (default on). */
  round2?: boolean;
  /**
   * Read only the documents whose url is `inScope` (scope.ts). Absent: the whole corpus. Checked
   * again here, before anything is opened: a malformed scope throws, it never widens.
   */
  scope?: Scope;
  /**
   * Measurement only: round 1's verdicts, keyed by document id, taken as given instead of asking the
   * model — so round 2 can be measured on the exact round-1 outcomes of an earlier run.
   */
  replayRound1?: Map<string, Verdict>;
  /** Test seam: replaces the sleep between resends. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** The result of reading a scope that holds no document: nothing read, nothing called, nothing spent. */
export function emptyScopeResult(scope: Scope, model: string, corpusDocs: number, readMs = 0): NoragResult {
  return {
    scope, interpretation: "", round2: null, graded: new Map(), ungraded: [],
    spread: { A: 0, B: 0, C: 0, D: 0, F: 0, "-": 0 }, stopped: null,
    stats: {
      model, docs: 0, corpusDocs, read: 0, readInPart: 0, unlisted: 0, badLines: 0, calls: 0,
      binders: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, readMs, gradeMs: 0, tokensPerMinute: 0,
      callMsP50: 0, callMsP90: 0, concurrency: { start: 0, max: 0, peak: 0, final: 0, firstPushbackAt: null },
      rateLimited: 0, transient: 0,
    },
  };
}

export async function runNorag(source: CorpusSource, opts: NoragOpts): Promise<NoragResult> {
  const model = opts.model ?? NORAG_MODEL;
  const docWords = opts.docWords ?? DOC_WORDS;
  const wpm = opts.wpm && opts.wpm > 0 ? opts.wpm : DEFAULT_WPM;
  const sleep = opts.sleep ?? defaultSleep;
  const scope = opts.scope === undefined ? WHOLE : checkedScope(opts.scope);
  const t0 = Date.now();

  // The manifest is the list of documents — of the scope, when there is one. Anything it names that
  // the shards do not deliver is reported, not dropped.
  const bad = { n: 0 };
  const manifest = new Map<string, ManifestRow & { part?: string }>();
  /** Every id the manifest lists, in scope or not: a shard line outside the scope is not "unlisted". */
  const listed = new Set<string>();
  /** A text's other in-scope addresses (layout 3): graded once, reported under each. */
  const alsoAt = new Map<string, string[]>();
  const v2 = await partsVersion(source);
  for await (const row of manifestRows(source, bad, v2)) {
    if (!row || typeof row.id !== "string") continue;
    if (listed.has(row.id)) {
      if (inScope(String(row.url ?? ""), scope)) {
        if (manifest.has(row.id)) {
          const at = alsoAt.get(row.id);
          if (at) at.push(String(row.url));
          else alsoAt.set(row.id, [String(row.url)]);
        }
        else manifest.set(row.id, row);
      }
      continue;
    }
    listed.add(row.id);
    if (inScope(String(row.url ?? ""), scope)) manifest.set(row.id, row);
  }
  const docs = manifest.size;
  // Only the shards that hold an in-scope document are opened.
  const shards = v2 ? [] : [...new Set([...manifest.values()].map((r) => shardPath(r.shard)))].sort();
  if (docs === 0 && !isWhole(scope)) {
    // A scope that selects nothing: no shard is opened and no model is called.
    return emptyScopeResult(scope, model, listed.size, Date.now() - t0);
  }

  const progress: NoragProgress = {
    phase: "reading", docs, read: 0, graded: 0, binders: 0, bindersDone: 0,
    costUsd: 0, tokens: 0, concurrency: 0, rateLimited: 0,
  };
  const emit = () => opts.onProgress?.({ ...progress });
  emit();

  // One shard at a time: the full text of a shard is discarded once its documents are cut to
  // their bodies, so memory holds bodies, never the corpus.
  const bodies = new Map<string, string>();
  const openings = new Map<string, string>();
  let readInPart = 0;
  let unlisted = 0;
  const take = (row: ManifestRow, d: DocLine) => {
    if (bodies.has(d.id)) return;
    const words = typeof row.words === "number" ? row.words : 0;
    if (words > docWords) readInPart++;
    const cand = { url: row.url || d.url, title: row.title || d.title, kind: "page", words: words || null };
    bodies.set(d.id, bodyOf(cand, d.text ?? "", docWords));
    openings.set(d.id, bodyOf(cand, d.text ?? "", ROUND2_WORDS));
  };
  for (const path of shards) {
    for await (const d of jsonlGz<DocLine>(await source.open(path), bad)) {
      const row = d && typeof d.id === "string" ? manifest.get(d.id) : undefined;
      if (!row) {
        if (!(d && typeof d.id === "string" && listed.has(d.id))) unlisted++;
        continue;
      }
      take(row, d);
    }
    progress.read = bodies.size;
    emit();
  }
  if (v2) {
    // A version of parts: a part's shards also hold pages a later run replaced, so each in-scope
    // document is read at its own line, and nothing else in the shard is looked at.
    const byPath = new Map<string, (ManifestRow & { part?: string })[]>();
    for (const r of manifest.values()) {
      const p = textPath(v2.domain, v2.version, { shard: Number(r.shard), part: r.part });
      const list = byPath.get(p);
      if (list) list.push(r);
      else byPath.set(p, [r]);
    }
    for (const [p, list] of [...byPath].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const lines = await readLines(v2.reader, p);
      if (!lines) {
        bad.n += list.length;
        continue;
      }
      for (const r of list) {
        let d: DocLine | null = null;
        try {
          d = JSON.parse(lines[Number(r.line)] ?? "null") as DocLine | null;
        } catch {
          d = null;
        }
        if (!d || d.id !== r.id) {
          bad.n++;
          continue;
        }
        take(r, d);
      }
      progress.read = bodies.size;
      emit();
    }
  }
  const readMs = Date.now() - t0;

  // Shuffle, then label, then pack — grade.ts's order and grade.ts's functions. Sorted by id first
  // so the shuffle's input does not depend on shard order either.
  const seed = opts.seed ?? `${RUBRIC_VERSION}\n${opts.lang}\n${normalize(opts.query)}\n${model}`;
  const ordered = seededShuffle([...bodies.keys()].sort(), seed);
  const entries: Entry[] = [];
  const byId = new Map<string, string>();
  for (const { id, item: docId } of labelled(ordered)) {
    entries.push({ id, url: docId, body: bodies.get(docId)! });
    byId.set(id, docId);
  }
  bodies.clear();

  // The scheduler: limiter, back-off, ceiling, deadline.
  const conc = opts.concurrency ?? { start: 8, max: 64 };
  const limiter = new Limiter(conc.start, conc.max, conc.min ?? 1);
  let spent = 0;
  let stopped: "ceiling" | "deadline" | null = null;
  let rateLimited = 0;
  let transient = 0;
  const avgBinderUsd = (() => {
    const p = priceOf(model);
    // One binder at the char budget's worth of the average body, priced; refined as calls land.
    const chars = entries.reduce((n, e) => n + e.body.length, 0) / Math.max(1, entries.length);
    const perBinderTokens = Math.min(DOCS_PER_BINDER, entries.length) * (chars / 4 + HEADER_TOKENS_PER_DOC) + PROMPT_TOKENS_PER_BINDER;
    return (perBinderTokens * p.input + DOCS_PER_BINDER * OUTPUT_TOKENS_PER_DOC * p.output) / 1e6;
  })();
  let inFlightUsd = 0;
  const callMs: number[] = [];

  const schedule = async <T>(call: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      if (Date.now() >= opts.deadlineAt) {
        stopped ??= "deadline";
        throw new Stopped("deadline");
      }
      await limiter.acquire();
      // Checked after the wait, against what has landed plus what is already on its way: a
      // ceiling checked only before queueing lets a hundred queued calls through at once.
      if (spent + inFlightUsd + avgBinderUsd > opts.ceilingUsd) {
        limiter.release();
        stopped ??= "ceiling";
        throw new Stopped("ceiling");
      }
      if (Date.now() >= opts.deadlineAt) {
        limiter.release();
        stopped ??= "deadline";
        throw new Stopped("deadline");
      }
      inFlightUsd += avgBinderUsd;
      progress.concurrency = limiter.active;
      let retryAfter = 0;
      const sent = Date.now();
      try {
        const r = await call();
        // Latency of the call that succeeded, not of the wait for a slot or the earlier attempts.
        callMs.push(Date.now() - sent);
        limiter.success();
        return r;
      } catch (e) {
        const st = statusOf(e);
        if (st === null || !RETRYABLE.has(st) || attempt >= MAX_ATTEMPTS) throw e;
        if (st === 429) {
          rateLimited++;
          progress.rateLimited = rateLimited;
          limiter.pushback();
        } else {
          transient++;
        }
        // The server's own delay when it gave one; otherwise exponential with full jitter.
        retryAfter = retryDelayOf(e) ?? Math.round(Math.random() * Math.min(30_000, 1_000 * 2 ** attempt));
      } finally {
        inFlightUsd -= avgBinderUsd;
        limiter.release();
      }
      if (Date.now() + retryAfter >= opts.deadlineAt) {
        stopped ??= "deadline";
        throw new Stopped("deadline");
      }
      await sleep(retryAfter);
    }
  };

  const lastError = new Map<string, string>();
  progress.phase = "grading";
  emit();
  const tg = Date.now();
  const onBinder = (round: 1 | 2, ids2: Map<string, string>) => (b: Parameters<NonNullable<GradeEntriesOpts["onBinder"]>>[0]) => {
    spent += b.cost;
    progress.costUsd = spent;
    progress.tokens += b.tokensIn + b.tokensOut;
    if (round === 1) {
      if (!b.retry) progress.bindersDone++;
      progress.graded += b.graded;
      if (b.error) for (const id of b.ids) lastError.set(ids2.get(id)!, b.error);
      else for (const id of b.ids) lastError.delete(ids2.get(id)!);
    }
    progress.concurrency = limiter.active;
    emit();
  };
  const run = opts.replayRound1
    ? {
        verdicts: new Map([...opts.replayRound1].filter(([id]) => manifest.has(id))),
        wants: "",
        cost: 0,
        calls: 0,
        tokensIn: 0,
        tokensOut: 0,
      }
    : await gradeEntries(entries, byId, opts.query, opts.lang, opts.apiKey, gradePrompt, {
        model,
        schedule,
        onBinder: onBinder(1, byId),
      });
  const gradeMs = Date.now() - tg;

  // Every document in the manifest, exactly once.
  const graded = new Map<string, NoragRow>();
  const ungraded: UngradedRow[] = [];
  const spread: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, F: 0, "-": 0 };
  const delivered = new Set(byId.values());
  for (const [id, row] of manifest) {
    const v = run.verdicts.get(id);
    const words = typeof row.words === "number" ? row.words : 0;
    if (v) {
      graded.set(id, {
        id, url: row.url, title: row.title, grade: v.grade, why: v.why, words,
        minutes: Math.max(0, Math.round(words / wpm)),
        ...(alsoAt.has(id) ? { alsoAt: alsoAt.get(id)!.slice(0, ALSO_AT_MAX) } : {}),
      });
      spread[v.grade]++;
      continue;
    }
    spread["-"]++;
    const reason = !delivered.has(id)
      ? "not found in its text shard"
      : lastError.has(id)
        ? lastError.get(id)!.startsWith("spend ceiling") || lastError.get(id)!.startsWith("deadline")
          ? lastError.get(id)!
          : `the call failed twice: ${lastError.get(id)!.slice(0, 120)}`
        : "the model returned no verdict for it, twice";
    ungraded.push({ id, url: row.url, title: row.title, reason });
  }

  // Round 2: the top forty against each other, read at their opening words (ROUND2_WORDS says why).
  // The pool is the app's own selection — whole grade groups from the top, the boundary group cut
  // longest first — then shuffled before labelling, so a label carries no round-1 rank.
  let round2: Round2Stats | null = null;
  if (opts.round2 !== false && !stopped && graded.size >= 2) {
    const pool = selectForRound2(
      [...graded.values()].map((r) => ({ url: r.id, grade: r.grade, minutes: r.minutes })),
      ROUND2_SIZE
    );
    if (pool.length >= 2) {
      const order = seededShuffle(pool.map((p) => p.url).sort(), `${seed}\nround2`);
      const t2 = Date.now();
      const keys = new Map(order.map((id, i) => [round2Id(i), id]));
      const r2 = await gradeRound2Bodies(
        opts.query,
        opts.lang,
        order.map((id) => ({ key: id, body: openings.get(id) ?? "" })),
        opts.apiKey,
        { model, schedule, onBinder: onBinder(2, keys) }
      );
      for (const [id, v] of r2.verdicts) {
        const row = graded.get(id);
        if (row) {
          row.grade2 = v.grade;
          row.why2 = v.why;
        }
      }
      round2 = {
        pool: pool.length, graded: r2.verdicts.size, calls: r2.calls, tokensIn: r2.tokensIn,
        tokensOut: r2.tokensOut, costUsd: r2.cost, ms: Date.now() - t2,
      };
    }
  }
  openings.clear();

  callMs.sort((a, b) => a - b);
  progress.phase = "done";
  emit();
  return {
    scope,
    interpretation: run.wants,
    round2,
    graded,
    ungraded,
    spread,
    stopped,
    stats: {
      model,
      docs,
      corpusDocs: listed.size,
      read: delivered.size,
      readInPart,
      unlisted,
      badLines: bad.n,
      calls: run.calls,
      binders: progress.bindersDone,
      tokensIn: run.tokensIn,
      tokensOut: run.tokensOut,
      costUsd: run.cost,
      readMs,
      gradeMs,
      tokensPerMinute: gradeMs > 0 ? Math.round(((run.tokensIn + run.tokensOut) / gradeMs) * 60_000) : 0,
      callMsP50: pct(callMs, 0.5),
      callMsP90: pct(callMs, 0.9),
      concurrency: { start: conc.start, max: conc.max, peak: limiter.peak, final: limiter.limit, firstPushbackAt: limiter.firstPushbackAt },
      rateLimited,
      transient,
    },
  };
}

// ---------- the callable ----------

export interface DomainSearchRequest {
  domain: string;
  query: string;
  language?: string;
  /** Required above $0.50: the most this search may spend, which the caller has confirmed. */
  confirmedCeilingUsd?: number;
  /** Reading speed for the minutes on each row; the client may recompute from `words`. */
  wpm?: number;
  /** Read only this part of the corpus (scope.ts). Absent: the whole corpus. Malformed: refused. */
  scope?: Scope;
  /**
   * The reader the estimate named. A read runs with that one or not at all: a reader told "no charge"
   * is never read for money because the lane closed in between. Absent (an old page): whichever serves now.
   */
  reader?: ReaderKind;
}

export type ReaderKind = "decision" | "grader";

export interface DomainSearchChunk extends NoragProgress {
  reader: ReaderKind;
  /** The decision reader's own steps; `read` and `graded` count its judged pages too. */
  step?: DecideProgress["phase"];
  of?: number;
  done?: number;
  domain: string;
  estimateUsd: number;
  scope: Scope;
}

export interface DomainSearchResponse {
  /** Absent on answers kept from before 2026-12-25: the grader's. */
  reader?: ReaderKind;
  /** The decision reader's figures: its second opinions, its passages, and what it took from the plan's allowance at list price. */
  decision?: Pick<DecideResult, "second" | "evidence" | "resetsAt"> & { listUsd: number; stats: DecideResult["stats"] };
  domain: string;
  version: number;
  query: string;
  language: string;
  model: string;
  rubric: string;
  interpretation: string;
  /**
   * The candidates for the top of the page: every round-2 finalist, and every other document round 1
   * graded A or B — so the client can order them by the app's own two-letter rule (web/src/order.ts
   * `coupletKey`: the worse of the two grades first) and nothing that rule might promote is missing.
   * **Unordered on the wire**: the order is the client's, in one place. Capped at MAX_GROUP_ROWS.
   */
  rows: NoragRow[];
  rowsTruncated: boolean;
  round2: Round2Stats | null;
  /** Round 1's letters to counts, "-" for ungraded. Sums to `docs`. */
  spread: Record<string, number>;
  /** Documents read: those in scope. */
  docs: number;
  /** The scope the read was limited to, normalised; `{prefixes: []}` is the whole corpus. */
  scope: Scope;
  /** Documents inside the scope; equal to `docs`, named for the contract. */
  docsInScope: number;
  /** Documents in the corpus version, whatever the scope. */
  corpusDocs: number;
  /** Set only when the scope matched no document: the sentence saying so. Nothing was spent. */
  scopeEmpty: string | null;
  ungraded: { count: number; byReason: Record<string, number>; rows: UngradedRow[] };
  readInPart: number;
  docWords: number;
  stopped: "ceiling" | "deadline" | "allowance" | "closed" | null;
  /** What was estimated: money for the grader, the plan's allowance at list price for the decision reader. */
  estimateUsd: number;
  ceilingUsd: number;
  /** Money, both rounds. 0 on a plan. */
  costUsd: number;
  /** The grader's; the decision reader's are in `decision`. */
  stats: NoragStats | null;
  cached: boolean;
  completedAt: number;
}

/**
 * A domain search belongs to (rubric, language, query, corpus version) — and to its model and its
 * shape: "r2" since round 2 joined, so an answer cached before it is never served as one with it.
 * And to its scope: a scoped read never answers for the whole corpus, nor the reverse. The whole
 * corpus keeps the key it had before scopes existed, so the answers already cached stay valid.
 */
export function domainSearchKey(
  lang: string,
  query: string,
  domain: string,
  version: number,
  model: string,
  scope: Scope = WHOLE
): string {
  const base = `${RUBRIC_VERSION}\nr2\n${lang}\n${normalize(query)}\n${domain}\nv${version}\n${model}`;
  return sha1(isWhole(scope) ? base : `${base}\nscope\n${scopeKey(scope)}`);
}

/** Shape a run into the response: the candidate rows, the spread, the ungraded named and counted. */
export function shapeResponse(
  r: NoragResult,
  base: Omit<
    DomainSearchResponse,
    | "interpretation" | "rows" | "rowsTruncated" | "round2" | "spread" | "docs" | "ungraded" | "readInPart" | "stopped"
    | "costUsd" | "stats" | "cached" | "completedAt" | "scope" | "docsInScope" | "corpusDocs" | "scopeEmpty"
  >
): DomainSearchResponse {
  // Finalists first, then round-1 A and B by grade; the cap, if it bites, cuts the bottom of that.
  const rank = (x: NoragRow) => (x.grade2 ? 0 : 1) * 10 + ({ A: 1, B: 2, C: 3, D: 4, F: 5 } as Record<string, number>)[x.grade];
  const all = [...r.graded.values()]
    .filter((x) => x.grade2 !== undefined || x.grade === "A" || x.grade === "B")
    .sort((a, b) => rank(a) - rank(b) || b.words - a.words || a.id.localeCompare(b.id));
  const keep = all.slice(0, MAX_GROUP_ROWS);
  const byReason: Record<string, number> = {};
  for (const u of r.ungraded) {
    const k = u.reason.startsWith("the call failed") ? "the call failed twice" : u.reason;
    byReason[k] = (byReason[k] ?? 0) + 1;
  }
  const trim = (x: NoragRow): NoragRow => ({
    ...x,
    title: x.title.slice(0, 200),
    why: x.why.slice(0, 200),
    ...(x.why2 !== undefined ? { why2: x.why2.slice(0, 200) } : {}),
    url: x.url.slice(0, 500),
  });
  return {
    reader: "grader",
    ...base,
    interpretation: r.interpretation,
    rows: keep.map(trim),
    rowsTruncated: keep.length < all.length,
    round2: r.round2,
    spread: r.spread,
    docs: r.stats.docs,
    scope: r.scope,
    docsInScope: r.stats.docs,
    corpusDocs: r.stats.corpusDocs,
    scopeEmpty: r.stats.docs === 0 && !isWhole(r.scope) ? emptyScopeSentence(base.domain, r.scope, r.stats.corpusDocs) : null,
    ungraded: { count: r.ungraded.length, byReason, rows: r.ungraded.slice(0, MAX_UNGRADED_ROWS) },
    readInPart: r.stats.readInPart,
    stopped: r.stopped,
    costUsd: r.stats.costUsd + (r.round2?.costUsd ?? 0),
    stats: r.stats,
    cached: false,
    completedAt: Date.now(),
  };
}

/** Other addresses kept with a row: one text held at tens of thousands would pass Firestore's 1 MiB for a document. */
const ALSO_AT_MAX = 20;

/**
 * The decision reader's answer in the page's shape: every page either model put at A or B. Whole
 * counts, a capped list; the order is the page's (web/src/domainOrder.ts).
 */
export function shapeDecision(
  r: DecideResult,
  base: Pick<DomainSearchResponse, "domain" | "version" | "query" | "language" | "estimateUsd" | "ceilingUsd"> & { corpusDocs: number }
): DomainSearchResponse {
  const good = (g?: Grade) => g === "A" || g === "B";
  const all = [...r.graded.values()].filter((x) => good(x.grade) || good(x.grade2)).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const byReason: Record<string, number> = {};
  for (const u of r.ungraded) {
    const k = u.reason.startsWith("the call failed") ? "the call kept failing" : u.reason;
    byReason[k] = (byReason[k] ?? 0) + 1;
  }
  return {
    reader: "decision",
    decision: { second: r.second, evidence: r.evidence, resetsAt: r.resetsAt, listUsd: r.stats.listUsd, stats: r.stats },
    domain: base.domain, version: base.version, query: base.query, language: base.language,
    model: r.stats.firstModel, rubric: `${RUBRIC_VERSION}/${DECIDE_VERSION}`, interpretation: "",
    rows: all.slice(0, MAX_GROUP_ROWS).map((x) => ({
      id: x.id, url: x.url.slice(0, 500), title: x.title.slice(0, 200), grade: x.grade, why: "",
      ...(x.grade2 ? { grade2: x.grade2 } : {}), ...(x.quote ? { quote: x.quote } : {}), words: x.words, minutes: x.minutes, ...(x.alsoAt ? { alsoAt: x.alsoAt.slice(0, ALSO_AT_MAX) } : {}),
    })),
    rowsTruncated: all.length > MAX_GROUP_ROWS, round2: null, spread: r.spread,
    docs: r.stats.docs, scope: r.scope, docsInScope: r.stats.docs, corpusDocs: base.corpusDocs,
    scopeEmpty: r.stats.docs === 0 && !isWhole(r.scope) ? emptyScopeSentence(base.domain, r.scope, base.corpusDocs) : null,
    ungraded: { count: r.ungraded.length, byReason, rows: r.ungraded.slice(0, MAX_UNGRADED_ROWS) },
    // Long pages are read whole, in parts.
    readInPart: 0, docWords: 0,
    stopped: r.stopped, estimateUsd: base.estimateUsd, ceilingUsd: base.ceilingUsd,
    costUsd: r.stats.costUsd, stats: null, cached: false, completedAt: Date.now(),
  };
}

export type Reader =
  | { kind: "decision"; plan: string; prices: { first: number; second: number }; second: string | null; leftUsd: number | null }
  /** What kept the decision reader away: "off", "out" (and when the allowance returns), "short" (what is left of it would not cover this read), "held" (`unlessHeld`), or "asked". */
  | { kind: "grader"; why: string; resetsAt: string | null; leftUsd?: number; wouldTakeUsd?: number };

/**
 * Who would read now. The decision reader whenever a plan can answer; otherwise the grader, which
 * costs money and says so. Asked before every read, so the lane opening needs no deploy here.
 */
export async function readerNow(decider: Decider): Promise<Reader> {
  const lane = await decider.lane([FIRST_MODEL, SECOND_MODEL]);
  if (lane.state === "off") return { kind: "grader", why: "off", resetsAt: null };
  if (lane.state === "out") return { kind: "grader", why: "out", resetsAt: lane.resetsAt };
  const first = lane.models.find((m) => m.model === FIRST_MODEL);
  if (!first) return { kind: "grader", why: "off", resetsAt: null };
  const second = lane.models.find((m) => m.model === SECOND_MODEL);
  return { kind: "decision", plan: first.plan, prices: { first: first.usdPerMInput, second: second?.usdPerMInput ?? first.usdPerMInput }, second: second ? SECOND_MODEL : null, leftUsd: lane.leftUsd };
}

export function unlessHeld(reader: Reader, reads: string | undefined): Reader {
  return reader.kind === "decision" && reads !== "on" ? { kind: "grader", why: "held", resetsAt: null } : reader;
}

/** The share of what is left that one read may count on: bloomwinnow's figure misses what its other instances have just started (its manager's advice). */
const ALLOWANCE_SHARE = 0.9;

/** The reader, unless what is left of the plan's allowance would not cover this read: one that must stop half way is not started. */
export function fitting(reader: Reader, tally: { docs: number; tokensEst: number }, query: string): Reader {
  if (reader.kind !== "decision" || reader.leftUsd === null) return reader;
  const wouldTakeUsd = estimateFor(reader, tally, query).dollars;
  return wouldTakeUsd <= reader.leftUsd * ALLOWANCE_SHARE ? reader : { kind: "grader", why: "short", resetsAt: null, leftUsd: reader.leftUsd, wouldTakeUsd };
}

/** The grader's way to Gemini: bloomwinnow's paid pass-through once its address is set (`PAID_CALLS_URL`), googlong's own key until then. */
export function graderAccess(paidUrl: string | undefined, bwKey: string, googleKey: string): GeminiAccess {
  const url = (paidUrl ?? "").trim().replace(/\/+$/, "");
  return url ? { bloomwinnow: url, key: bwKey.trim() } : googleKey;
}

const deciderNow = () => bwDecider({ fetch: (url, init) => fetch(url, init), key: () => BLOOMWINNOW_API_KEY.value().trim() });

/** A kept decision answer, whoever could read now: with the second model, or from a day it was not served. */
async function keptDecision(query: string, domain: string, version: number, scope: Scope): Promise<DomainSearchResponse | null> {
  const refs = [SECOND_MODEL, null].map((s) => db.collection("domainSearches").doc(decideKey(query, domain, version, FIRST_MODEL, s, scope)));
  const hit = (await db.getAll(...refs)).find((d) => d.exists);
  return hit ? (hit.data() as DomainSearchResponse) : null;
}

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** A request's scope, or an invalid-argument refusal carrying parseScope's sentence. */
export function requestScope(raw: unknown): Scope {
  const s = parseScope(raw);
  if (typeof s === "string") throw new HttpsError("invalid-argument", s);
  return s;
}

export const domainSearch = onCall<DomainSearchRequest, Promise<DomainSearchResponse>, DomainSearchChunk>(
  {
    region: "us-central1",
    secrets: [GEMINI_API_KEY, BLOOMWINNOW_API_KEY],
    timeoutSeconds: INVOCATION_TIMEOUT_S,
    memory: "4GiB",
    cpu: 2,
    // One corpus read per instance: it is memory-heavy and its throughput is the API's, not ours.
    concurrency: 1,
    heartbeatSeconds: 10,
  },
  async (request, stream) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const goAt = Date.now();

    const domain = String(request.data?.domain ?? "").trim().toLowerCase();
    if (!DOMAIN_RE.test(domain)) throw new HttpsError("invalid-argument", "domain required");
    const query = String(request.data?.query ?? "").trim().slice(0, 500);
    if (!query) throw new HttpsError("invalid-argument", "query required");
    const lang =
      typeof request.data?.language === "string" && request.data.language.trim()
        ? request.data.language.trim().slice(0, 35)
        : "en";
    const wpm = Number(request.data?.wpm) > 0 ? Math.min(1000, Number(request.data!.wpm)) : DEFAULT_WPM;
    const confirmed =
      typeof request.data?.confirmedCeilingUsd === "number" && request.data.confirmedCeilingUsd > 0
        ? request.data.confirmedCeilingUsd
        : null;
    const model = NORAG_MODEL;
    // Before anything is read: a malformed scope is refused in parseScope's words, never widened.
    const scope = requestScope(request.data?.scope);

    const snap = await db.collection("domains").doc(domain).get();
    const corpus = snap.get("corpus") as CorpusPointer | undefined;
    if (!corpus || typeof corpus.version !== "number" || !corpus.path) {
      throw new HttpsError("not-found", `no corpus has been built for ${domain}`);
    }

    // A cached answer costs nothing, so it is served before any refusal. The key carries the scope.
    const kept = await keptDecision(query, domain, corpus.version, scope);
    if (kept) return { ...kept, cached: true };
    // What will be read: the pointer's figures for the whole corpus, the manifest's for a scope.
    const source = gcsSource(corpus.path);
    const tally = isWhole(scope) ? corpus : await scopeTally(source, scope, `${corpus.path}|v${corpus.version}`);
    const asked = request.data?.reader;
    const decider = deciderNow();
    const reader: Reader = asked === "grader" ? { kind: "grader", why: "asked", resetsAt: null } : fitting(unlessHeld(await readerNow(decider), process.env.DECISION_READS), tally, query);
    if (asked === "decision" && reader.kind !== "decision") {
      throw new HttpsError("failed-precondition", "The plan that would have read this can no longer answer, and nothing was read or spent. Ask again to see what reading it would cost now.");
    }
    const key = domainSearchKey(lang, query, domain, corpus.version, model, scope);
    const cacheRef = db.collection("domainSearches").doc(key);
    // The grader's kept answer stands only while the grader would be asked.
    const hit = reader.kind === "grader" ? await cacheRef.get() : null;
    if (hit?.exists) {
      const d = hit.data() as DomainSearchResponse;
      // Answers cached before scopes existed are whole-corpus answers (only the whole keeps that key).
      return {
        ...d,
        scope: d.scope ?? WHOLE,
        docsInScope: d.docsInScope ?? d.docs,
        corpusDocs: d.corpusDocs ?? d.docs,
        scopeEmpty: d.scopeEmpty ?? null,
        cached: true,
      };
    }

    const base = {
      domain, version: corpus.version, query, language: lang, model, rubric: RUBRIC_VERSION, docWords: DOC_WORDS,
    };
    if (tally.docs === 0 && !isWhole(scope)) {
      return shapeResponse(emptyScopeResult(scope, model, corpus.docs), { ...base, estimateUsd: 0, ceilingUsd: confirmed ?? DEFAULT_CEILING_USD });
    }
    const what = isWhole(scope)
      ? `Reading all ${tally.docs.toLocaleString("en-US")} documents of ${domain}`
      : `Reading the ${tally.docs.toLocaleString("en-US")} documents of ${domain} under ${scope.prefixes.join(", ")}`;
    const est = estimateFor(reader, tally, query);
    if (needsConfirmation(est, confirmed)) {
      throw new HttpsError(
        "failed-precondition",
        `${what} is estimated at ` +
          `$${est.dollars.toFixed(2)}${reader.kind === "decision" ? " of your plan's allowance" : ""} (at most ${fmtTokens(est.inputTokens)} tokens in). That is over the ` +
          `$${DEFAULT_CEILING_USD.toFixed(2)} a search may spend unasked; confirm a ceiling of at least ` +
          `$${est.dollars.toFixed(2)} to run it.`,
        { estimateUsd: est.dollars, inputTokens: est.inputTokens, docs: tally.docs, scope }
      );
    }
    const tooBig = capacityRefusal(tally, isWhole(scope) ? "This corpus" : "This selection");
    if (tooBig) {
      throw new HttpsError("out-of-range", tooBig, {
        tokensEst: tally.tokensEst,
        maxTokensPerInvocation: MAX_TOKENS_PER_INVOCATION,
        invocations: Math.ceil(tally.tokensEst / MAX_TOKENS_PER_INVOCATION),
        scope,
      });
    }
    const ceilingUsd = confirmed ?? DEFAULT_CEILING_USD;

    // The framework writes SSE frames without the content type; see index.ts `search`.
    if (stream) {
      const raw = request.rawRequest as unknown as { res?: { headersSent?: boolean; setHeader?: (k: string, v: string) => void } };
      try {
        if (raw.res && !raw.res.headersSent) {
          raw.res.setHeader?.("content-type", "text/event-stream");
          raw.res.setHeader?.("cache-control", "no-cache, no-transform");
        }
      } catch (e) {
        console.warn("could not set the SSE content type", e instanceof Error ? e.message : e);
      }
    }
    let lastSent = 0;
    if (reader.kind === "decision") {
      const r = await runDecide(source, {
        query, decider, prices: reader.prices, secondModel: reader.second, ceilingUsd, wpm, scope,
        deadlineAt: goAt + INVOCATION_TIMEOUT_S * 1000 - DEADLINE_MARGIN_MS,
        onProgress: (p) => {
          const now = Date.now();
          if (!stream || (p.phase !== "done" && now - lastSent < 1_000)) return;
          lastSent = now;
          stream
            .sendChunk({
              reader: "decision", step: p.phase, of: p.of, done: p.done, phase: p.phase === "done" ? "done" : "grading",
              docs: p.docs, read: p.judged, graded: p.judged, binders: 0, bindersDone: 0, costUsd: p.costUsd, tokens: p.tokens,
              concurrency: p.concurrency, rateLimited: p.rateLimited, domain, estimateUsd: est.dollars, scope,
            })
            .catch(() => undefined);
        },
      }).catch((e) => {
        if (e instanceof LaneClosed) throw new HttpsError("failed-precondition", "The decision models did not answer, so nothing was read. Ask again to see who can read it now.");
        throw e;
      });
      const response = shapeDecision(r, { domain, version: corpus.version, query, language: lang, estimateUsd: est.dollars, ceilingUsd, corpusDocs: corpus.docs });
      console.log("domainSearch", JSON.stringify({ reader: "decision", domain, version: corpus.version, stopped: r.stopped, unfinished: r.unfinished, second: r.second, evidence: r.evidence, ...r.stats }));
      if (r.stats.calls > 0) {
        await addUsage({ decisionCalls: r.stats.calls, decisionListUsd: r.stats.listUsd }).catch((e) => console.warn("usage write failed", e instanceof Error ? e.message : e));
      }
      if (!incomplete(r)) {
        const k = decideKey(query, domain, corpus.version, FIRST_MODEL, reader.second, scope);
        await db.collection("domainSearches").doc(k).set({ ...response, key: k, scopeKey: scopeKey(scope) }).catch((e) => console.warn("domainSearch cache write failed", e instanceof Error ? e.message : e));
      }
      return response;
    }
    const onProgress = (p: NoragProgress) => {
      if (!stream) return;
      const now = Date.now();
      if (p.phase === "grading" && p.bindersDone > 0 && now - lastSent < 1_000) return;
      lastSent = now;
      stream.sendChunk({ ...p, reader: "grader", domain, estimateUsd: est.dollars, scope }).catch(() => undefined);
    };

    const result = await runNorag(source, {
      query,
      lang,
      apiKey: graderAccess(process.env.PAID_CALLS_URL, BLOOMWINNOW_API_KEY.value(), GEMINI_API_KEY.value()),
      model,
      ceilingUsd,
      deadlineAt: goAt + INVOCATION_TIMEOUT_S * 1000 - DEADLINE_MARGIN_MS,
      wpm,
      onProgress,
      scope,
    });

    const response = shapeResponse(result, { ...base, estimateUsd: est.dollars, ceilingUsd });

    const calls = result.stats.calls + (result.round2?.calls ?? 0);
    if (calls > 0) {
      await addUsage({ geminiCalls: calls, geminiCostDollars: response.costUsd }).catch((e) =>
        console.warn("usage write failed", e instanceof Error ? e.message : e)
      );
    }
    // Only a complete answer is cached. A run cut short by the ceiling, the deadline or failed calls
    // would otherwise be served for as long as the corpus version lives.
    const transient = result.ungraded.some((u) => !u.reason.startsWith("the model returned no verdict"));
    if (!transient) {
      await cacheRef.set({ ...response, key, scopeKey: scopeKey(scope) }).catch((e) => console.warn("domainSearch cache write failed", e instanceof Error ? e.message : e));
    }
    return response;
  }
);

export interface DomainSearchEstimateRequest {
  domain: string;
  query?: string;
  language?: string;
  /** Price only this part of the corpus (scope.ts). Absent: the whole corpus. Malformed: refused. */
  scope?: Scope;
}

export interface DomainSearchEstimateResponse {
  domain: string;
  version: number;
  /** Documents that would be read: those in scope. */
  docs: number;
  /** Their own `tokensEst`, summed from the manifest (the pointer's total for the whole corpus). */
  tokensEst: number;
  /** The scope priced, normalised; `{prefixes: []}` is the whole corpus. */
  scope: Scope;
  /** Equal to `docs`, named for the contract. */
  docsInScope: number;
  /** Documents in the corpus version, whatever the scope. */
  corpusDocs: number;
  /** Set only when the scope matched no document: the sentence saying so. The estimate is then $0. */
  scopeEmpty: string | null;
  /** Who would read, to be sent back with the search. */
  reader: ReaderKind;
  /** The decision reader: the plan it reads on. The grader: null. */
  plan: string | null;
  /** The grader only: what kept the decision reader away (see `Reader`). */
  instead: { why: string; resetsAt: string | null; leftUsd?: number; wouldTakeUsd?: number } | null;
  /** What `domainSearch` would compute and enforce for this corpus: the same function. Money for the grader, allowance at list price for the decision reader. */
  estimateUsd: number;
  /** Above this the search needs the reader's explicit yes, carried as `confirmedCeilingUsd`. */
  ceilingUsd: number;
  needsConfirm: boolean;
  /** This exact search is already answered and would cost nothing. */
  cached: boolean;
  /** Set when the corpus is too large for one invocation: the search would be refused. */
  refusal: string | null;
}

/**
 * The figure a page shows before anything is spent. It reads one Firestore document (and, given a
 * query, checks the cache; given a scope, the corpus manifest) and calls no model, so asking it
 * costs nothing but a read. It is the same
 * `estimateCost` and the same `capacityRefusal` that `domainSearch` enforces, so the number the reader
 * says yes to is the number the search is held to.
 */
export const domainSearchEstimate = onCall<DomainSearchEstimateRequest, Promise<DomainSearchEstimateResponse>>(
  // A branch of a large domain streams its whole manifest: fda.gov's 1,181,092 rows took 4.6 s and 655 MB (2026-12-25).
  { region: "us-central1", memory: "2GiB", timeoutSeconds: 60, concurrency: 4, secrets: [BLOOMWINNOW_API_KEY] },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const domain = String(request.data?.domain ?? "").trim().toLowerCase();
    if (!DOMAIN_RE.test(domain)) throw new HttpsError("invalid-argument", "domain required");
    const scope = requestScope(request.data?.scope);
    const snap = await db.collection("domains").doc(domain).get();
    const corpus = snap.get("corpus") as CorpusPointer | undefined;
    if (!corpus || typeof corpus.version !== "number" || !corpus.path) {
      throw new HttpsError("not-found", `no corpus has been built for ${domain}`);
    }
    const query = String(request.data?.query ?? "").trim().slice(0, 500);
    const lang =
      typeof request.data?.language === "string" && request.data.language.trim()
        ? request.data.language.trim().slice(0, 35)
        : "en";
    // The whole corpus is priced from the pointer, as before; a scope from its own documents'
    // tokensEst in the manifest (one object, streamed once per version per instance, then cached).
    const tally = isWhole(scope)
      ? corpus
      : await scopeTally(gcsSource(corpus.path), scope, `${corpus.path}|v${corpus.version}`);
    const kept = query ? await keptDecision(query, domain, corpus.version, scope) : null;
    const reader: Reader = kept ? { kind: "decision", plan: "", prices: { first: 0, second: 0 }, second: null, leftUsd: null } : fitting(unlessHeld(await readerNow(deciderNow()), process.env.DECISION_READS), tally, query);
    let cached = kept !== null;
    if (query && reader.kind === "grader") {
      const hit = await db
        .collection("domainSearches")
        .doc(domainSearchKey(lang, query, domain, corpus.version, NORAG_MODEL, scope))
        .get();
      cached = hit.exists;
    }
    const empty = tally.docs === 0 && !isWhole(scope);
    const estimateUsd = empty ? 0 : estimateFor(reader, tally, query).dollars;
    return {
      reader: reader.kind,
      plan: reader.kind === "decision" ? reader.plan : null,
      instead: reader.kind === "grader" ? { why: reader.why, resetsAt: reader.resetsAt, ...(reader.why === "short" ? { leftUsd: reader.leftUsd, wouldTakeUsd: reader.wouldTakeUsd } : {}) } : null,
      domain,
      version: corpus.version,
      docs: tally.docs,
      tokensEst: tally.tokensEst,
      scope,
      docsInScope: tally.docs,
      corpusDocs: corpus.docs,
      scopeEmpty: empty ? emptyScopeSentence(domain, scope, corpus.docs) : null,
      estimateUsd,
      ceilingUsd: DEFAULT_CEILING_USD,
      needsConfirm: !cached && !empty && needsConfirmation({ dollars: estimateUsd }, null),
      cached,
      refusal: cached || empty ? null : capacityRefusal(tally, isWhole(scope) ? "This corpus" : "This selection"),
    };
  }
);
